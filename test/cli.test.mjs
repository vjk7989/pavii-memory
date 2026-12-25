// cli.mjs: run as `node src/cli.mjs ...` with an isolated home and a mock server.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { uptime } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import { DEAD_PID, alive, bankOf, expectedBank, fakePgctlSource, fakeServerEnv, freePort, installPgctl, copyNodeAs, fakePostgresSource, imageName, killQuietly, pidRecord, postmaster, procInfoOf, releaseFakes, stopChild, mockServer, pgctlCalls, pidsIn, run, sleeper, tempDir, utcDay, waitFor, writePostmaster } from "./helpers.mjs";

let tmp, srv, projDir, procs, docs, deleted;
const sessions = () => join(tmp.home, "sessions");
const writeState = (id, s) => { mkdirSync(sessions(), { recursive: true }); writeFileSync(join(sessions(), `${id}.json`), JSON.stringify(s)); };
const cli = (args, { env = {}, api } = {}) => run("cli.mjs", args, { cwd: projDir, env: { PAVII_MEMORY_HOME: tmp.home, PAVII_MEMORY_API: api || srv.url, ...env } });
let CWD_BANK; // the bank of the cwd project folder, set per test
const enc = encodeURIComponent;

// documents per bank; GET .../documents?limit&offset pages them, DELETE removes one; DELETE bank drops the bank
function handler({ method, url }) {
  const u = new URL(url, "http://x");
  const m = /^\/v1\/default\/banks\/([^/]+)(\/.*)?$/.exec(u.pathname);
  if (!m) return undefined;
  const bank = decodeURIComponent(m[1]);
  const rest = m[2] || "";
  if (method === "GET" && rest === "/documents") {
    const all = docs[bank] || [];
    const limit = Number(u.searchParams.get("limit")), offset = Number(u.searchParams.get("offset"));
    return { status: 200, json: { items: all.slice(offset, offset + limit).map((id) => ({ id })), total: all.length } };
  }
  if (method === "DELETE" && rest.startsWith("/documents/")) {
    const id = decodeURIComponent(rest.slice("/documents/".length));
    deleted.push({ bank, id });
    docs[bank] = (docs[bank] || []).filter((d) => d !== id);
    return { status: 200, json: { success: true } };
  }
  if (method === "DELETE" && rest === "") { deleted.push({ bank, all: true }); delete docs[bank]; return { status: 200, json: { success: true } }; }
  if (method === "GET" && rest === "/stats") return { status: 200, json: { total_nodes: 7, total_documents: 3, bank_id: bank, nested: { a: 1 } } };
  return undefined;
}

beforeEach(async () => {
  tmp = tempDir();
  projDir = join(tmp.dir, "myproj");
  mkdirSync(projDir, { recursive: true });
  CWD_BANK = bankOf(projDir);
  procs = []; docs = {}; deleted = [];
  srv = await mockServer(handler);
});
afterEach(async () => {
  for (const p of procs) if (typeof p.kill === "function") stopChild(p); else killQuietly(p.pid, p.start); // grandchildren: name and start checked
  await srv.close();
  await tmp.cleanup();
});

describe("cli: usage", () => {
  const bad = [[], ["nope"], ["forget"], ["forget", "session"], ["forget", "session", "../x"], ["forget", "session", "a:b"],
    ["forget", "session", "C:\\x"], ["forget", "everything"], ["status", "--nope"], ["forget", "project", "--bank"]];
  for (const args of bad) {
    test(`${JSON.stringify(args)} -> usage, exit 2`, async () => {
      const r = await cli(args);
      assert.equal(r.code, 2);
      assert.match(r.stderr, /^usage: pavii-memory <command>/);
      assert.equal(r.stdout, "");
      assert.equal(deleted.length, 0);
    });
  }
});

describe("cli: server down", () => {
  test("forget session: exit 1 with a message, state kept", async () => {
    writeState("s1", { bank: "b", transcript: "x", saved: 0 });
    const r = await cli(["forget", "session", "s1"], { api: `http://127.0.0.1:${await freePort()}` });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /^pavii-memory: the memory server at http:\/\/127\.0\.0\.1:\d+ is not running; start it with: pavii-memory start/);
    assert.ok(existsSync(join(sessions(), "s1.json")));
  });

  test("forget project --yes: exit 1 with a message", async () => {
    const r = await cli(["forget", "project", "--yes"], { api: `http://127.0.0.1:${await freePort()}` });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /is not running/);
  });

  test("status still works and says down, no stats line", async () => {
    const r = await cli(["status"], { api: `http://127.0.0.1:${await freePort()}` });
    assert.equal(r.code, 0);
    assert.match(r.stdout, /^server: down \(http:\/\/127\.0\.0\.1:\d+\)$/m);
    assert.doesNotMatch(r.stdout, /^stats:/m);
  });
});

describe("cli: status", () => {
  test("prints server, bank, stats, tokens today, paused", async () => {
    mkdirSync(join(tmp.home, "logs"), { recursive: true });
    writeFileSync(join(tmp.home, "logs", `spend-${utcDay()}.json`), JSON.stringify({ input: 100, output: 23, saves: 2 }));
    const r = await cli(["status"], { env: { PAVII_MEMORY_DAILY_TOKENS: "5000" } });
    assert.equal(r.code, 0);
    assert.deepEqual(r.stdout.trim().split(/\r?\n/), [
      `server: up (${srv.url})`,
      `bank: ${CWD_BANK}`,
      "stats: total_nodes=7 total_documents=3",
      "tokens today: 123 / 5000",
      "paused: no",
    ]);
    assert.ok(srv.requests.some((q) => q.url === `/v1/default/banks/${enc(CWD_BANK)}/stats`));
  });

  test("fresh home: 0 tokens, default cap, PAVII_MEMORY_BANK shown", async () => {
    const r = await cli(["status"], { env: { PAVII_MEMORY_BANK: "team" } });
    assert.match(r.stdout, /^bank: team$/m);
    assert.match(r.stdout, /^tokens today: 0 \/ 150000$/m);
  });

  test("stats endpoint error: 'not available', exit 0", async () => {
    srv.setHandler(({ url }) => (url.endsWith("/stats") ? { status: 500, json: {} } : undefined));
    const r = await cli(["status"]);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /^stats: not available \(GET .*HTTP 500\)$/m);
  });
});

describe("cli: pause / resume", () => {
  test("toggles <home>/disabled, both idempotent", async () => {
    const pause = join(tmp.home, "disabled");
    assert.equal((await cli(["resume"])).stdout.trim(), "resumed"); // not paused yet: fine
    assert.ok(!existsSync(pause));
    assert.equal((await cli(["pause"])).stdout.trim(), "paused");
    assert.ok(existsSync(pause));
    await cli(["pause"]);
    assert.ok(existsSync(pause));
    assert.match((await cli(["status"])).stdout, /^paused: yes$/m);
    await cli(["resume"]);
    assert.ok(!existsSync(pause));
    assert.match((await cli(["status"])).stdout, /^paused: no$/m);
  });
});

describe("cli: forget session", () => {
  const mine = ["conversation:s1:1", "conversation:s1:2", "conversation:s1:10"];
  const others = ["conversation:s10:1", "conversation:s1x:1", "conversation:xs1:1", "conversation:S1:1", "s1:1", "conversation:s1", "notes"];

  test("deletes exactly conversation:<id>: documents (s1 does not match s10), across pages", async () => {
    const filler = Array.from({ length: 230 }, (_, i) => `conversation:other${i}:1`);
    docs[CWD_BANK] = [...filler.slice(0, 120), mine[0], ...others, ...filler.slice(120), mine[1], mine[2]];
    writeState("s1", { transcript: "t", saved: 0 }); // no bank stored: the cwd bank is used
    const r = await cli(["forget", "session", "s1"]);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(deleted.map((d) => d.id).sort(), [...mine].sort());
    assert.ok(deleted.every((d) => d.bank === CWD_BANK));
    assert.ok(srv.requests.some((q) => q.method === "DELETE" && q.url.endsWith(`/documents/${enc("conversation:s1:10")}`)), "document id is URL-encoded");
    assert.equal(r.stdout.trim(), `deleted 3 documents of session s1 from bank ${CWD_BANK}`);
    assert.ok(!existsSync(join(sessions(), "s1.json")), "state file removed");
    for (const o of others) assert.ok(docs[CWD_BANK].includes(o), `${o} kept`);
    const offsets = srv.requests.filter((q) => q.url.includes("/documents?")).map((q) => new URL(q.url, "http://x").searchParams.get("offset"));
    assert.deepEqual(offsets, ["0", "100", "200"]);
  });

  test("page boundary: exactly 100 documents makes one page call", async () => {
    docs[CWD_BANK] = Array.from({ length: 100 }, (_, i) => `conversation:s1:${i + 1}`);
    const r = await cli(["forget", "session", "s1"]);
    assert.equal(r.code, 0);
    assert.equal(deleted.length, 100);
    assert.equal(srv.requests.filter((q) => q.url.includes("/documents?")).length, 1);
  });

  test("empty bank: deletes 0, still removes the state file", async () => {
    writeState("s1", { bank: "b1", transcript: "t", saved: 0 });
    const r = await cli(["forget", "session", "s1"]);
    assert.equal(r.code, 0);
    assert.equal(r.stdout.trim(), "deleted 0 documents of session s1 from bank b1");
    assert.ok(!existsSync(join(sessions(), "s1.json")));
  });

  test("bank order: --bank beats the stored state bank", async () => {
    docs.flagbank = ["conversation:s1:1"]; docs.statebank = ["conversation:s1:1"];
    writeState("s1", { bank: "statebank", transcript: "t", saved: 0 });
    await cli(["forget", "session", "s1", "--bank", "flagbank"]);
    assert.deepEqual(deleted, [{ bank: "flagbank", id: "conversation:s1:1" }]);
  });

  test("bank order: stored state bank beats the cwd bank", async () => {
    docs.statebank = ["conversation:s1:1"]; docs[CWD_BANK] = ["conversation:s1:1"];
    writeState("s1", { bank: "statebank", transcript: "t", saved: 0 });
    await cli(["forget", "session", "s1"]);
    assert.deepEqual(deleted, [{ bank: "statebank", id: "conversation:s1:1" }]);
  });

  test("bank order: cwd bank without state or flag; --bank=value form works", async () => {
    docs[CWD_BANK] = ["conversation:s1:1"]; docs["x y"] = ["conversation:s2:1"];
    await cli(["forget", "session", "s1"]);
    await cli(["forget", "session", "s2", "--bank=x y"]);
    assert.deepEqual(deleted, [{ bank: CWD_BANK, id: "conversation:s1:1" }, { bank: "x y", id: "conversation:s2:1" }]);
  });

  test("a delete failing midway: exit 1, state file kept", async () => {
    docs[CWD_BANK] = ["conversation:s1:1", "conversation:s1:2"];
    writeState("s1", { transcript: "t", saved: 0 });
    srv.setHandler((q) => (q.method === "DELETE" ? { status: 500, json: {} } : handler(q)));
    const r = await cli(["forget", "session", "s1"]);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /HTTP 500/);
    assert.ok(existsSync(join(sessions(), "s1.json")));
  });

  test("a malformed documents page (no items) is treated as empty", async () => {
    srv.setHandler((q) => (q.url.includes("/documents?") ? { status: 200, json: { total: 5 } } : handler(q)));
    const r = await cli(["forget", "session", "s1"]);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /deleted 0 documents/);
  });
});

describe("cli: forget project", () => {
  function seed() {
    docs[CWD_BANK] = ["conversation:a:1", "conversation:b:1"];
    writeState("a", { bank: CWD_BANK, transcript: "t", saved: 0 });
    writeState("b", { bank: CWD_BANK, transcript: "t", saved: 0 });
    writeState("c", { bank: "other-bank", transcript: "t", saved: 0 });
    mkdirSync(sessions(), { recursive: true });
    writeFileSync(join(sessions(), "corrupt.json"), "{nope");
  }

  test("without --yes: exit 1, says what it would do, deletes nothing", async () => {
    seed();
    const r = await cli(["forget", "project"]);
    assert.equal(r.code, 1);
    assert.match(r.stdout, new RegExp(`would delete bank ${CWD_BANK} \\(2 documents`));
    assert.match(r.stdout, /Add --yes/);
    assert.equal(deleted.length, 0);
    assert.ok(!srv.requests.some((q) => q.method === "DELETE"));
    assert.deepEqual(readdirSync(sessions()).sort(), ["a.json", "b.json", "c.json", "corrupt.json"]);
  });

  test("with --yes: DELETE the bank, remove only that bank's session states", async () => {
    seed();
    const r = await cli(["forget", "project", "--yes"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout.trim(), `deleted bank ${CWD_BANK}`);
    assert.deepEqual(deleted, [{ bank: CWD_BANK, all: true }]);
    assert.ok(srv.requests.some((q) => q.method === "DELETE" && q.url === `/v1/default/banks/${enc(CWD_BANK)}`));
    assert.deepEqual(readdirSync(sessions()).sort(), ["c.json", "corrupt.json"]);
  });

  test("--bank names the bank; other banks' states stay", async () => {
    seed();
    await cli(["forget", "project", "--bank", "other-bank", "--yes"]);
    assert.deepEqual(deleted, [{ bank: "other-bank", all: true }]);
    assert.deepEqual(readdirSync(sessions()).sort(), ["a.json", "b.json", "corrupt.json"]);
  });

  test("bank DELETE fails: exit 1, no state removed", async () => {
    seed();
    srv.setHandler((q) => (q.method === "DELETE" ? { status: 500, json: {} } : handler(q)));
    const r = await cli(["forget", "project", "--yes"]);
    assert.equal(r.code, 1);
    assert.deepEqual(readdirSync(sessions()).sort(), ["a.json", "b.json", "c.json", "corrupt.json"]);
  });

  test("same folder name in two places: two banks; --yes in one deletes only its bank and its session states", async () => {
    const other = join(tmp.dir, "elsewhere", "myproj");
    mkdirSync(other, { recursive: true });
    const otherBank = bankOf(other);
    assert.notEqual(otherBank, CWD_BANK);
    assert.equal(otherBank.slice(0, -9), CWD_BANK.slice(0, -9), "same readable part, different hash");
    docs[CWD_BANK] = ["conversation:a:1"]; docs[otherBank] = ["conversation:b:1"];
    writeState("a", { bank: CWD_BANK, transcript: "t", saved: 0 });
    writeState("b", { bank: otherBank, transcript: "t", saved: 0 });
    const r = await cli(["forget", "project", "--yes"]); // cwd = projDir
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(deleted, [{ bank: CWD_BANK, all: true }]);
    assert.deepEqual(docs[otherBank], ["conversation:b:1"]);
    assert.deepEqual(readdirSync(sessions()), ["b.json"]);
  });

  test("the cwd bank has the documented shape and status prints it", async () => {
    assert.equal(CWD_BANK, expectedBank(projDir));
    assert.ok((await cli(["status"])).stdout.split(/\r?\n/).includes(`bank: ${CWD_BANK}`));
  });

  test("no sessions folder: --yes still works", async () => {
    const r = await cli(["forget", "project", "--yes"]);
    assert.equal(r.code, 0, r.stderr);
  });
});

describe("cli: start", () => {
  test("no server command: prints no-command, exit 1", async () => {
    const r = await cli(["start"], { api: `http://127.0.0.1:${await freePort()}` });
    assert.equal(r.stdout.trim(), "memory server: no-command");
    assert.equal(r.code, 1);
  });

  test("already running: exit 0", async () => {
    const r = await cli(["start"]);
    assert.equal(r.stdout.trim(), "memory server: running");
    assert.equal(r.code, 0);
  });
});

describe("cli: stop", () => {
  const PARENT = `
    const { spawn } = require("child_process"), fs = require("fs");
    const c = spawn(process.execPath, ["-e", "setInterval(() => {}, 1 << 30)"], { stdio: "ignore", windowsHide: true });
    fs.writeFileSync(process.argv[1], String(c.pid));
    setInterval(() => {}, 1 << 30);`;
  const pidFile = () => join(tmp.home, "server.pid");
  const writePid = (v) => { mkdirSync(tmp.home, { recursive: true }); writeFileSync(pidFile(), String(v)); };

  test("kills the pid in server.pid and its child, nothing else", async () => {
    const childPidFile = join(tmp.dir, "child-pid");
    const parent = spawn(process.execPath, ["-e", PARENT, childPidFile], { detached: true, stdio: "ignore", windowsHide: true });
    procs.push(parent);
    const bystander = sleeper(); procs.push(bystander);
    assert.ok(await waitFor(() => existsSync(childPidFile) && readFileSync(childPidFile, "utf8")));
    const childPid = Number(readFileSync(childPidFile, "utf8"));
    procs.push({ pid: childPid, start: procInfoOf(childPid)?.start ?? "unknown" });
    writePid(pidRecord(parent.pid));
    mkdirSync(join(tmp.home, "start.lock"));
    const r = await cli(["stop"]);
    assert.equal(r.code, 0);
    assert.equal(r.stdout.trim(), `stopped server pid ${parent.pid}`);
    assert.ok(await waitFor(() => !alive(parent.pid), 30_000), "parent killed");
    assert.ok(await waitFor(() => !alive(childPid), 30_000), "child killed");
    assert.ok(alive(bystander.pid), "unrelated process untouched");
    assert.ok(!existsSync(pidFile()));
    assert.ok(!existsSync(join(tmp.home, "start.lock")), "lock released so it can start again");
  });

  test("no server.pid: nothing stopped, exit 0", async () => {
    const r = await cli(["stop"]);
    assert.equal(r.code, 0);
    assert.equal(r.stdout.trim(), "no server started by Pavii Memory is running");
  });

  test("dead pid: nothing stopped, stale server.pid removed", async () => {
    writePid(DEAD_PID);
    const r = await cli(["stop"]);
    assert.equal(r.stdout.trim(), "no server started by Pavii Memory is running");
    assert.ok(!existsSync(pidFile()));
  });

  test("server.pid from before the last boot: live process with that pid is not killed", async () => {
    const victim = sleeper(); procs.push(victim);
    writePid(pidRecord(victim.pid));
    const t = (Date.now() - uptime() * 1000 - 3_600_000) / 1000;
    utimesSync(pidFile(), t, t);
    const r = await cli(["stop"]);
    assert.equal(r.stdout.trim(), "no server started by Pavii Memory is running");
    await new Promise((res) => setTimeout(res, 300));
    assert.ok(alive(victim.pid));
  });

  for (const junk of ["", "abc", "0", "-1", "1.5", " "]) {
    test(`server.pid containing ${JSON.stringify(junk)}: nothing killed`, async () => {
      const bystander = sleeper(); procs.push(bystander);
      writePid(junk);
      const r = await cli(["stop"]);
      assert.equal(r.code, 0);
      assert.equal(r.stdout.trim(), "no server started by Pavii Memory is running");
      assert.ok(alive(bystander.pid));
    });
  }
});

describe("stop: the pg0 database (stopDatabase)", () => {
  let holder, pgctl, pgsrc;
  before(() => { holder = tempDir(); pgctl = fakePgctlSource(holder.dir); pgsrc = fakePostgresSource(holder.dir); });
  after(() => holder.cleanup());

  const startLog = () => { try { return readFileSync(join(tmp.home, "logs", "start.log"), "utf8"); } catch { return ""; } };
  const env = (extra = {}) => fakeServerEnv(tmp.dir, extra);
  const stop = (extra) => cli(["stop"], { env: env(extra) });
  const pidFile = () => join(tmp.home, "server.pid");
  const preBoot = (p) => { const t = (Date.now() - uptime() * 1000 - 3_600_000) / 1000; utimesSync(p, t, t); };
  /** A detached sleeper standing in for an orphaned postgres. */
  const proc = () => { const p = sleeper({ detached: true }); procs.push(p); return p; };
  /** A live "server" and its fresh server.pid. */
  function server() { const s = proc(); mkdirSync(tmp.home, { recursive: true }); writeFileSync(pidFile(), pidRecord(s.pid)); return s; }
  const dataOf = (inst) => join(tmp.home, "pg0", "instances", inst, "data");
  /** A detached postgres(.exe) whose command line holds `-D <data>` (default: our instance inst1). */
  const pg = (data = dataOf("inst1")) => { const p = postmaster(pgsrc, data); procs.push(p); return p; };

  test("pg_ctl stop is called with the instance's -D and the fast/wait options; the database stops", async () => {
    const s = server(), pm = proc();
    installPgctl(tmp.home, pgctl);
    const data = writePostmaster(tmp.home, "inst1", pm.pid);
    const r = await stop();
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout.trim(), `stopped server pid ${s.pid}`);
    assert.deepEqual(pgctlCalls(tmp.dir), [["stop", "-D", data, "-m", "fast", "-w", "-t", "20"]]);
    assert.ok(await waitFor(() => !alive(pm.pid), 30_000), "postmaster stopped");
    assert.match(startLog(), /stopped database inst1/);
    assert.doesNotMatch(startLog(), /could not stop/);
  });

  test("an instance folder with a space reaches pg_ctl as one -D argument", async () => {
    server(); const pm = proc();
    installPgctl(tmp.home, pgctl);
    const data = writePostmaster(tmp.home, "inst one", pm.pid);
    await stop();
    assert.equal(pgctlCalls(tmp.dir)[0][2], data);
    assert.ok(await waitFor(() => !alive(pm.pid), 30_000));
  });

  test("every running instance is stopped", async () => {
    server(); const a = proc(), b = proc();
    installPgctl(tmp.home, pgctl);
    const da = writePostmaster(tmp.home, "a", a.pid), db = writePostmaster(tmp.home, "b", b.pid);
    await stop();
    assert.deepEqual(pgctlCalls(tmp.dir).map((c) => c[2]).sort(), [da, db].sort());
    assert.ok(await waitFor(() => !alive(a.pid) && !alive(b.pid), 30_000));
  });

  test("an installation without pg_ctl is skipped for the next one", async () => {
    server(); const pm = proc();
    mkdirSync(join(tmp.home, "pg0", "installation", "15.0", "bin"), { recursive: true }); // no pg_ctl here
    installPgctl(tmp.home, pgctl, "16.4");
    writePostmaster(tmp.home, "inst1", pm.pid);
    await stop();
    assert.equal(pgctlCalls(tmp.dir).length, 1);
    assert.match(startLog(), /stopped database inst1/);
  });

  test("pg_ctl missing: the postmaster's process tree is killed instead", async () => {
    server(); const pm = pg();
    assert.ok(await waitFor(() => imageName(pm.pid).startsWith("postgres")), "fixture is a postgres image");
    writePostmaster(tmp.home, "inst1", pm.pid);
    const r = await stop();
    assert.equal(r.code, 0);
    assert.ok(await waitFor(() => !alive(pm.pid), 30_000), "fallback killed the postmaster");
    assert.match(startLog(), new RegExp(`pg_ctl could not stop database inst1; kill of pid ${pm.pid} done`));
  });

  test("pg_ctl missing, CRLF postmaster.pid (Windows line ends): the fallback still finds the pid", async () => {
    server(); const pm = pg();
    writePostmaster(tmp.home, "inst1", pm.pid, `${pm.pid}\r\nC:\\pg\\data\r\n`);
    await stop();
    assert.ok(await waitFor(() => !alive(pm.pid), 30_000));
  });

  test("pg_ctl fails (exit 1): the postmaster is killed instead", async () => {
    server(); const pm = pg();
    installPgctl(tmp.home, pgctl);
    writePostmaster(tmp.home, "inst1", pm.pid);
    await stop({ FAKE_PGCTL_FAIL: "1" });
    assert.equal(pgctlCalls(tmp.dir).length, 1);
    assert.ok(await waitFor(() => !alive(pm.pid), 30_000));
    assert.match(startLog(), /kill of pid \d+ done/);
  });

  test("dead postmaster pid: nothing killed, nothing logged", async () => {
    server(); const bystander = proc();
    writePostmaster(tmp.home, "inst1", DEAD_PID);
    const r = await stop();
    assert.equal(r.code, 0);
    assert.doesNotMatch(startLog(), /kill of pid/);
    assert.ok(alive(bystander.pid));
  });

  for (const junk of ["", "abc\n", "0\n", "-1\n", "1.5\n"]) {
    test(`postmaster.pid first line ${JSON.stringify(junk.split("\n")[0])}: nothing killed`, async () => {
      server(); const bystander = proc();
      writePostmaster(tmp.home, "inst1", 0, junk);
      await stop();
      assert.doesNotMatch(startLog(), /kill of pid/);
      assert.ok(alive(bystander.pid));
    });
  }

  test("postmaster.pid from before the last boot: skipped, pg_ctl not called, process alive", async () => {
    server(); const pm = proc();
    installPgctl(tmp.home, pgctl);
    const data = writePostmaster(tmp.home, "inst1", pm.pid);
    preBoot(join(data, "postmaster.pid"));
    await stop();
    assert.deepEqual(pgctlCalls(tmp.dir), []);
    await new Promise((res) => setTimeout(res, 300));
    assert.ok(alive(pm.pid));
  });

  test("no postmaster.pid (database not running): pg_ctl not called", async () => {
    server();
    installPgctl(tmp.home, pgctl);
    mkdirSync(join(tmp.home, "pg0", "instances", "inst1", "data"), { recursive: true });
    await stop();
    assert.deepEqual(pgctlCalls(tmp.dir), []);
  });

  test("no server.pid: the database is untouched", async () => {
    const pm = proc();
    installPgctl(tmp.home, pgctl);
    writePostmaster(tmp.home, "inst1", pm.pid);
    const r = await stop();
    assert.equal(r.stdout.trim(), "no server started by Pavii Memory is running");
    assert.deepEqual(pgctlCalls(tmp.dir), []);
    await new Promise((res) => setTimeout(res, 300));
    assert.ok(alive(pm.pid));
  });

  test("server.pid from before the last boot: the database is untouched", async () => {
    server(); const pm = proc();
    preBoot(pidFile());
    installPgctl(tmp.home, pgctl);
    writePostmaster(tmp.home, "inst1", pm.pid);
    await stop();
    assert.deepEqual(pgctlCalls(tmp.dir), []);
    assert.ok(alive(pm.pid));
  });

  test("pg_ctl missing, postmaster pid is not postgres (reused): not killed, logged", async () => {
    server(); const other = proc(); // a node process
    writePostmaster(tmp.home, "inst1", other.pid);
    const r = await stop();
    assert.equal(r.code, 0);
    await new Promise((res) => setTimeout(res, 300));
    assert.ok(alive(other.pid));
    assert.match(startLog(), new RegExp(`postmaster pid ${other.pid} is not our database; not killed`));
    assert.doesNotMatch(startLog(), /kill of pid/);
  });

  test("pg_ctl missing, postmaster pid is a postgres of ANOTHER data folder (the user's own): not killed", async () => {
    server();
    const theirs = pg(join(tmp.dir, "user-postgres", "data"));
    writePostmaster(tmp.home, "inst1", theirs.pid);
    await stop();
    await new Promise((res) => setTimeout(res, 300));
    assert.ok(alive(theirs.pid));
    assert.match(startLog(), new RegExp(`postmaster pid ${theirs.pid} is not our database; not killed`));
  });

  test("pg_ctl missing, a postgres whose data folder only starts with ours (data-old): not killed", async () => {
    server();
    const theirs = pg(`${dataOf("inst1")}-old`);
    writePostmaster(tmp.home, "inst1", theirs.pid);
    await stop();
    await new Promise((res) => setTimeout(res, 300));
    assert.ok(alive(theirs.pid), "a different folder that shares our path as a prefix is not our database");
  });

  test("the user's own Hindsight and Postgres survive stop; ours are stopped", async () => {
    const s = server();
    const ours = pg(dataOf("inst1"));
    writePostmaster(tmp.home, "inst1", ours.pid);
    const theirPg = pg(join(tmp.dir, "user-postgres", "data"));
    writePostmaster(tmp.home, "inst2", theirPg.pid); // a stale instance whose pid now belongs to their postgres
    const hindsight = spawn(copyNodeAs(tmp.dir, process.platform === "win32" ? "hindsight-api.exe" : "hindsight-api"), ["-e", "setInterval(() => {}, 1 << 30)"], { detached: true, stdio: "ignore", windowsHide: true });
    procs.push(hindsight);
    const r = await stop();
    assert.equal(r.stdout.trim(), `stopped server pid ${s.pid}`);
    assert.ok(await waitFor(() => !alive(s.pid) && !alive(ours.pid)), `ours stopped; ${startLog()}`);
    assert.ok(alive(theirPg.pid), "their postgres survives");
    assert.ok(alive(hindsight.pid), "their hindsight (not in server.pid) survives");
  });

  for (const [name, over] of [["the same name but a different start (pid reused)", { start: "2001-01-01T00:00:00.0000000Z" }], ["another program's name", { name: "other-program.exe" }]]) {
    test(`live server.pid with ${name}: process survives, database still stopped, logged`, async () => {
      const s = proc(), pm = proc();
      mkdirSync(tmp.home, { recursive: true });
      writeFileSync(pidFile(), pidRecord(s.pid, over));
      installPgctl(tmp.home, pgctl);
      writePostmaster(tmp.home, "inst1", pm.pid);
      const r = await stop();
      assert.equal(r.code, 0);
      assert.equal(r.stdout.trim(), "no server started by Pavii Memory is running");
      assert.equal(pgctlCalls(tmp.dir).length, 1, "database stopped");
      assert.ok(await waitFor(() => !alive(pm.pid)));
      assert.ok(alive(s.pid), "the other program is not killed");
      assert.match(startLog(), new RegExp(`server.pid ${s.pid} now belongs to another program; not stopped`));
      assert.ok(!existsSync(pidFile()));
    });
  }

  const unknownRecords = [
    ["old one-line server.pid", (p) => String(p)],
    ["old two-line server.pid", (p) => `${p}\nnode.exe`],
    ["record without a start", (p) => JSON.stringify({ pid: p, name: "node.exe" })],
    ["record without a name", (p) => JSON.stringify({ pid: p, start: "2001-01-01T00:00:00.0000000Z" })],
  ];
  for (const [name, rec] of unknownRecords) {
    test(`live server.pid, ${name}: nothing killed, file kept, database left alone`, async () => {
      const s = proc(), pm = proc();
      mkdirSync(tmp.home, { recursive: true });
      writeFileSync(pidFile(), rec(s.pid));
      installPgctl(tmp.home, pgctl);
      writePostmaster(tmp.home, "inst1", pm.pid);
      const r = await stop();
      assert.equal(r.code, 0);
      assert.equal(r.stdout.trim(), "no server started by Pavii Memory is running");
      assert.deepEqual(pgctlCalls(tmp.dir), []);
      await new Promise((res) => setTimeout(res, 300));
      assert.ok(alive(s.pid) && alive(pm.pid));
      assert.match(startLog(), new RegExp(`server\\.pid ${s.pid}: could not confirm it is the server; not stopped`));
      assert.doesNotMatch(startLog(), /belongs to another program/);
      assert.equal(readFileSync(pidFile(), "utf8"), rec(s.pid), "file kept as it was");
    });
  }

  test("garbage JSON in server.pid while a server runs: nothing killed, file kept", async () => {
    const s = proc();
    mkdirSync(tmp.home, { recursive: true });
    const rec = `{"pid": ${s.pid}, "name": `; // cut off mid-write
    writeFileSync(pidFile(), rec);
    await stop();
    await new Promise((res) => setTimeout(res, 300));
    assert.ok(alive(s.pid));
    assert.ok(existsSync(pidFile()), "server.pid kept");
  });

  test("live server.pid with no image to compare (unknown): server.pid is kept, so a later stop can still reach it", async () => {
    // AC: on "unknown" + alive touch nothing. Removing the file would orphan a server that may be ours: no later stop
    // or idle watcher could find it again.
    const s = proc();
    mkdirSync(tmp.home, { recursive: true });
    writeFileSync(pidFile(), String(s.pid));
    await stop();
    assert.ok(alive(s.pid));
    assert.ok(existsSync(pidFile()), "server.pid kept");
  });

  test("a pretty-printed JSON record with CRLF line ends and the right name and start: ours, stopped", async () => {
    const s = proc();
    mkdirSync(tmp.home, { recursive: true });
    writeFileSync(pidFile(), `${JSON.stringify(JSON.parse(pidRecord(s.pid)), null, 2).replaceAll("\n", "\r\n")}\r\n`);
    const r = await stop();
    assert.equal(r.stdout.trim(), `stopped server pid ${s.pid}`);
    assert.ok(await waitFor(() => !alive(s.pid)));
  });

  test("dead pid in the new format: nothing killed, database still stopped", async () => {
    mkdirSync(tmp.home, { recursive: true });
    writeFileSync(pidFile(), pidRecord(DEAD_PID, { name: "node.exe", start: "2001-01-01T00:00:00.0000000Z" }));
    const pm = proc(), bystander = proc();
    installPgctl(tmp.home, pgctl);
    writePostmaster(tmp.home, "inst1", pm.pid);
    const r = await stop();
    assert.equal(r.stdout.trim(), "no server started by Pavii Memory is running");
    assert.equal(pgctlCalls(tmp.dir).length, 1);
    assert.ok(alive(bystander.pid));
    assert.ok(!existsSync(pidFile()));
  });

  test("server already dead (fresh server.pid): the database is still stopped", async () => {
    mkdirSync(tmp.home, { recursive: true });
    writeFileSync(pidFile(), String(DEAD_PID));
    const pm = proc();
    installPgctl(tmp.home, pgctl);
    writePostmaster(tmp.home, "inst1", pm.pid);
    const r = await stop();
    assert.equal(r.stdout.trim(), "no server started by Pavii Memory is running");
    assert.equal(pgctlCalls(tmp.dir).length, 1);
    assert.ok(await waitFor(() => !alive(pm.pid), 30_000));
    assert.ok(!existsSync(pidFile()));
  });

  describe("idle watcher", () => {
    const startWatched = (extra) => run("start.mjs", [], { cwd: projDir, env: { PAVII_MEMORY_HOME: tmp.home, PAVII_MEMORY_API: `http://127.0.0.1:${extra.port}`, ...env({ FAKE_FAST_SLEEP: "150", ...extra.env }) } });
    afterEach(async () => { await releaseFakes(tmp.dir); });

    test("an idle stop also stops the database", async () => {
      const pm = proc();
      installPgctl(tmp.home, pgctl);
      const data = writePostmaster(tmp.home, "inst1", pm.pid);
      const r = await startWatched({ port: await freePort(), env: { PAVII_MEMORY_IDLE_STOP_MIN: "0.01" } });
      assert.equal(r.stdout.trim(), "memory server: started");
      assert.ok(await waitFor(() => pidsIn(tmp.dir, "server-pid").length === 1));
      const pid = pidsIn(tmp.dir, "server-pid")[0];
      assert.ok(await waitFor(() => !alive(pid), 30_000), `server stopped; ${startLog()}`);
      assert.ok(await waitFor(() => !alive(pm.pid), 30_000), `database stopped; ${startLog()}`);
      assert.deepEqual(pgctlCalls(tmp.dir), [["stop", "-D", data, "-m", "fast", "-w", "-t", "20"]]);
      // the watcher logs after pg_ctl returns, so the line can come a moment after both processes are gone
      assert.ok(await waitFor(() => /stopped idle server pid/.test(startLog())), `idle stop logged; ${startLog()}`);
    });

    test("idle stop: the user's own Hindsight and Postgres survive, ours are stopped", async () => {
      const ours = pg(dataOf("inst1"));
      writePostmaster(tmp.home, "inst1", ours.pid); // pg_ctl missing: the fallback decides
      const theirPg = pg(join(tmp.dir, "user-postgres", "data"));
      writePostmaster(tmp.home, "inst2", theirPg.pid);
      const hindsight = spawn(copyNodeAs(tmp.dir, process.platform === "win32" ? "hindsight-api.exe" : "hindsight-api"), ["-e", "setInterval(() => {}, 1 << 30)"], { detached: true, stdio: "ignore", windowsHide: true });
      procs.push(hindsight);
      const r = await startWatched({ port: await freePort(), env: { PAVII_MEMORY_IDLE_STOP_MIN: "0.01" } });
      assert.equal(r.stdout.trim(), "memory server: started");
      assert.ok(await waitFor(() => pidsIn(tmp.dir, "server-pid").length === 1));
      const pid = pidsIn(tmp.dir, "server-pid")[0];
      assert.ok(await waitFor(() => !alive(pid) && !alive(ours.pid)), `ours stopped; ${startLog()}`);
      assert.ok(await waitFor(() => /stopped idle server pid/.test(startLog())), startLog());
      assert.ok(alive(theirPg.pid), "their postgres survives");
      assert.ok(alive(hindsight.pid), "their hindsight survives");
    });

    test("a server that died by itself: the watcher stops its database", async () => {
      const pm = proc();
      installPgctl(tmp.home, pgctl);
      writePostmaster(tmp.home, "inst1", pm.pid);
      await startWatched({ port: await freePort(), env: { PAVII_MEMORY_IDLE_STOP_MIN: "0" } });
      assert.ok(await waitFor(() => pidsIn(tmp.dir, "watcher-pid").length === 1 && pidsIn(tmp.dir, "server-pid").length === 1));
      killQuietly(pidsIn(tmp.dir, "server-pid")[0]);
      assert.ok(await waitFor(() => !alive(pm.pid), 30_000), `database stopped; ${startLog()}`);
      assert.equal(pgctlCalls(tmp.dir).length, 1);
      assert.ok(await waitFor(() => !existsSync(pidFile()), 30_000));
    });
  });
});
