// `status --json` and serverState(): one JSON line per state, read-only, in step with ensureServer.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { DEAD_PID, ROOT, fakeServerEnv, freePort, mockServer, pidRecord, releaseFakes, run, sleeper, stopChild, tempDir, utcDay } from "./helpers.mjs";

const VERSION = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version;
const KEYS = ["name", "version", "server", "api", "bank", "memories", "stats", "tokensToday", "dailyTokens", "paused"];
let tmp, procs, servers, downApi;

beforeEach(async () => { tmp = tempDir(); procs = []; servers = []; downApi = `http://127.0.0.1:${await freePort()}`; mkdirSync(tmp.home, { recursive: true }); });
afterEach(async () => {
  await releaseFakes(tmp.dir);
  for (const p of procs) stopChild(p);
  for (const srv of servers) await srv.close();
  await tmp.cleanup();
});

const pidFile = () => join(tmp.home, "server.pid");
const cli = (args, { env = {}, api = downApi } = {}) => run("cli.mjs", args, { cwd: tmp.dir, env: { PAVII_MEMORY_HOME: tmp.home, PAVII_MEMORY_API: api, ...env } });
/** Run `status --json`; it must exit 0 and print exactly one parseable JSON line. */
async function statusJson(opts) {
  const r = await cli(["status", "--json"], opts);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stderr, "");
  const lines = r.stdout.split(/\r?\n/);
  assert.equal(lines.length, 2, `one line, then the newline: ${JSON.stringify(r.stdout)}`);
  assert.equal(lines[1], "");
  const j = JSON.parse(lines[0]);
  assert.deepEqual(Object.keys(j), KEYS);
  return j;
}
const fake = (extra) => fakeServerEnv(tmp.dir, extra); // a server command; free memory fixed at 64 GB (0 with FAKE_LOWMEM)
const live = () => { const s = sleeper({ detached: true }); procs.push(s); return s; };

/** Names, sizes and mtimes of everything under the home: a read-only command must leave it equal. */
function snapshot(dir = tmp.home) {
  const out = {};
  const walk = (d) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n), s = statSync(p);
      out[p.slice(dir.length)] = `${s.isDirectory() ? "d" : s.size}:${s.mtimeMs}`;
      if (s.isDirectory()) walk(p);
    }
  };
  walk(dir);
  return out;
}

/** The states and how to set each one up. Every setup returns the options for the cli/start run. */
const STATES = {
  "up": async () => {
    const srv = await mockServer(({ url }) => (url.endsWith("/stats") ? { status: 200, json: { total_nodes: 12, total_documents: 3, bank_id: "b" } } : undefined));
    servers.push(srv);
    return { api: srv.url, env: fake() };
  },
  "starting (live server.pid that is ours)": async () => {
    writeFileSync(pidFile(), pidRecord(live().pid));
    return { env: fake() };
  },
  "starting (live server.pid of unknown owner: old one-line file)": async () => {
    writeFileSync(pidFile(), String(live().pid));
    return { env: fake() };
  },
  "starting (start lock held)": async () => {
    mkdirSync(join(tmp.home, "start.lock"));
    return { env: fake() };
  },
  "no-command": async () => ({ env: {} }),
  "low-memory": async () => ({ env: fake({ FAKE_LOWMEM: "1" }) }),
  "stopped": async () => ({ env: fake() }),
};
const expected = (name) => name.split(" ")[0];

describe("status --json: one line for every state", () => {
  for (const [name, setup] of Object.entries(STATES)) {
    test(name, async () => {
      const opts = await setup();
      const j = await statusJson(opts);
      assert.equal(j.server, expected(name));
      assert.equal(j.name, "pavii-memory");
      assert.equal(j.version, VERSION);
      assert.equal(j.api, opts.api || downApi);
      assert.match(j.bank, /^pavii-memory::.+-[0-9a-f]{8}$/);
      assert.equal(j.tokensToday, 0);
      assert.equal(j.dailyTokens, 150000);
      assert.equal(j.paused, false);
      if (name === "up") {
        assert.equal(j.memories, 12);
        assert.deepEqual(j.stats, { total_nodes: 12, total_documents: 3 });
      } else {
        assert.equal(j.memories, null);
        assert.equal(j.stats, null);
      }
    });
  }

  test("a stale start lock (older than 3 minutes) reads as stopped", async () => {
    const lock = join(tmp.home, "start.lock");
    mkdirSync(lock);
    const t = (Date.now() - 181_000) / 1000;
    utimesSync(lock, t, t);
    assert.equal((await statusJson({ env: fake() })).server, "stopped");
  });

  test("a dead pid in server.pid reads as stopped", async () => {
    writeFileSync(pidFile(), pidRecord(DEAD_PID, { name: "node.exe", start: "2001-01-01T00:00:00.0000000Z" }));
    assert.equal((await statusJson({ env: fake() })).server, "stopped");
  });
});

describe("status --json: stats", () => {
  async function up(stats) {
    const srv = await mockServer(({ url }) => (url.endsWith("/stats") ? stats : undefined));
    servers.push(srv);
    return statusJson({ api: srv.url });
  }

  test("stats endpoint fails (500): memories and stats null, still valid JSON", async () => {
    const j = await up({ status: 500, json: {} });
    assert.equal(j.server, "up");
    assert.equal(j.memories, null);
    assert.equal(j.stats, null);
  });

  test("stats body is not JSON: memories and stats null", async () => {
    const j = await up({ status: 200, raw: "<html>" });
    assert.equal(j.memories, null);
    assert.equal(j.stats, null);
  });

  test("stats body is JSON null: memories and stats null", async () => {
    const j = await up({ status: 200, raw: "null" });
    assert.equal(j.memories, null);
    assert.equal(j.stats, null);
  });

  test("non-numeric fields are dropped; total_nodes as a string gives memories null", async () => {
    const j = await up({ status: 200, json: { total_nodes: "12", total_documents: 3, name: "x", nested: { a: 1 }, flag: true, none: null } });
    assert.deepEqual(j.stats, { total_documents: 3 });
    assert.equal(j.memories, null);
    for (const v of Object.values(j.stats)) assert.equal(typeof v, "number");
  });

  test("server up but no total_nodes: memories null, the other numbers kept", async () => {
    const j = await up({ status: 200, json: { total_documents: 4 } });
    assert.equal(j.memories, null);
    assert.deepEqual(j.stats, { total_documents: 4 });
  });

  test("total_nodes 0 is a number, not null", async () => {
    const j = await up({ status: 200, json: { total_nodes: 0 } });
    assert.equal(j.memories, 0);
  });
});

describe("status --json: paused, tokens, version", () => {
  test("paused true when the pause file exists, false after resume", async () => {
    writeFileSync(join(tmp.home, "disabled"), "");
    assert.equal((await statusJson()).paused, true);
    await cli(["resume"]);
    assert.equal((await statusJson()).paused, false);
  });

  test("tokensToday is input + output from today's ledger; dailyTokens from the env", async () => {
    mkdirSync(join(tmp.home, "logs"));
    writeFileSync(join(tmp.home, "logs", `spend-${utcDay()}.json`), JSON.stringify({ input: 1000, output: 234, saves: 3 }));
    writeFileSync(join(tmp.home, "logs", `spend-${utcDay(-1)}.json`), JSON.stringify({ input: 99999, output: 1, saves: 9 }));
    const j = await statusJson({ env: { PAVII_MEMORY_DAILY_TOKENS: "5000" } });
    assert.equal(j.tokensToday, 1234);
    assert.equal(j.dailyTokens, 5000);
  });

  test("version is package.json's", async () => {
    assert.equal((await statusJson()).version, VERSION);
    assert.match(VERSION, /^\d+\.\d+\.\d+/);
  });

  test("PAVII_MEMORY_BANK is reported as the bank", async () => {
    assert.equal((await statusJson({ env: { PAVII_MEMORY_BANK: "team bank" } })).bank, "team bank");
  });
});

describe("serverState is read-only", () => {
  for (const [name, setup] of Object.entries(STATES)) {
    test(`${name}: nothing under the home is created, changed or removed; nothing is started`, async () => {
      mkdirSync(join(tmp.home, "logs"), { recursive: true });
      writeFileSync(join(tmp.home, "logs", "start.log"), "earlier line\n");
      const opts = await setup();
      const hadPid = existsSync(pidFile());
      const before = snapshot();
      await new Promise((r) => setTimeout(r, 20)); // so any rewrite would show a new mtime
      await statusJson(opts);
      assert.deepEqual(snapshot(), before);
      assert.equal(readFileSync(join(tmp.home, "logs", "start.log"), "utf8"), "earlier line\n", "no log line");
      if (!hadPid) assert.ok(!existsSync(pidFile()), "no server.pid appears");
      assert.ok(!existsSync(join(tmp.dir, "server-env.json")), "the server command was not run");
    });
  }

  test("an empty home stays empty", async () => {
    await statusJson({ env: fake() });
    assert.deepEqual(readdirSync(tmp.home), []);
  });
});

describe("serverState and a server.pid owned by another program", () => {
  for (const [state, env] of [["no-command", () => ({})], ["stopped", () => fake()]]) {
    test(`falls through to ${state}, and the file is kept as it was`, async () => {
      const rec = pidRecord(live().pid, { name: "other-program.exe" });
      writeFileSync(pidFile(), rec);
      assert.equal((await statusJson({ env: env() })).server, state);
      assert.equal(readFileSync(pidFile(), "utf8"), rec);
    });
  }

  test("same name, different start (pid reused by another node): falls through, file kept", async () => {
    const rec = pidRecord(live().pid, { start: "2001-01-01T00:00:00.0000000Z" });
    writeFileSync(pidFile(), rec);
    assert.equal((await statusJson({ env: fake() })).server, "stopped");
    assert.equal(readFileSync(pidFile(), "utf8"), rec);
  });
});

describe("text status is unchanged", () => {
  test("server down: four lines, no JSON", async () => {
    const r = await cli(["status"]);
    assert.equal(r.code, 0);
    const lines = r.stdout.trim().split(/\r?\n/);
    assert.equal(lines.length, 4, "server down: no stats line");
    assert.match(lines[0], /^server: down \(http:\/\/127\.0\.0\.1:\d+\)$/);
    assert.match(lines[1], /^bank: pavii-memory::/);
    assert.equal(lines[2], "tokens today: 0 / 150000");
    assert.equal(lines[3], "paused: no");
    assert.ok(!r.stdout.includes("{"));
  });

  for (const args of [["status", "--nope"], ["status", "--json", "--nope"], ["status", "--json=yes"]]) {
    test(`${args.join(" ")}: usage, exit 2`, async () => {
      const r = await cli(args);
      assert.equal(r.code, 2);
      assert.match(r.stderr, /^usage: pavii-memory <command>/);
      assert.match(r.stderr, /status \[--json\]/);
      assert.equal(r.stdout, "");
    });
  }
});

describe("serverState agrees with ensureServer", () => {
  const agree = ["starting (live server.pid that is ours)", "starting (live server.pid of unknown owner: old one-line file)", "starting (start lock held)", "no-command", "low-memory"];
  for (const name of agree) {
    test(name, async () => {
      const opts = await STATES[name]();
      const state = (await statusJson(opts)).server;
      const r = await run("start.mjs", [], { cwd: tmp.dir, env: { PAVII_MEMORY_HOME: tmp.home, PAVII_MEMORY_API: opts.api || downApi, ...opts.env } });
      assert.equal(r.stdout.trim(), `memory server: ${state}`);
      assert.ok(!existsSync(join(tmp.dir, "server-env.json")), "ensureServer did not start one either");
    });
  }

  test("up <-> running", async () => {
    const opts = await STATES.up();
    assert.equal((await statusJson(opts)).server, "up");
    const r = await run("start.mjs", [], { cwd: tmp.dir, env: { PAVII_MEMORY_HOME: tmp.home, PAVII_MEMORY_API: opts.api, ...opts.env } });
    assert.equal(r.stdout.trim(), "memory server: running");
  });
});
