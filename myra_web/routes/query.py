"""
MYRA Query Router.

Extracted from myra_fastapi_server.py (Phase 8 of monolith refactor).

POST /api/query — hardened read-only SQL executor with auth protection.
Defense-in-depth: SQLite URI mode=ro + set_authorizer allowlist (SELECT-only,
no writes/ATTACH/VACUUM/PRAGMA/DDL) + 10 MB response guard.
"""

import asyncio
import json
import logging
import os
import sqlite3
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from myra_app.constants import DB_DIR
from myra_app.librarian_core import LibrarianCore
from myra_web.security import verify_myra_auth

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api", tags=["query"])

_ALLOWED_AUTHORIZER_ACTIONS = frozenset(
    {
        sqlite3.SQLITE_SELECT,
        sqlite3.SQLITE_READ,
        sqlite3.SQLITE_FUNCTION,
        sqlite3.SQLITE_RECURSIVE,
    }
)


class QueryRequest(BaseModel):
    db: str
    query: str
    params: list = []


class _QueryRejectedError(sqlite3.DatabaseError):
    """Authorizer denial surfaced as sqlite3.DatabaseError with policy detail."""


def _run_query(db_path: str, query: str, params: list):
    """Execute a read-only SQL query synchronously. Called via asyncio.to_thread."""
    uri = Path(db_path).resolve().as_uri() + "?mode=ro"
    conn = sqlite3.connect(uri, uri=True)
    conn.row_factory = sqlite3.Row

    policy_denied = False

    def _authorizer(action, arg1, arg2, dbname, source):
        nonlocal policy_denied
        if action in _ALLOWED_AUTHORIZER_ACTIONS:
            return sqlite3.SQLITE_OK
        policy_denied = True
        return sqlite3.SQLITE_DENY

    conn.set_authorizer(_authorizer)
    try:
        cursor = conn.execute(query, params)
        # Fetch in batches and stop once past the route's 10 MB guard so an
        # unbounded SELECT * cannot exhaust RAM before the 413 check runs.
        # Results <= 10 MB are fetched in full; larger ones still exceed 10 MB
        # at the route check and return the exact same 413 response.
        rows = []
        approx_bytes = 0
        while approx_bytes <= 11 * 1024 * 1024:
            batch = cursor.fetchmany(1000)
            if not batch:
                break
            batch_rows = [dict(row) for row in batch]
            rows.extend(batch_rows)
            approx_bytes += len(json.dumps(batch_rows, default=str).encode("utf-8"))
        return rows, cursor.rowcount
    except sqlite3.Error:
        if policy_denied:
            raise _QueryRejectedError("query rejected by safety policy") from None
        raise
    finally:
        conn.close()


@router.post("/query")
async def execute_query(req: QueryRequest, _=Depends(verify_myra_auth)):
    # Map frontend DB connection names to LibrarianCore canonical keys
    frontend_to_canonical = {
        "_tech_conn": "technical",
        "_meta_conn": "meta",
        "_val_conn": "valuation",
        "_inst_conn": "institutional",
        "_gov_conn": "governance",
        "_cache_conn": "network_cache",
        "_scoring_conn": "scoring",
        "_cal_conn": "calendar",
    }

    canonical_key = frontend_to_canonical.get(req.db) or req.db
    db_file = LibrarianCore.DB_MAP.get(canonical_key)
    if not db_file:
        raise HTTPException(status_code=400, detail=f"Unknown database: {req.db}")

    db_path = os.path.join(DB_DIR, db_file)
    if not os.path.exists(db_path):
        raise HTTPException(
            status_code=400, detail=f"Database file not found: {db_file}"
        )

    try:
        # --- Offload blocking sqlite3 work to a thread ---
        rows, rowcount = await asyncio.to_thread(
            _run_query, db_path, req.query, req.params
        )

        # --- Response-size guard ---
        payload = json.dumps({"data": rows, "rows_affected": rowcount})
        if len(payload.encode("utf-8")) > 10 * 1024 * 1024:
            raise HTTPException(
                status_code=413,
                detail="Response too large (>10 MB). Add a more restrictive LIMIT.",
            )

        return {"data": rows, "rows_affected": rowcount}
    except HTTPException:
        raise
    except _QueryRejectedError:
        raise HTTPException(status_code=400, detail="query rejected by safety policy")
    except sqlite3.Error:
        logger.exception("SQL query failed")
        raise HTTPException(status_code=400, detail="Query execution failed")
