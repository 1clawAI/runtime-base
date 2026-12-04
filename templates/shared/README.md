# Shared runtime template assets

`chat-bridge.js` is the canonical OpenAI-compatible chat server for hermes /
openclaw / openclaude / opencode templates. Docker build context is per-template, so each
template directory holds a copy — keep them in sync when editing.

`user-port.sh` is shared across chat templates (copied via Dockerfile from
`shared/`). It starts chat-bridge on USER_PORT alongside optional STARTUP_COMMAND
and waits for `/health` before the entrypoint blocks.

`hermes-agent-start.sh` and `openclaw-agent-start.sh` wire official integrations:
- Hermes: [1clawAI/1claw-hermes-typescript](https://github.com/1clawAI/1claw-hermes-typescript) patches
  `~/.hermes` then runs `hermes gateway`.
- OpenClaw: [@1claw/openclaw-plugin](https://github.com/1clawAI/1claw-openclaw-plugin)
  then `openclaw gateway` on port 18789.

Default STARTUP_COMMAND is set in the template entrypoint and persisted by Vault
on create when the client omits `startup_command`.

## Headless mode (`claude-code`): `ONECLAW_CHAT_BRIDGE=0`

By default the `claude-code` image puts the chat bridge / native agent server
on `USER_PORT` (the port the sidecar proxies public traffic to) and runs
`STARTUP_COMMAND` in the background beside it. To run Claude Code as a headless
worker behind your own HTTP server instead, set:

| Env | Value | Effect |
| --- | --- | --- |
| `ONECLAW_CHAT_BRIDGE` | `0` | Do not start the chat bridge or native agent server. Any other value, or unset, keeps the default behaviour. |
| `STARTUP_COMMAND` | required | Becomes the `USER_PORT` process, run via `/bin/sh -c` with `PORT=$USER_PORT` exported (as in the base image). Empty → the container exits at once with `FATAL: ONECLAW_CHAT_BRIDGE=0 (headless mode) requires STARTUP_COMMAND`. |

The sidecar, agent pre-auth env (`ONECLAW_TOKEN` / `ONECLAW_API_URL`),
`/app/workspace` and `CLAUDE_CODE_CONFIG_DIR` are set up exactly as in default
mode, so the `claude` CLI is ready to call from your server.

Your server must answer **2xx on `GET /health` or `GET /healthz`** on
`127.0.0.1:$PORT`. The entrypoint waits for that probe at start
(`USER_PORT_HEALTH_TIMEOUT`, default 60 s) and the supervisor re-probes every
`USER_PORT_SUPERVISOR_INTERVAL` seconds (default 10); a process that exits or
fails the probe is stopped and `STARTUP_COMMAND` is run again. Without a health
route the server is restarted every interval. The command's stdout is logged to
stderr.

Example: `ONECLAW_CHAT_BRIDGE=0`, `STARTUP_COMMAND="node /app/workspace/server.js"`.
