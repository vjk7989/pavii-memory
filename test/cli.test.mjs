// cli.mjs: run as `node src/cli.mjs ...` with an isolated home and a mock server.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { uptime } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { DEAD_PID, alive, bankOf, expectedBank, freePort, killQuietly, pidRecord, procInfoOf, stopChild, mockServer, run, sleeper, tempDir, utcDay, waitFor } from "./helpers.mjs";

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
