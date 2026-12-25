// cli.mjs stop and the pg0 database: pg_ctl and the kill fallback. Setup: stopDbFixture in helpers.mjs.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test, describe } from "node:test";
import { DEAD_PID, alive, imageName, installPgctl, pgctlCalls, waitFor, writePostmaster, stopDbFixture } from "./helpers.mjs";

describe("stop: the pg0 database (stopDatabase)", () => {
  const { tmp, procs, startLog, pgctl, stop, pidFile, preBoot, proc, server, dataOf, pg, startWatched } = stopDbFixture();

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
});
