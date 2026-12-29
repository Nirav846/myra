/**
 * usePipeline — the single client-side state path for MYRA pipeline execution.
 *
 * Mission Control (overview + manual control) and Data Sync (diagnostics +
 * scheduling) both mount this hook, so there is exactly one SSE connection
 * manager and one polling fallback in the app. Neither page runs tasks itself.
 *
 * Transport:
 *   - primary:  SSE on /api/pipeline/events (initial snapshot + live events)
 *   - fallback: 5s polling of /api/pipeline/status, only while SSE is down and
 *               only while the tab is visible.
 *
 * Contract: myra_web/routes/pipeline.py — see src/lib/pipeline.ts.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { API_BASE, MYRA_AUTH_HEADERS } from '../config';
import type { PipelineEvent, PipelineStatus, TaskStatus } from '../lib/pipeline';

const POLL_MS = 5000;
const MAX_EVENTS = 200;
// If no SSE frame (event or heartbeat) arrives for this long, treat the stream
// as dead even though the browser still reports it open, and reconnect. The
// server sends a heartbeat well inside this window, so it only fires on a
// genuinely stalled connection.
const HEARTBEAT_TIMEOUT_MS = 30000;

export interface UsePipelineResult {
  status: PipelineStatus | null;
  events: PipelineEvent[];
  connected: boolean;
  loading: boolean;
  error: string | null;
  /** True while the run is genuinely executing (not merely 'cancelling'). */
  busy: boolean;
  /** True while the operator has paused the run. */
  paused: boolean;
  startTask: (task: string, stopOnFail?: boolean) => Promise<boolean>;
  pause: () => Promise<void>;
  resume: () => Promise<void>;
  cancel: () => Promise<void>;
  refresh: () => Promise<void>;
}

export function usePipeline(): UsePipelineResult {
  const [status, setStatus] = useState<PipelineStatus | null>(null);
  const [events, setEvents] = useState<PipelineEvent[]>([]);
  const [connected, setConnected] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const mounted = useRef(true);
  const requesting = useRef(false);
  const esRef = useRef<EventSource | null>(null);

  const applySnapshot = useCallback((next: PipelineStatus) => {
    if (!mounted.current) return;
    setStatus(next);
    if (Array.isArray(next.events) && next.events.length) {
      setEvents(next.events.slice(-MAX_EVENTS).reverse());
    }
  }, []);

  // Patch the live status in place from stage/progress/terminal events so the
  // running task's stage and the overall message advance immediately. Without
  // this, `status` only changed on a terminal event (or the 5s poll, which is
  // off while SSE is connected), so a long task looked frozen on its first
  // stage for the whole run. Snapshot events use applySnapshot instead.
  const applyEvent = useCallback((ev: PipelineEvent) => {
    if (!mounted.current) return;
    setStatus((prev) => {
      if (!prev) return prev;
      const key = ev.task_id;
      if (!key || !prev.tasks[key]) return prev;

      const tasks = { ...prev.tasks };
      const overall = { ...prev.overall };
      const task = { ...tasks[key] };

      if (ev.type === 'stage' || ev.type === 'note') {
        if (ev.message !== undefined) task.stage = ev.message;
        if (overall.active_task_id === key && ev.message !== undefined) {
          overall.message = ev.message;
        }
      } else if (ev.type === 'progress') {
        if (typeof ev.progress_pct === 'number') {
          task.progress_pct = ev.progress_pct;
          if (overall.active_task_id === key) overall.progress_pct = ev.progress_pct;
        }
      } else if (ev.type === 'task_started') {
        task.current_status = 'running';
        task.stage = 'Starting';
        task.progress_pct = null;
        task.error_message = null;
        task.started_at = ev.time;
        task.finished_at = null;
        task.duration_seconds = null;
      } else if (ev.type === 'task_completed') {
        const status = (ev.status as TaskStatus) ?? 'completed';
        task.current_status = status;
        task.stage = status === 'completed' ? null : task.stage;
        task.error_message = ev.error ?? null;
        if (ev.duration_seconds !== undefined) {
          task.duration_seconds = ev.duration_seconds;
        }
        task.finished_at = ev.time;
        task.progress_pct = status === 'completed' ? 100 : null;
      } else {
        return prev;
      }

      tasks[key] = task;
      return { ...prev, overall, tasks };
    });
  }, []);

  const refresh = useCallback(async () => {
    if (!mounted.current) return;
    try {
      const res = await fetch(`${API_BASE}/pipeline/status`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json: PipelineStatus = await res.json();
      applySnapshot(json);
      // Deliberately does NOT clear `error`. This runs on every poll and after
      // every task event, so clearing here wiped operator-visible failures
      // (e.g. an HTTP 409 conflict) within ~1s of them being shown. Errors are
      // now cleared only when the operator starts a new action.
    } catch (e) {
      if (mounted.current) setError(e instanceof Error ? e.message : 'Network error');
    } finally {
      if (mounted.current) setLoading(false);
    }
  }, [applySnapshot]);

  // --- SSE with exponential backoff ---------------------------------------
  useEffect(() => {
    mounted.current = true;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    let delay = 1000;

    function armWatchdog() {
      if (watchdog) clearTimeout(watchdog);
      watchdog = setTimeout(handleDrop, HEARTBEAT_TIMEOUT_MS);
    }

    // One teardown path for a transport error AND a stalled-but-"open" stream
    // (no heartbeat). Guarding on esRef makes it idempotent, so the watchdog
    // and onerror can never both schedule a reconnect.
    function handleDrop() {
      if (watchdog) clearTimeout(watchdog);
      const es = esRef.current;
      if (!es) return; // already handled
      esRef.current = null;
      es.close();
      if (!mounted.current) return;
      setConnected(false);
      delay = Math.min(delay * 2, 30000);
      retry = setTimeout(connect, delay);
    }

    function connect() {
      if (!mounted.current) return;
      const es = new EventSource(`${API_BASE}/pipeline/events`);
      esRef.current = es;

      es.onopen = () => {
        delay = 1000;
        if (mounted.current) setConnected(true);
        armWatchdog();
      };

      es.onmessage = (message) => {
        if (!mounted.current) return;
        armWatchdog();
        let data: any;
        try {
          data = JSON.parse(message.data);
        } catch {
          return;
        }

        if (data.type === 'connected' && data.state) {
          applySnapshot(data.state as PipelineStatus);
          // No setError(null) here: a (re)connect snapshot must not wipe an
          // operator-visible error that is still current. Errors are cleared
          // only when a new action is started.
          return;
        }

        if (data.type === 'state_change' && data.state) {
          applySnapshot(data.state as PipelineStatus);
          return;
        }

        const event: PipelineEvent = { ...data, time: data.time ?? new Date().toISOString() };
        setEvents((prev) => [event, ...prev].slice(0, MAX_EVENTS));
        // Advance the live board from the event itself (stage/progress/terminal).
        applyEvent(event);

        // Terminal task events carry the authoritative outcome; pull the full
        // status so per-task state is never inferred from a partial payload.
        if (data.type === 'task_started' || data.type === 'task_completed' ||
            data.type === 'run_finished' || data.type === 'tasks_skipped' ||
            data.type === 'all_stopped' || data.type === 'cancellation_requested' ||
            data.type === 'run_paused' || data.type === 'run_resumed') {
          refresh();
        }
      };

      es.onerror = () => handleDrop();
    }

    connect();
    return () => {
      mounted.current = false;
      if (watchdog) clearTimeout(watchdog);
      esRef.current?.close();
      esRef.current = null;
      if (retry) clearTimeout(retry);
    };
  }, [applySnapshot, applyEvent, refresh]);

  // --- Modest polling fallback, only while SSE is down ---------------------
  useEffect(() => {
    if (connected) return;
    const id = setInterval(() => {
      if (document.hidden) return;
      refresh();
    }, POLL_MS);
    return () => clearInterval(id);
  }, [connected, refresh]);

  useEffect(() => { refresh(); }, [refresh]);

  // --- Controls ------------------------------------------------------------
  const startTask = useCallback(async (task: string, stopOnFail = true) => {
    if (requesting.current) return false;
    requesting.current = true;
    // Clear any previous message here, at the start of a deliberate action,
    // rather than on every background poll.
    setError(null);
    try {
      const res = await fetch(`${API_BASE}/pipeline/run`, {
        method: 'POST',
        headers: { ...MYRA_AUTH_HEADERS, 'Content-Type': 'application/json' },
        body: JSON.stringify({ task, stop_on_fail: stopOnFail }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        if (mounted.current) setError(body.detail ?? `HTTP ${res.status}`);
        return false;
      }
      await refresh();
      return true;
    } catch (e) {
      if (mounted.current) setError(e instanceof Error ? e.message : 'Network error');
      return false;
    } finally {
      requesting.current = false;
    }
  }, [refresh]);

  const cancel = useCallback(async () => {
    setError(null);
    try {
      await fetch(`${API_BASE}/pipeline/cancel`, { method: 'POST', headers: { ...MYRA_AUTH_HEADERS } });
      await refresh();
    } catch (e) {
      if (mounted.current) setError(e instanceof Error ? e.message : 'Network error');
    }
  }, [refresh]);

  const pause = useCallback(async () => {
    setError(null);
    try {
      await fetch(`${API_BASE}/pipeline/pause`, { method: 'POST', headers: { ...MYRA_AUTH_HEADERS } });
      await refresh();
    } catch (e) {
      if (mounted.current) setError(e instanceof Error ? e.message : 'Network error');
    }
  }, [refresh]);

  const resume = useCallback(async () => {
    setError(null);
    try {
      await fetch(`${API_BASE}/pipeline/resume`, { method: 'POST', headers: { ...MYRA_AUTH_HEADERS } });
      await refresh();
    } catch (e) {
      if (mounted.current) setError(e instanceof Error ? e.message : 'Network error');
    }
  }, [refresh]);

  const paused = status?.overall?.paused === true ||
    status?.overall?.status === 'paused';
  const busy = status?.overall?.busy === true ||
    status?.overall?.status === 'running' ||
    status?.overall?.status === 'paused' ||
    status?.overall?.status === 'cancelling';

  return {
    status, events, connected, loading, error, busy, paused,
    startTask, pause, resume, cancel, refresh,
  };
}
