// Shared test helpers (no tests here). Every test runs with its own MEDULLA_HOME under the scratch folder and a
// MEDULLA_API that points at a mock server started by the test, never at the default 127.0.0.1:9077.
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const src = (f) => join(ROOT, "src", f);
const SCRATCH = process.env.MEDULLA_TEST_SCRATCH || join(tmpdir(), "medulla-tests");

/** A fresh folder for one test; `home` is the MEDULLA_HOME (not created yet). */
export function tempDir() {
  const dir = join(SCRATCH, `${Date.now()}-${randomBytes(4).toString("hex")}`);
  mkdirSync(dir, { recursive: true });
  return {
    dir,
    home: join(dir, "home"),
    // async with retries: on Windows a process that was just killed can hold its log file for a moment
    cleanup: async () => {
      for (let i = 0; i < 50; i++) {
        try { rmSync(dir, { recursive: true, force: true }); return; } catch { await sleep(100); }
      }
    },
  };
}

/** A port with nothing listening on it (a "server down" address). */
export async function freePort() {
  const s = createServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

/**
 * Mock memory server. `handler(req, body)` returns { status, json } (or undefined for the default).
 * Default: /health 200, everything else 404. Every request is recorded in `requests`.
 */
export async function mockServer(handler = () => undefined) {
  const requests = [];
  const state = { handler };
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", async () => {
      let body = raw;
      try { body = raw ? JSON.parse(raw) : undefined; } catch {}
      const entry = { method: req.method, url: req.url, body };
      requests.push(entry);
      let out;
      try { out = await state.handler(entry); } catch (e) { out = { status: 500, json: { error: String(e) } }; }
      if (!out) out = req.url === "/health" ? { status: 200, json: { status: "healthy" } } : { status: 404, json: {} };
      if (res.destroyed) return;
      res.writeHead(out.status ?? 200, { "Content-Type": "application/json" });
      res.end(out.raw ?? JSON.stringify(out.json ?? {}));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    requests,
    setHandler: (h) => { state.handler = h; },
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }),
  };
}

const STRIP = /^(MEDULLA_|HINDSIGHT_|NODE_OPTIONS$|NODE_TEST_CONTEXT$|FAKE_)/;

/** Env for a child: the parent env without any Medulla/Hindsight settings, plus `extra`. */
export function childEnv(extra) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!STRIP.test(k)) env[k] = v;
  Object.assign(env, extra);
  if (!env.MEDULLA_HOME || !env.MEDULLA_API) throw new Error("test bug: MEDULLA_HOME and MEDULLA_API must be set");
  if (/:9077\b/.test(env.MEDULLA_API)) throw new Error("test bug: never use the live memory server port");
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete env[k];
  return env;
}

/** Run a src script with node; resolves { code, stdout, stderr, ms }. */
export function run(script, args, { env, input, cwd, timeout = 30_000 } = {}) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const c = spawn(process.execPath, [src(script), ...args], { env: childEnv(env), cwd: cwd || ROOT, windowsHide: true });
    let stdout = "", stderr = "";
    c.stdout.on("data", (d) => { stdout += d; });
    c.stderr.on("data", (d) => { stderr += d; });
    const timer = setTimeout(() => { c.kill(); reject(new Error(`${script} ${args.join(" ")} timed out`)); }, timeout);
    c.on("error", reject);
    c.on("close", (code) => { clearTimeout(timer); resolve({ code, stdout, stderr, ms: Date.now() - t0 }); });
    if (input !== undefined) c.stdin.end(input); else c.stdin.end();
  });
}

export async function waitFor(fn, timeout = 10_000, step = 50) {
  const end = Date.now() + timeout;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) return v;
    await sleep(step);
  }
}

export const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
export const killQuietly = (pid) => { try { if (pid) process.kill(pid); } catch {} };

/** A pid that no process has (far above any real pid limit on Windows, Linux or macOS). */
export const DEAD_PID = 2147483644;

/** A long-running node process, unrelated to Medulla. */
export function sleeper(opts = {}) {
  const c = spawn(process.execPath, ["-e", "setInterval(() => {}, 1 << 30)"], { stdio: "ignore", windowsHide: true, ...opts });
  return c;
}

// ---- transcripts -------------------------------------------------------------------------------------------------
let n = 0;
const ts = () => new Date(Date.UTC(2026, 11, 20, 10, 0, n++)).toISOString();
export const user = (text, extra = {}) => JSON.stringify({ type: "user", message: { role: "user", content: text }, timestamp: ts(), ...extra });
export const assistant = (text, extra = {}) => JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] }, timestamp: ts(), ...extra });
export const toolUse = () => JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }] }, timestamp: ts() });
export const toolResult = () => JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "file-list-output" }] }, timestamp: ts() });

export function writeTranscript(path, lines) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, lines.length ? `${lines.join("\n")}\n` : "");
}

/** UTC day, as the saver names its ledger. */
export const utcDay = (offsetDays = 0) => new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);

// ---- fake memory server ------------------------------------------------------------------------------------------
// MEDULLA_SERVER_CMD is an executable started with no arguments. The fake is node itself (no arguments) with this
// file preloaded through NODE_OPTIONS: in that process it serves /health on HINDSIGHT_API_PORT and dumps its env.
// In the idle watcher (`start.mjs watch <pid>`) it records the pid and, with FAKE_FAST_SLEEP, shortens the 60 s sleep.
// With FAKE_LOWMEM it reports 0 free memory to start.mjs. Nothing in src/ is changed.
const PRELOAD = String.raw`
const fs = require("fs"), path = require("path");
const dir = process.env.FAKE_DIR;
const args = process.argv.slice(1);
const note = (f, v) => fs.appendFileSync(path.join(dir, f), v + "\n");
if (dir && args.length === 0) {
  fs.writeFileSync(path.join(dir, "server-env.json"), JSON.stringify(process.env));
  note("server-pid", process.pid);
  require("http").createServer((q, s) => { s.writeHead(q.url === "/health" ? 200 : 404); s.end("{}"); })
    .listen(Number(process.env.HINDSIGHT_API_PORT), process.env.HINDSIGHT_API_HOST);
} else if (dir && args[1] === "watch") {
  note("watcher-pid", process.pid);
  if (process.env.FAKE_FAST_SLEEP) {
    const tp = require("timers/promises"), orig = tp.setTimeout, ms = Number(process.env.FAKE_FAST_SLEEP);
    tp.setTimeout = (t, ...r) => orig(t === 60000 ? ms : t, ...r);
    require("module").syncBuiltinESMExports();
  }
} else if (dir && process.env.FAKE_LOWMEM && /start\.mjs$/.test(args[0] || "")) {
  require("os").freemem = () => 0;
  require("module").syncBuiltinESMExports();
}
`;
/** Env that makes MEDULLA_SERVER_CMD start the fake server; files land in `dir`. */
export function fakeServerEnv(dir, extra = {}) {
  const p = join(dir, "fake-preload.cjs");
  writeFileSync(p, PRELOAD);
  return { MEDULLA_SERVER_CMD: process.execPath, NODE_OPTIONS: `--require "${p.replace(/\\/g, "/")}"`, FAKE_DIR: dir, ...extra };
}
export const pidsIn = (dir, file) => { try { return readFileSync(join(dir, file), "utf8").split("\n").filter(Boolean).map(Number); } catch { return []; } };
/** Kill every fake server / watcher the preload recorded in `dir`. */
export function killFakes(dir) { for (const f of ["server-pid", "watcher-pid", "child-pid", "parent-pid"]) for (const pid of pidsIn(dir, f)) killQuietly(pid); }
