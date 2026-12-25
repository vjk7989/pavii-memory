// start.mjs: ensureServer outcomes and the idle watcher, against a fake server (node + a preload, see helpers.mjs).
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { basename } from "node:path";
import { DEAD_PID, alive, fakeServerEnv, freePort, killQuietly, mockServer, pidRecord, pidsIn, procInfoOf, releaseFakes, run, sleeper, stopChild, tempDir, waitFor } from "./helpers.mjs";

let tmp, api, procs;
const pidFile = () => join(tmp.home, "server.pid");
const startLog = () => { try { return readFileSync(join(tmp.home, "logs", "start.log"), "utf8"); } catch { return ""; } };
const spawned = () => existsSync(join(tmp.dir, "server-env.json"));
const start = (env = {}) => run("start.mjs", [], { env: { PAVII_MEMORY_HOME: tmp.home, PAVII_MEMORY_API: api, ...env } });
const startFake = (extra = {}) => start(fakeServerEnv(tmp.dir, extra));

beforeEach(async () => { tmp = tempDir(); api = `http://127.0.0.1:${await freePort()}`; procs = []; });
afterEach(async () => {
  await releaseFakes(tmp.dir);
  for (const p of procs) stopChild(p);
  await tmp.cleanup();
});

describe("ensureServer", () => {
  test("no PAVII_MEMORY_SERVER_CMD: no-command, nothing spawned", async () => {
    const r = await start();
    assert.equal(r.stdout.trim(), "memory server: no-command");
    assert.ok(!existsSync(pidFile()));
    assert.match(startLog(), /PAVII_MEMORY_SERVER_CMD is not set/);
  });

  test("server already healthy: running, nothing spawned", async () => {
    const srv = await mockServer();
    try {
      api = srv.url;
      assert.equal((await startFake()).stdout.trim(), "memory server: running");
      assert.ok(!spawned());
      assert.ok(!existsSync(pidFile()));
    } finally { await srv.close(); }
  });

  test("live pid whose record matches (same name and start): starting, nothing spawned", async () => {
    const s = sleeper(); procs.push(s);
    mkdirSync(tmp.home, { recursive: true });
    const rec = pidRecord(s.pid);
    assert.ok(JSON.parse(rec).start, "fixture has a start time");
    writeFileSync(pidFile(), rec);
    assert.equal((await startFake()).stdout.trim(), "memory server: starting");
    assert.ok(!spawned());
    assert.equal(readFileSync(pidFile(), "utf8"), rec);
  });

  const unknownRecords = [
    ["old one-line server.pid", (p) => String(p)],
    ["old two-line server.pid", (p) => `${p}\nnode.exe`],
    ["record without a start", (p) => JSON.stringify({ pid: p, name: "node.exe" })],
    ["record without a name", (p) => JSON.stringify({ pid: p, start: "2001-01-01T00:00:00.0000000Z" })],
  ];
  for (const [name, make] of unknownRecords) {
    test(`live pid, ${name}: nothing to compare, so starting, nothing spawned`, async () => {
      const s = sleeper(); procs.push(s);
      mkdirSync(tmp.home, { recursive: true });
      const rec = make(s.pid);
      writeFileSync(pidFile(), rec);
      assert.equal((await startFake()).stdout.trim(), "memory server: starting");
      assert.ok(!spawned());
      assert.equal(readFileSync(pidFile(), "utf8"), rec);
      assert.ok(alive(s.pid));
    });
  }

  for (const [name, over] of [["the same name but a different start", { start: "2001-01-01T00:00:00.0000000Z" }], ["another program's name", { name: "other-program.exe" }]]) {
    test(`live pid with ${name} (pid reused): a new server starts, the other process is untouched`, async () => {
      const s = sleeper(); procs.push(s);
      mkdirSync(tmp.home, { recursive: true });
      writeFileSync(pidFile(), pidRecord(s.pid, over));
      assert.equal((await startFake()).stdout.trim(), "memory server: started");
      assert.ok(await waitFor(() => pidsIn(tmp.dir, "server-pid").length === 1));
      const fresh = pidsIn(tmp.dir, "server-pid")[0];
      assert.notEqual(fresh, s.pid);
      assert.equal(JSON.parse(readFileSync(pidFile(), "utf8")).pid, fresh);
      assert.match(startLog(), new RegExp(`server.pid ${s.pid} now belongs to another program; not stopped`));
      assert.ok(alive(s.pid));
    });
  }

  test("dead pid in the new format does not block a start", async () => {
    mkdirSync(tmp.home, { recursive: true });
    writeFileSync(pidFile(), pidRecord(DEAD_PID, { name: "node.exe", start: "2001-01-01T00:00:00.0000000Z" }));
    assert.equal((await startFake()).stdout.trim(), "memory server: started");
  });

  test("dead pid in server.pid does not block a start", async () => {
    mkdirSync(tmp.home, { recursive: true });
    writeFileSync(pidFile(), String(DEAD_PID));
    assert.equal((await startFake()).stdout.trim(), "memory server: started");
  });

  test("fake server cmd: started, server.pid written, env carries the privacy settings, then running", async () => {
    const r = await startFake();
    assert.equal(r.stdout.trim(), "memory server: started");
    assert.ok(await waitFor(() => spawned(), 30_000), "fake server ran");
    const env = JSON.parse(readFileSync(join(tmp.dir, "server-env.json"), "utf8"));
    const serverPid = pidsIn(tmp.dir, "server-pid")[0];
    const rec = JSON.parse(readFileSync(pidFile(), "utf8"));
    const now = procInfoOf(serverPid);
    assert.deepEqual(rec, { pid: serverPid, name: now.name, start: now.start }, "pid, name and start of the running server");
    assert.equal(rec.name, basename(process.execPath).toLowerCase());
    assert.equal(env.HINDSIGHT_API_LLM_TRACE_ENABLED, "false");
    assert.equal(env.HINDSIGHT_API_LLM_TRACE_DELETE_WITH_DOCUMENT, "true");
    assert.equal(env.HINDSIGHT_API_ENABLE_OBSERVATIONS, "false");
    assert.equal(env.HINDSIGHT_API_ENABLE_AUTO_CONSOLIDATION, "false");
    assert.equal(env.HINDSIGHT_API_PORT, new URL(api).port);
    assert.equal(env.HINDSIGHT_API_HOST, "127.0.0.1");
    assert.equal(env.PG0_HOME, join(tmp.home, "pg0"));
    assert.equal(env.TMP, join(tmp.home, "tmp"));
    assert.equal(env.TEMP, join(tmp.home, "tmp"));
    assert.match(startLog(), /started server pid \d+/);
    assert.ok(await waitFor(() => pidsIn(tmp.dir, "watcher-pid").length === 1), "idle watcher started");
    // it answers health now: a second call does not start another
    assert.ok(await waitFor(async () => (await start()).stdout.trim() === "memory server: running", 30_000));
    assert.equal(pidsIn(tmp.dir, "server-pid").length, 1);
  });

  test("user's own HINDSIGHT_API_LLM_TRACE_ENABLED=true is overridden to false", async () => {
    await startFake({ HINDSIGHT_API_LLM_TRACE_ENABLED: "true", HINDSIGHT_API_ENABLE_OBSERVATIONS: "true", HINDSIGHT_API_LLM_PROVIDER: "mine" });
    assert.ok(await waitFor(() => spawned(), 30_000));
    const env = JSON.parse(readFileSync(join(tmp.dir, "server-env.json"), "utf8"));
    assert.equal(env.HINDSIGHT_API_LLM_TRACE_ENABLED, "false");
    assert.equal(env.HINDSIGHT_API_ENABLE_OBSERVATIONS, "false");
    assert.equal(env.HINDSIGHT_API_LLM_PROVIDER, "mine", "the user's model settings pass through");
  });

  test("low free memory: low-memory, nothing spawned (freemem forced to 0)", async () => {
    const r = await startFake({ FAKE_LOWMEM: "1" });
    assert.equal(r.stdout.trim(), "memory server: low-memory");
    assert.ok(!spawned());
    assert.match(startLog(), /not started: only 0\.00 GB free/);
  });

  test("a fresh start.lock (another session starting): starting", async () => {
    mkdirSync(join(tmp.home, "start.lock"), { recursive: true });
    assert.equal((await startFake()).stdout.trim(), "memory server: starting");
    assert.ok(!spawned());
  });

  test("a start.lock older than 3 minutes is taken over", async () => {
    const lock = join(tmp.home, "start.lock");
    mkdirSync(lock, { recursive: true });
    const t = (Date.now() - 181_000) / 1000;
    utimesSync(lock, t, t);
    assert.equal((await startFake()).stdout.trim(), "memory server: started");
  });

  test("a wrong command path: error, logged", async () => {
    const r = await start({ PAVII_MEMORY_SERVER_CMD: join(tmp.dir, "no such dir", "hindsight-api.exe") });
    assert.equal(r.code, 0);
    assert.equal(r.stdout.trim(), "memory server: error");
    assert.match(startLog(), /not started:/);
    assert.ok(!existsSync(pidFile()));
  });

  test("after a failed start (wrong path), a corrected command starts at once", async () => {
    await start({ PAVII_MEMORY_SERVER_CMD: join(tmp.dir, "missing.exe") });
    assert.equal((await startFake()).stdout.trim(), "memory server: started");
  });
});

describe("a server run as a script is recorded from the running process", () => {
  // macOS/Linux install a venv script (an interpreter running a file). Here: node running a .mjs through its shebang.
  // Windows cannot start a script without a shell, so there the fake is node itself (an .exe), recorded the same way.
  test("recorded at start, then `stop` finds the same name and start and stops it", async () => {
    const env = fakeServerEnv(tmp.dir);
    if (process.platform !== "win32") {
      const script = join(tmp.dir, "hindsight-api.mjs");
      writeFileSync(script, [
        `#!${process.execPath}`,
        'import { appendFileSync, existsSync } from "node:fs"; import { createServer } from "node:http"; import { join } from "node:path";',
        "const dir = process.env.FAKE_DIR;",
        'setInterval(() => { if (!existsSync(join(dir, "alive"))) process.exit(0); }, 200);',
        'appendFileSync(join(dir, "server-pid"), process.pid + "\\n");',
        'createServer((q, s) => { s.writeHead(q.url === "/health" ? 200 : 404); s.end("{}"); }).listen(Number(process.env.HINDSIGHT_API_PORT), process.env.HINDSIGHT_API_HOST);',
      ].join("\n"));
      chmodSync(script, 0o755);
      env.PAVII_MEMORY_SERVER_CMD = script;
    }
    assert.equal((await start(env)).stdout.trim(), "memory server: started");
    assert.ok(await waitFor(() => pidsIn(tmp.dir, "server-pid").length === 1));
    const pid = pidsIn(tmp.dir, "server-pid")[0];
    const rec = JSON.parse(readFileSync(pidFile(), "utf8"));
    assert.equal(rec.pid, pid);
    assert.equal(rec.name, procInfoOf(pid).name, "the name is read from the running process, not from the command");
    const r = await run("cli.mjs", ["stop"], { env: { PAVII_MEMORY_HOME: tmp.home, PAVII_MEMORY_API: api } });
    assert.equal(r.stdout.trim(), `stopped server pid ${pid}`);
    assert.ok(await waitFor(() => !alive(pid)));
  });
});

describe("idle watcher (60 s sleep shortened by the preload)", () => {
  const FAST = { FAKE_FAST_SLEEP: "150" };

  test("stops the fake server after PAVII_MEMORY_IDLE_STOP_MIN without activity", async () => {
    const r = await startFake({ ...FAST, PAVII_MEMORY_IDLE_STOP_MIN: "0.01" });
    assert.equal(r.stdout.trim(), "memory server: started");
    assert.ok(await waitFor(() => pidsIn(tmp.dir, "server-pid").length === 1));
    const pid = pidsIn(tmp.dir, "server-pid")[0];
    const why = () => `start.log:\n${startLog()}\nwatchers: ${pidsIn(tmp.dir, "watcher-pid")}`;
    assert.ok(await waitFor(() => !alive(pid), 30_000), `server stopped; ${why()}`);
    assert.ok(await waitFor(() => !existsSync(pidFile()), 30_000), `server.pid removed; ${why()}`);
    assert.ok(await waitFor(() => new RegExp(`stopped idle server pid ${pid}`).test(startLog())), `idle stop logged; ${why()}`);
    assert.ok(await waitFor(() => !alive(pidsIn(tmp.dir, "watcher-pid")[0]), 30_000), "watcher exits");
  });

  test("PAVII_MEMORY_IDLE_STOP_MIN=0 never stops it", async () => {
    await startFake({ ...FAST, PAVII_MEMORY_IDLE_STOP_MIN: "0" });
    // wait for both to be up (under load the watcher can take a while to start), then watch for 2 s: nothing may stop
    assert.ok(await waitFor(() => pidsIn(tmp.dir, "server-pid").length === 1 && pidsIn(tmp.dir, "watcher-pid").length === 1, 30_000), "server and watcher started");
    await new Promise((r) => setTimeout(r, 2000)); // observation window: about 13 watcher rounds at 150 ms
    assert.ok(alive(pidsIn(tmp.dir, "server-pid")[0]));
    assert.ok(alive(pidsIn(tmp.dir, "watcher-pid")[0]));
  });

  test("activity keeps it running; it stops once activity ends", async () => {
    await startFake({ ...FAST, PAVII_MEMORY_IDLE_STOP_MIN: "0.1" }); // 6 s: wide enough that a stalled writer under load is not "inactive"
    assert.ok(await waitFor(() => pidsIn(tmp.dir, "server-pid").length === 1));
    const pid = pidsIn(tmp.dir, "server-pid")[0];
    const act = join(tmp.home, "activity");
    const until = Date.now() + 9000;
    while (Date.now() < until) { writeFileSync(act, String(Date.now())); await new Promise((r) => setTimeout(r, 200)); }
    assert.ok(alive(pid), "still running while active");
    assert.ok(await waitFor(() => !alive(pid), 30_000), "stopped after activity ended");
  });

  test("a replaced server.pid makes the watcher leave the server alone", async () => {
    await startFake({ ...FAST, PAVII_MEMORY_IDLE_STOP_MIN: "0.5" }); // 30 s: idle must not fire here
    assert.ok(await waitFor(() => pidsIn(tmp.dir, "watcher-pid").length === 1 && pidsIn(tmp.dir, "server-pid").length === 1));
    const pid = pidsIn(tmp.dir, "server-pid")[0];
    const other = sleeper(); procs.push(other);
    writeFileSync(pidFile(), pidRecord(other.pid));
    assert.ok(await waitFor(() => !alive(pidsIn(tmp.dir, "watcher-pid")[0]), 30_000), "watcher exits");
    assert.ok(alive(pid) && alive(other.pid));
  });

  test("a server that died by itself: watcher removes server.pid", async () => {
    await startFake({ ...FAST, PAVII_MEMORY_IDLE_STOP_MIN: "0" });
    assert.ok(await waitFor(() => pidsIn(tmp.dir, "watcher-pid").length === 1 && pidsIn(tmp.dir, "server-pid").length === 1));
    killQuietly(pidsIn(tmp.dir, "server-pid")[0]);
    assert.ok(await waitFor(() => !existsSync(pidFile()), 30_000));
  });
});
