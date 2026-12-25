// Shared test helpers (no tests here). Every test runs with its own PAVII_MEMORY_HOME under the scratch folder and a
// PAVII_MEMORY_API that points at a mock server started by the test, never at the default 127.0.0.1:9077.
import { tmpdir, uptime } from "node:os";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, copyFileSync, linkSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { after, afterEach, beforeEach } from "node:test";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const src = (f) => join(ROOT, "src", f);
const SCRATCH = process.env.PAVII_MEMORY_TEST_SCRATCH || join(tmpdir(), "pavii-memory-tests");

/** A fresh folder for one test; `home` is the PAVII_MEMORY_HOME (not created yet). */
export function tempDir() {
  const dir = join(SCRATCH, `${Date.now()}-${randomBytes(4).toString("hex")}`);
  mkdirSync(dir, { recursive: true });
  return {
    dir,
    home: join(dir, "home"),
    // async with retries: on Windows a process that was just killed can hold its log file for a moment
    cleanup: async () => {
      for (let i = 0; i < 150; i++) {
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

const STRIP = /^(PAVII_MEMORY_|HINDSIGHT_|NODE_OPTIONS$|NODE_TEST_CONTEXT$|FAKE_)/;

/** Env for a child: the parent env without any Pavii Memory/Hindsight settings, plus `extra`. */
export function childEnv(extra) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!STRIP.test(k)) env[k] = v;
  Object.assign(env, extra);
  if (!env.PAVII_MEMORY_HOME || !env.PAVII_MEMORY_API) throw new Error("test bug: PAVII_MEMORY_HOME and PAVII_MEMORY_API must be set");
  if (/:9077\b/.test(env.PAVII_MEMORY_API)) throw new Error("test bug: never use the live memory server port");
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

export async function waitFor(fn, timeout = 30_000, step = 50) {
  const end = Date.now() + timeout;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) return v;
    await sleep(step);
  }
}

export const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
/** {name, start, cmd} of a live pid, or null: the same lookup as procInfo in src/start.mjs (not exported there). */
export function procInfoOf(pid) {
  if (!alive(pid)) return null; // no need to start PowerShell or ps for a dead pid
  let name, start, cmd;
  try {
    if (process.platform === "win32") {
      const script = `[Console]::OutputEncoding=[Text.Encoding]::UTF8; $p=Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; if($p){$p.Name; $p.CreationDate.ToUniversalTime().ToString('o'); $p.CommandLine}`;
      const r = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", windowsHide: true, timeout: 15_000 });
      if (r.status !== 0) return null;
      const lines = r.stdout.split(/\r?\n/);
      [name, start] = lines;
      cmd = lines.slice(2).join(" ").trim();
    } else {
      const env = { ...process.env, LC_ALL: "C", TZ: "UTC" };
      const ps = (field) => spawnSync("ps", ["-ww", "-p", String(pid), "-o", field], { encoding: "utf8", env, timeout: 15_000 }).stdout.trim();
      start = ps("lstart=");
      cmd = ps("args=");
      name = basename(cmd.split(" ")[0]);
    }
  } catch { return null; }
  return name && start ? { name: name.toLowerCase(), start, cmd } : null;
}
/** Lower-cased executable name of a live pid, or "". */
export const imageName = (pid) => procInfoOf(pid)?.name ?? "";
/** server.pid as start.mjs writes it: JSON {pid, name, start} of the running process; `over` replaces fields. */
export function pidRecord(pid, over = {}) {
  const p = procInfoOf(pid);
  return JSON.stringify({ pid, name: p?.name, start: p?.start, ...over });
}

// A pid recorded in a file can be reused by an unrelated program (the user's own tools run on this machine), so a
// kill by pid number happens only when the process is one of the test's executables (node or its postgres copy) and,
// when the caller knows it, has the start time seen when the test learned the pid.
const TEST_IMAGES = new Set([basename(process.execPath).toLowerCase(), "node", "node.exe", "postgres", "postgres.exe"]);
export const killQuietly = (pid, start) => {
  try {
    if (!(Number.isInteger(pid) && pid > 0 && pid !== DEAD_PID)) return;
    const p = procInfoOf(pid);
    if (p && TEST_IMAGES.has(p.name) && (start === undefined || p.start === start)) process.kill(pid);
  } catch {}
};
/** Stop a process the test spawned itself, through its handle (never a reused pid). */
export const stopChild = (c) => { try { if (c.exitCode === null && c.signalCode === null) c.kill(); } catch {} };

/** A pid that no process has (far above any real pid limit on Windows, Linux or macOS). */
export const DEAD_PID = 2147483644;

/** A long-running node process, unrelated to Pavii Memory. */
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
// PAVII_MEMORY_SERVER_CMD is an executable started with no arguments. The fake is node itself (no arguments) with this
// file preloaded through NODE_OPTIONS: in that process it serves /health on HINDSIGHT_API_PORT and dumps its env.
// In the idle watcher (`start.mjs watch <pid>`) it records the pid and, with FAKE_FAST_SLEEP, shortens the 60 s sleep.
// Free memory is fixed so the start path does not depend on the machine: 64 GB, or 0 with FAKE_LOWMEM.
// Nothing in src/ is changed.
const PRELOAD = String.raw`
const fs = require("fs"), path = require("path");
// a copy of node named pg_ctl(.exe): act as the fake pg_ctl and never run a script
if (/^pg_ctl(\.exe)?$/i.test(path.basename(process.execPath)) && process.env.FAKE_PGCTL_JS) require(process.env.FAKE_PGCTL_JS);
const dir = process.env.FAKE_DIR;
const args = process.argv.slice(1);
const note = (f, v) => fs.appendFileSync(path.join(dir, f), v + "\n");
// the test ends by removing this token: the fake server and the watcher then exit by themselves, so teardown never
// kills by a pid number that may have been reused
const leaveWithTest = () => {
  const token = path.join(dir, "alive");
  const check = () => { if (!fs.existsSync(token)) process.exit(0); };
  check();
  setInterval(check, 200).unref();
};
if (dir && args.length === 0) {
  leaveWithTest();
  fs.writeFileSync(path.join(dir, "server-env.json"), JSON.stringify(process.env));
  note("server-pid", process.pid);
  require("http").createServer((q, s) => { s.writeHead(q.url === "/health" ? 200 : 404); s.end("{}"); })
    .listen(Number(process.env.HINDSIGHT_API_PORT), process.env.HINDSIGHT_API_HOST);
} else if (dir && args[1] === "watch") {
  leaveWithTest();
  note("watcher-pid", process.pid);
  if (process.env.FAKE_FAST_SLEEP) {
    const tp = require("timers/promises"), orig = tp.setTimeout, ms = Number(process.env.FAKE_FAST_SLEEP);
    tp.setTimeout = (t, ...r) => orig(t === 60000 ? ms : t, ...r);
    require("module").syncBuiltinESMExports();
  }
}
if (dir) {
  require("os").freemem = process.env.FAKE_LOWMEM ? () => 0 : () => 64 * 1024 ** 3;
  require("module").syncBuiltinESMExports();
}
`;
/** Env that makes PAVII_MEMORY_SERVER_CMD start the fake server; files land in `dir`. */
export function fakeServerEnv(dir, extra = {}) {
  const p = join(dir, "fake-preload.cjs");
  writeFileSync(p, PRELOAD);
  writeFileSync(join(dir, "fake-pgctl.cjs"), PGCTL);
  writeFileSync(join(dir, "alive"), "");
  return { PAVII_MEMORY_SERVER_CMD: process.execPath, NODE_OPTIONS: `--require "${p.replace(/\\/g, "/")}"`, FAKE_DIR: dir,
    FAKE_PGCTL_JS: join(dir, "fake-pgctl.cjs"), ...extra };
}
export const pidsIn = (dir, file) => { try { return readFileSync(join(dir, file), "utf8").split("\n").filter(Boolean).map(Number); } catch { return []; } };
/** Pids the preload recorded in `dir`. Positive integers only. */
export function fakePids(dir) {
  return ["server-pid", "watcher-pid"].flatMap((f) => pidsIn(dir, f)).filter((p) => Number.isInteger(p) && p > 0 && p !== DEAD_PID);
}
/** End the fakes of one test: remove their token so they exit, wait, then (image-checked) kill any that did not. */
export async function releaseFakes(dir) {
  rmSync(join(dir, "alive"), { force: true });
  const left = await waitFor(() => fakePids(dir).every((p) => !alive(p)), 10_000);
  if (!left) for (const p of fakePids(dir)) if (alive(p)) killQuietly(p);
  await waitFor(() => fakePids(dir).every((p) => !alive(p)), 10_000);
}

// ---- fake pg0 Postgres -------------------------------------------------------------------------------------------
// stopDatabase() runs <home>/pg0/installation/<v>/bin/pg_ctl(.exe) with no shell. The fake records its arguments in
// <FAKE_DIR>/pgctl-calls (one JSON array per line), then exits 1 with FAKE_PGCTL_FAIL, else kills the pid in
// <-D>/postmaster.pid (as "pg_ctl stop" would) and exits 0. On Windows it is a copy of node.exe named pg_ctl.exe
// that the NODE_OPTIONS preload turns into this script; elsewhere a shell script that runs it with node.
const PGCTL = String.raw`
const fs = require("fs"), path = require("path");
const asExe = /^pg_ctl(\.exe)?$/i.test(path.basename(process.execPath));
const args = asExe ? [path.basename(process.argv[1] || ""), ...process.argv.slice(2)] : process.argv.slice(2);
fs.appendFileSync(path.join(process.env.FAKE_DIR, "pgctl-calls"), JSON.stringify(args) + "\n");
if (process.env.FAKE_PGCTL_FAIL) process.exit(1);
const data = args[args.indexOf("-D") + 1];
try { process.kill(Number(fs.readFileSync(path.join(data, "postmaster.pid"), "utf8").split("\n")[0])); } catch {}
process.exit(0);
`;
export const PGCTL_EXE = process.platform === "win32" ? "pg_ctl.exe" : "pg_ctl";

/** One fake pg_ctl binary per test file (Windows: an 85 MB node.exe copy), hard-linked into each home. */
export function fakePgctlSource(holderDir) {
  const p = join(holderDir, PGCTL_EXE);
  if (process.platform === "win32") copyFileSync(process.execPath, p);
  else { writeFileSync(p, `#!/bin/sh\nexec "${process.execPath}" "$FAKE_PGCTL_JS" "$@"\n`); chmodSync(p, 0o755); }
  return p;
}
/** Put pg_ctl into <home>/pg0/installation/<version>/bin. */
export function installPgctl(home, source, version = "16.4") {
  const bin = join(home, "pg0", "installation", version, "bin");
  mkdirSync(bin, { recursive: true });
  linkSync(source, join(bin, PGCTL_EXE));
  return bin;
}
/** Write <home>/pg0/instances/<name>/data/postmaster.pid for `pid`; returns the data folder. */
export function writePostmaster(home, name, pid, content) {
  const data = join(home, "pg0", "instances", name, "data");
  mkdirSync(data, { recursive: true });
  writeFileSync(join(data, "postmaster.pid"), content ?? `${pid}\n${data}\n1798190000\n5432\n\nlocalhost\n`);
  return data;
}
export const pgctlCalls = (dir) => { try { return readFileSync(join(dir, "pgctl-calls"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };

// ---- banks -------------------------------------------------------------------------------------------------------
/** The bank src/config.mjs gives `dir`, computed by the real bankFor in a child with the same env as a test child. */
export function bankOf(dir, env = {}) {
  const url = pathToFileURL(src("config.mjs")).href;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", `const m = await import(${JSON.stringify(url)}); process.stdout.write(m.bankFor(process.argv[1]));`, dir],
    { env: childEnv({ PAVII_MEMORY_HOME: "unused", PAVII_MEMORY_API: "http://127.0.0.1:1", ...env }), encoding: "utf8", windowsHide: true });
  if (r.status !== 0) throw new Error(`bankOf failed: ${r.stderr}`);
  return r.stdout;
}
/** The documented bank shape for a project root, written independently of src: readable name + 8 hex of sha256. */
export function expectedBank(root) {
  let p = resolve(root).replaceAll("\\", "/").replace(/\/$/, "");
  if (process.platform === "win32") p = p.toLowerCase();
  const readable = p.slice(p.lastIndexOf("/") + 1).replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 40);
  return `pavii-memory::${readable}-${createHash("sha256").update(p).digest("hex").slice(0, 8)}`;
}

/** A copy of node named postgres(.exe), so a fake postmaster has a postgres image name. */
export function fakePostgresSource(holderDir) {
  const p = join(holderDir, process.platform === "win32" ? "postgres.exe" : "postgres");
  copyFileSync(process.execPath, p);
  if (process.platform !== "win32") chmodSync(p, 0o755);
  return p;
}
/** A long-running process whose image starts with "postgres" (the fallback kills only those). */
export function postmaster(source, data, opts = {}) {
  // "-D <data>" only puts the data folder in the command line, as a real postmaster has it; the fake ignores it
  const args = ["-e", "setInterval(() => {}, 1 << 30)", ...(data ? ["--", "-D", data] : [])];
  return spawn(source, args, { stdio: "ignore", windowsHide: true, detached: true, ...opts });
}
/** A stand-in for some other long-running program: a copy of node named `name` (e.g. hindsight-api.exe). */
export function copyNodeAs(holderDir, name) {
  const p = join(holderDir, name);
  copyFileSync(process.execPath, p);
  if (process.platform !== "win32") chmodSync(p, 0o755);
  return p;
}

// ---- cli stop and the database -----------------------------------------------------------------------------------
/** Hooks and fixtures for the `cli.mjs stop` database tests; call inside their describe. `tmp` is new for every test. */
export function stopDbFixture() {
  const tmp = {}, procs = [];
  const holder = tempDir(), pgctl = fakePgctlSource(holder.dir), pgsrc = fakePostgresSource(holder.dir);
  let srv, projDir;
  after(() => holder.cleanup());
  beforeEach(async () => {
    Object.assign(tmp, tempDir());
    projDir = join(tmp.dir, "myproj");
    mkdirSync(projDir, { recursive: true });
    procs.length = 0;
    srv = await mockServer();
  });
  afterEach(async () => {
    for (const p of procs) stopChild(p);
    await srv.close();
    await tmp.cleanup();
  });

  const startLog = () => { try { return readFileSync(join(tmp.home, "logs", "start.log"), "utf8"); } catch { return ""; } };
  const env = (extra = {}) => fakeServerEnv(tmp.dir, extra);
  const stop = (extra) => run("cli.mjs", ["stop"], { cwd: projDir, env: { PAVII_MEMORY_HOME: tmp.home, PAVII_MEMORY_API: srv.url, ...env(extra) } });
  const pidFile = () => join(tmp.home, "server.pid");
  const preBoot = (p) => { const t = (Date.now() - uptime() * 1000 - 3_600_000) / 1000; utimesSync(p, t, t); };
  /** A detached sleeper standing in for an orphaned postgres. */
  const proc = () => { const p = sleeper({ detached: true }); procs.push(p); return p; };
  /** A live "server" and its fresh server.pid. */
  function server() { const s = proc(); mkdirSync(tmp.home, { recursive: true }); writeFileSync(pidFile(), pidRecord(s.pid)); return s; }
  const dataOf = (inst) => join(tmp.home, "pg0", "instances", inst, "data");
  /** A detached postgres(.exe) whose command line holds `-D <data>` (default: our instance inst1). */
  const pg = (data = dataOf("inst1")) => { const p = postmaster(pgsrc, data); procs.push(p); return p; };
  const startWatched = (extra) => run("start.mjs", [], { cwd: projDir, env: { PAVII_MEMORY_HOME: tmp.home, PAVII_MEMORY_API: `http://127.0.0.1:${extra.port}`, ...env({ FAKE_FAST_SLEEP: "150", ...extra.env }) } });
  return { tmp, procs, startLog, pgctl, stop, pidFile, preBoot, proc, server, dataOf, pg, startWatched };
}
