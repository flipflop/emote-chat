#!/usr/bin/env bash
# emote-chat launcher — idempotent: creates .venv, installs deps, starts server.
set -euo pipefail

cd "$(dirname "$0")"

# --- venv (python3.11 preferred; fall back to python3) -----------------------
if [ ! -x .venv/bin/python ]; then
  if command -v python3.11 >/dev/null 2>&1; then
    PY=python3.11
  else
    PY=python3
    echo "warning: python3.11 not found, using $($PY --version 2>&1)" >&2
  fi
  echo "Creating .venv with $PY..."
  "$PY" -m venv .venv
fi

# --- deps (skip when requirements.txt unchanged since last install) ----------
STAMP=.venv/.requirements-installed
if [ ! -f "$STAMP" ] || [ server/requirements.txt -nt "$STAMP" ]; then
  echo "Installing requirements (first run downloads a few GB)..."
  .venv/bin/pip install --upgrade pip >/dev/null
  .venv/bin/pip install -r server/requirements.txt
  touch "$STAMP"
fi

# --- serve -------------------------------------------------------------------
HOST="${EMOTION_CHAT_HOST:-0.0.0.0}"
PORT="${EMOTION_CHAT_PORT:-8123}"
echo "Starting emote-chat on http://${HOST}:${PORT}"
exec .venv/bin/uvicorn server.app:app --host "$HOST" --port "$PORT"
