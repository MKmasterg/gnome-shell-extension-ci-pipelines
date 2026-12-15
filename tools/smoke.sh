#!/usr/bin/env bash
# Runs tools/test-api.js with the token glab has in the keyring.
set -euo pipefail
cd "$(dirname "$0")/.."

HOST="${GLP_HOST:-$(git config --get gitlab.host 2>/dev/null || echo https://git.divar.cloud)}"
TOKEN=$(glab auth status --hostname "${HOST#https://}" --show-token 2>&1 | grep -oP '(?<=keyring: )\S+' | head -1)

# keyring token if available, otherwise test-api.js falls back to ~/.netrc
if [ -n "$TOKEN" ]; then
    GLP_HOST="$HOST" GLP_TOKEN="$TOKEN" gjs -m tools/test-api.js
else
    echo "(no glab keyring token — using ~/.netrc)"
    GLP_HOST="$HOST" gjs -m tools/test-api.js
fi
