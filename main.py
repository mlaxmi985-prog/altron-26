"""Entrypoint shim delegating to runner.executor_api so both main:app and runner.executor_api:app work."""
from runner.executor_api import (  # noqa: F401
    CONFIG,
    OMEGA,
    SQUADS,
    STATE,
    app,
    compute_hmac_signature,
    db,
    providers,
    route,
)
