// cli.mjs stop and the pg0 database: what stop leaves alone, server.pid records and the idle watcher. Setup: stopDbFixture in helpers.mjs.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { DEAD_PID, alive, copyNodeAs, freePort, installPgctl, killQuietly, pgctlCalls, pidRecord, pidsIn, releaseFakes, waitFor, writePostmaster, stopDbFixture } from "./helpers.mjs";

describe("stop: the pg0 database (stopDatabase)", () => {
  const { tmp, procs, startLog, pgctl, stop, pidFile, preBoot, proc, server, dataOf, pg, startWatched } = stopDbFixture();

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
