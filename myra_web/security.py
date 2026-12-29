"""
MYRA API auth. Single source of truth for the API secret and the
FastAPI dependency that guards mutable endpoints.
"""

import os

from fastapi import Header, HTTPException

MYRA_API_SECRET = os.environ.get("MYRA_API_SECRET")

if not MYRA_API_SECRET:
    raise RuntimeError(
        "MYRA_API_SECRET env var must be set. Copy .env.example to "
        ".env or set it in your shell before starting the server."
    )


async def verify_myra_auth(x_myra_auth: str = Header(None)):
    if x_myra_auth != MYRA_API_SECRET:
        raise HTTPException(status_code=401, detail="Unauthorized")
