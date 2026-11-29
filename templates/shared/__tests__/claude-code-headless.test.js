"use strict";
/**
 * Headless mode for the claude-code image (ONECLAW_CHAT_BRIDGE=0).
 *
 * A customer running Claude Code as a worker behind their own HTTP server
 * needs USER_PORT for that server. By default the entrypoint puts the chat
 * bridge there and runs STARTUP_COMMAND in the background, so the server can
 * never bind. With ONECLAW_CHAT_BRIDGE=0 the bridge is skipped and
 * STARTUP_COMMAND becomes the supervised USER_PORT process.
 *
 * The entrypoint hardcodes /app paths, so the branching tests run a copy with
 * /app rewritten to a temp dir and user-port.sh replaced by a stub that
 * records which helpers were called. The helper tests source the real
 * user-port.sh.
 *
 * Run: node --test templates/shared/__tests__/claude-code-headless.test.js
 */
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const { spawnSync, spawn } = require("node:child_process");

const ENTRYPOINT = path.join(__dirname, "../../claude-code/entrypoint.sh");
const USER_PORT_SH = path.join(__dirname, "../user-port.sh");

// Minimal env: never leak the developer's ONECLAW_* / STARTUP_COMMAND in.
function baseEnv(extra) {
  return { PATH: process.env.PATH, HOME: os.tmpdir(), ...extra };
}

const STUB = `
start_user_port_listener() { echo "CALL start_user_port_listener PORT=\${PORT:-}" >&2; echo 4242; }
start_user_command_listener() { echo "CALL start_user_command_listener" >&2; echo 4343; }
wait_for_user_port_health() { echo "CALL wait_for_user_port_health" >&2; }
supervise_user_port_listener() { echo "CALL supervise_user_port_listener $*" >&2; exit 0; }
`;

function runStubbedEntrypoint(env) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-headless-"));
  fs.mkdirSync(path.join(dir, "workspace"));
  fs.writeFileSync(path.join(dir, "user-port.sh"), STUB);
  const script = fs.readFileSync(ENTRYPOINT, "utf8").split("/app/").join(dir + "/");
  const copy = path.join(dir, "entrypoint.sh");
  fs.writeFileSync(copy, script);
  const r = spawnSync("sh", [copy], { env: baseEnv(env), encoding: "utf8", timeout: 10000 });
  fs.rmSync(dir, { recursive: true, force: true });
  return { status: r.status, out: r.stdout + r.stderr };
}

test("headless mode without STARTUP_COMMAND fails fast with FATAL (real entrypoint)", () => {
  const r = spawnSync("sh", [ENTRYPOINT], {
    env: baseEnv({ ONECLAW_CHAT_BRIDGE: "0" }),
    encoding: "utf8",
    timeout: 10000,
  });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /FATAL: ONECLAW_CHAT_BRIDGE=0 \(headless mode\) requires STARTUP_COMMAND/);
  // Fails before touching /app/workspace, so it is the check that stopped it.
  assert.doesNotMatch(r.stderr, /can't cd|No such file/);
});

test("headless mode with a blank STARTUP_COMMAND also fails fast", () => {
  const r = runStubbedEntrypoint({ ONECLAW_CHAT_BRIDGE: "0", STARTUP_COMMAND: "" });
  assert.notEqual(r.status, 0);
  assert.match(r.out, /FATAL: ONECLAW_CHAT_BRIDGE=0/);
  assert.doesNotMatch(r.out, /CALL /);
});

test("default mode (unset) still starts the bridge listener and supervises it", () => {
  const r = runStubbedEntrypoint({});
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /CALL start_user_port_listener/);
  assert.match(r.out, /CALL wait_for_user_port_health/);
  // Supervisor called with the pid only — the default starter/stopper.
  assert.match(r.out, /CALL supervise_user_port_listener 4242\n/);
  assert.doesNotMatch(r.out, /start_user_command_listener|Headless/);
});

test("default mode with STARTUP_COMMAND still runs it in the background beside the bridge", () => {
  const r = runStubbedEntrypoint({ STARTUP_COMMAND: "true" });
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /Running STARTUP_COMMAND in background: true/);
  assert.match(r.out, /CALL start_user_port_listener/);
  assert.doesNotMatch(r.out, /start_user_command_listener|Headless/);
});

test("any ONECLAW_CHAT_BRIDGE value other than 0 is default mode", () => {
  for (const v of ["1", "false", "no", "00", " 0"]) {
    const r = runStubbedEntrypoint({ ONECLAW_CHAT_BRIDGE: v });
    assert.equal(r.status, 0, `${JSON.stringify(v)}: ${r.out}`);
    assert.match(r.out, /CALL start_user_port_listener/, JSON.stringify(v));
    assert.doesNotMatch(r.out, /start_user_command_listener/, JSON.stringify(v));
  }
});

test("headless mode runs STARTUP_COMMAND as the listener, never the bridge", () => {
  const r = runStubbedEntrypoint({ ONECLAW_CHAT_BRIDGE: "0", STARTUP_COMMAND: "node server.js" });
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /Headless mode \(ONECLAW_CHAT_BRIDGE=0\)/);
  assert.match(r.out, /CALL start_user_command_listener/);
  assert.match(r.out, /CALL wait_for_user_port_health/);
  assert.match(
    r.out,
    /CALL supervise_user_port_listener 4343 start_user_command_listener stop_user_command_listener/,
  );
  assert.doesNotMatch(r.out, /start_user_port_listener|Running STARTUP_COMMAND in background/);
});

// --- real user-port.sh helpers -------------------------------------------

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

// A server that only answers /health when it was given PORT (proves PORT=USER_PORT)
// and logs a start line each time it boots.
function serverCommand(marker) {
  const js =
    "const p=process.env.PORT;" +
    `console.log('${marker} start port='+p);` +
    "require('http').createServer((q,s)=>{s.writeHead(q.url==='/health'?200:404);s.end('ok')})" +
    ".listen(Number(p),'127.0.0.1')";
  return `exec node -e "${js}"`;
}

test("start_user_command_listener returns a pid at once, exports PORT, and the server becomes healthy", async () => {
  const port = await freePort();
  const script = `
set -e
. "${USER_PORT_SH}"
USER_PID=$(start_user_command_listener)
case "$USER_PID" in ''|*[!0-9]*) echo "BADPID $USER_PID"; exit 3;; esac
USER_PORT_HEALTH_TIMEOUT=10 wait_for_user_port_health
_probe_user_port_health || { echo "UNHEALTHY"; exit 4; }
stop_user_command_listener "$USER_PID"
# The pid is not our child (it was started inside $(...)), so poll for init to reap it.
i=0; while kill -0 "$USER_PID" 2>/dev/null && [ $i -lt 20 ]; do sleep 0.1; i=$((i+1)); done
if kill -0 "$USER_PID" 2>/dev/null; then echo "STILL_ALIVE"; exit 5; fi
echo DONE
`;
  const started = Date.now();
  const r = spawnSync("sh", ["-c", script], {
    env: baseEnv({ USER_PORT: String(port), STARTUP_COMMAND: serverCommand("SRV") }),
    encoding: "utf8",
    timeout: 20000,
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /DONE/);
  assert.match(r.stderr, new RegExp(`SRV start port=${port}`));
  assert.match(r.stderr, /User app health check passed/);
  assert.ok(Date.now() - started < 15000, "command substitution must not block on the server");
});

test("start_user_command_listener refuses an empty STARTUP_COMMAND", () => {
  const r = spawnSync("sh", ["-c", `. "${USER_PORT_SH}"; start_user_command_listener; echo "rc=$?"`], {
    env: baseEnv({ USER_PORT: "1" }),
    encoding: "utf8",
  });
  assert.match(r.stdout, /rc=1/);
  assert.match(r.stderr, /FATAL: STARTUP_COMMAND is empty/);
});

test("headless supervisor restarts STARTUP_COMMAND (not the bridge) when it dies", async () => {
  const port = await freePort();
  const script = `
. "${USER_PORT_SH}"
USER_PID=$(start_user_command_listener)
USER_PORT_HEALTH_TIMEOUT=10 wait_for_user_port_health
echo "FIRST_PID=$USER_PID" >&2
kill "$USER_PID"
USER_PORT_SUPERVISOR_INTERVAL=1 USER_PORT_HEALTH_TIMEOUT=10 \\
  supervise_user_port_listener "$USER_PID" start_user_command_listener stop_user_command_listener
`;
  const child = spawn("sh", ["-c", script], {
    env: baseEnv({ USER_PORT: String(port), STARTUP_COMMAND: serverCommand("SRV") }),
    detached: true,
  });
  let err = "";
  child.stderr.on("data", (d) => (err += d));
  child.stdout.on("data", () => {});
  try {
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      if ((err.match(/^SRV start port=/gm) || []).length >= 2 && /health check passed[\s\S]*health check passed/.test(err)) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.equal((err.match(/^SRV start port=/gm) || []).length, 2, err);
    assert.match(err, /restarting/);
    assert.doesNotMatch(err, /chat bridge|NATIVE agent server/);
  } finally {
    try { process.kill(-child.pid, "SIGKILL"); } catch {}
    // The restarted server is in its own group when setsid exists; kill by port owner.
    spawnSync("sh", ["-c", `pkill -f "SRV start port" || true`]);
  }
});
