#!/bin/sh
set -e

# Starts as root. Launches Browser Bridge as `bridge`, then runs everything
# else as `appuser`: the agent's code must not be able to read the bridge's
# environment (its bb_ credential) or memory.
as_app() { setpriv --reuid=appuser --regid=appuser --init-groups -- "$@"; }

# Out of the environment before anything else starts: every appuser process
# (the sidecar included) is readable by the agent's code through
# /proc/<pid>/environ, so the credential is handed only to the bridge's own
# command line below, as `bridge`.
BRIDGE_CREDENTIAL="${ONECLAW_BRIDGE_CREDENTIAL:-}"
unset ONECLAW_BRIDGE_CREDENTIAL

echo "1claw runtime-browser starting (runtime_id=${ONECLAW_RUNTIME_ID:-unknown}, agent_id=${ONECLAW_AGENT_ID:-unknown})"

cd /app/workspace

USER_PORT="${USER_PORT:-8000}"
PUBLIC_PORT="${PORT:-8080}"

if [ "${ONECLAW_SIDECAR_ENABLED:-0}" = "1" ]; then
  if [ -x /usr/local/bin/shroud-sidecar ]; then
    export USER_PORT
    export INBOUND_ADDR=":${PUBLIC_PORT}"
    export LISTEN_ADDR="127.0.0.1:8082"
    export INBOUND_AUTH="${INBOUND_AUTH:-api_key}"
    export ONECLAW_JWKS_URL="${ONECLAW_JWKS_URL:-https://api.1claw.co/.well-known/jwks.json}"
    export ONECLAW_BASE_URL="${ONECLAW_BASE_URL:-https://api.1claw.co}"
    if [ -z "${ONECLAW_AGENT_API_KEY:-}" ] && [ -z "${ONECLAW_AGENT_TOKEN:-}" ]; then
      export ONECLAW_SHELL_ONLY=1
    fi
    echo "Starting shroud-sidecar (inbound :${PUBLIC_PORT} → user :${USER_PORT})"
    setpriv --reuid=appuser --regid=appuser --init-groups -- /usr/local/bin/shroud-sidecar &
    sleep 0.2
  else
    echo "WARN: ONECLAW_SIDECAR_ENABLED=1 but shroud-sidecar is missing"
  fi
fi

export PORT="$USER_PORT"

# ── Browser Bridge ───────────────────────────────────────────────────────────
# Loopback only. The agent process below reads /tmp/1claw-bridge.json:
#   cdp_url      point Puppeteer/Playwright/browser-use here
#   tools_url    POST {tools_url}/call/{tools_token} {"name","args"} for
#                request_fill, rotate_credential and the other bridge tools
export ONECLAW_BRIDGE_CHROME="${ONECLAW_BRIDGE_CHROME:-/usr/bin/chromium}"
export ONECLAW_BRIDGE_CHROME_ARGS="${ONECLAW_BRIDGE_CHROME_ARGS:---headless=new --no-sandbox --disable-dev-shm-usage --disable-gpu}"
export ONECLAW_BRIDGE_TOOLS=1
if [ -n "$BRIDGE_CREDENTIAL" ] && [ -n "${ONECLAW_AGENT_TOKEN:-}" ]; then
  echo "Starting Browser Bridge"
  mkdir -p /run/1claw-bridge && chown bridge:bridge /run/1claw-bridge && chmod 700 /run/1claw-bridge
  ONECLAW_BRIDGE_CREDENTIAL="$BRIDGE_CREDENTIAL" ONECLAW_BRIDGE_INFO_FILE=/run/1claw-bridge/info.json HOME=/home/bridge \
    setpriv --reuid=bridge --regid=bridge --init-groups -- \
    env -u ONECLAW_TOKEN -u ONECLAW_API_KEY -u ONECLAW_AGENT_API_KEY 1claw-browser-bridge >/dev/null &
  # stdout (the CDP URL, which carries the session token) is discarded; the
  # bridge's stderr carries no secret and goes to the container log.
    # Without ONECLAW_TOKEN: in a runtime it is the agent's token, which the
  # vault refuses when collecting a fill; the bb_ credential alone opens
  # sessions and collects. ONECLAW_RUNTIME_ID makes the bridge send the
  # header the runtime-bound agent token needs.
  # Wait for the bridge to say where it is, then hand the agent a copy it can
  # read. It holds the loopback URLs and the tool token, never the credential.
  i=0
  while [ ! -s /run/1claw-bridge/info.json ] && [ $i -lt 225 ]; do sleep 0.2; i=$((i+1)); done
  if [ -s /run/1claw-bridge/info.json ]; then
    install -o appuser -g appuser -m 600 /run/1claw-bridge/info.json /tmp/1claw-bridge.json
    echo "Browser Bridge ready (/tmp/1claw-bridge.json)"
  else
    echo "WARN: Browser Bridge did not start"
  fi
else
  echo "Browser Bridge is not paired yet. It starts on the next start after pairing: the runtime's owner pairs it on 1claw.co (Runtimes → Pair browser), or, for a runtime an app created, the app sends its user a pairing request."
fi
# The agent's process never gets the bridge credential.
BRIDGE_CREDENTIAL=""
unset BRIDGE_CREDENTIAL ONECLAW_BRIDGE_TOOLS ONECLAW_BRIDGE_CHROME_ARGS
chown -R appuser:appuser /app/workspace 2>/dev/null || true

# A writable npm cache for the agent's install, whatever the image left in /app/.npm.
export npm_config_cache="${npm_config_cache:-/tmp/npm-cache}"
install -d -o appuser -g appuser "$npm_config_cache"

if [ -n "$SOURCE_REPO" ]; then
  echo "Cloning source from ${SOURCE_REPO} (branch: ${SOURCE_BRANCH:-main})..."
  as_app git clone --depth 1 --branch "${SOURCE_BRANCH:-main}" "$SOURCE_REPO" /app/workspace/src
  cd /app/workspace/src
fi

if [ -f package.json ]; then
  echo "Installing package.json dependencies..."
  as_app npm install --omit=dev
fi

if [ -n "$STARTUP_COMMAND" ]; then
  echo "Running: $STARTUP_COMMAND"
  exec setpriv --reuid=appuser --regid=appuser --init-groups -- sh -c "$STARTUP_COMMAND"
elif [ -f index.js ]; then
  exec setpriv --reuid=appuser --regid=appuser --init-groups -- node index.js
else
  echo "No agent entrypoint. Set STARTUP_COMMAND; the bridge is at /tmp/1claw-bridge.json."
  exec setpriv --reuid=appuser --regid=appuser --init-groups -- node -e "
const http = require('http');
http.createServer((req, res) => {
  if (req.url === '/health') { res.writeHead(200); res.end('ok'); }
  else { res.writeHead(404); res.end('not found'); }
}).listen(process.env.PORT || 8000);
"
fi
