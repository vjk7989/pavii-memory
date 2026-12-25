// flush: run as `node src/saver.mjs flush <id> [--force]` in a child with an isolated home and a mock server.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { assistant, freePort, mockServer, run, tempDir, toolResult, toolUse, user, utcDay, writeTranscript } from "./helpers.mjs";

const BANK = "pavii-memory::proj";
let tmp, srv, transcript;

const sessions = () => join(tmp.home, "sessions");
const statePath = (id) => join(sessions(), `${id}.json`);
const readState = (id) => JSON.parse(readFileSync(statePath(id), "utf8"));
const writeState = (id, s) => { mkdirSync(sessions(), { recursive: true }); writeFileSync(statePath(id), JSON.stringify(s)); };
const ledger = (d = utcDay()) => join(tmp.home, "logs", `spend-${d}.json`);
const logText = () => { try { return readFileSync(join(tmp.home, "logs", "saver.log"), "utf8"); } catch { return ""; } };
const posts = () => srv.requests.filter((r) => r.method === "POST");

function flush(id, { force = false, env = {}, api } = {}) {
  return run("saver.mjs", ["flush", id, ...(force ? ["--force"] : [])], {
    env: { PAVII_MEMORY_HOME: tmp.home, PAVII_MEMORY_API: api || srv.url, PAVII_MEMORY_BATCH: "2", PAVII_MEMORY_IDLE_MIN: "30", ...env },
  });
}
function track(id, lines, extra = {}) {
  writeTranscript(transcript, lines);
  writeState(id, { transcript, bank: BANK, saved: 0, startedAt: Date.now(), pieces: 0, ...extra });
}
const append = (lines) => writeFileSync(transcript, `${readFileSync(transcript, "utf8")}${lines.join("\n")}\n`);

beforeEach(async () => {
  tmp = tempDir();
  transcript = join(tmp.dir, "proj", "transcript.jsonl");
  srv = await mockServer(({ method, url }) =>
    (method === "POST" && url.endsWith("/memories") ? { status: 200, json: { success: true, usage: { input_tokens: 100, output_tokens: 20 } } } : undefined));
});
afterEach(async () => { await srv.close(); await tmp.cleanup(); });

describe("flush: what is sent", () => {
  test("sends only new turns as conversation:<id>:<n>, n increasing", async () => {
    track("s1", [user("first prompt alpha"), assistant("answer alpha"), user("second prompt beta"), assistant("answer beta")]);
    const a = await flush("s1");
    assert.equal(a.stdout.trim(), "saved");
    assert.equal(posts().length, 1);
    const first = posts()[0];
    assert.equal(first.url, `/v1/default/banks/${encodeURIComponent(BANK)}/memories`);
    const item = first.body.items[0];
    assert.equal(item.document_id, "conversation:s1:1");
    assert.equal(first.body.items.length, 1);
    assert.equal(first.body.async, false);
    assert.match(item.content, /^User \[2026-12-20T[\d:.]+Z\]: first prompt alpha/);
    assert.match(item.content, /Assistant \[.*\]: answer beta$/);
    assert.equal(item.timestamp.slice(0, 4), "2026");
    assert.deepEqual({ saved: readState("s1").saved, pieces: readState("s1").pieces }, { saved: 4, pieces: 1 });
    assert.ok(readState("s1").lastSaveAt > 0);
    assert.deepEqual(JSON.parse(readFileSync(ledger(), "utf8")), { input: 100, output: 20, saves: 1 });

    append([user("third prompt gamma"), assistant("answer gamma"), user("fourth prompt delta")]);
    const b = await flush("s1");
    assert.equal(b.stdout.trim(), "saved");
    const second = posts()[1].body.items[0];
    assert.equal(second.document_id, "conversation:s1:2");
    assert.ok(!second.content.includes("alpha") && !second.content.includes("beta"), "old turns are not re-sent");
    assert.ok(second.content.includes("gamma") && second.content.includes("delta"));
    assert.deepEqual({ saved: readState("s1").saved, pieces: readState("s1").pieces }, { saved: 7, pieces: 2 });
    assert.deepEqual(JSON.parse(readFileSync(ledger(), "utf8")), { input: 200, output: 40, saves: 2 });
  });

  test("secrets are masked in what is sent", async () => {
    track("sec", [user("deploy with password: hunter22 please"), user(`and AKIAIOSFODNN7EXAMPLE too`)]);
    await flush("sec");
    const c = posts()[0].body.items[0].content;
    assert.ok(!c.includes("hunter22") && !c.includes("AKIAIOSFODNN7EXAMPLE"));
    assert.match(c, /password: \[MASKED\]/);
  });

  test("the bank stored with the session is used, URL-encoded", async () => {
    track("bk", [user("one prompt here")], { bank: "pavii-memory::my proj/../x" });
    await flush("bk", { force: true });
    assert.equal(posts()[0].url, `/v1/default/banks/${encodeURIComponent("pavii-memory::my proj/../x")}/memories`);
  });

  test("only tool lines new: 'nothing', saved moves to the end, no request", async () => {
    track("tl", [toolUse(), toolResult(), user("<system-reminder>x</system-reminder>")]);
    assert.equal((await flush("tl", { force: true })).stdout.trim(), "nothing");
    assert.equal(posts().length, 0);
    assert.equal(readState("tl").saved, 3);
  });
});

describe("flush: batching", () => {
  test("below the batch size: 'waiting', no request, state unchanged", async () => {
    track("w", [user("only one prompt"), assistant("reply")]);
    const before = readFileSync(statePath("w"), "utf8");
    assert.equal((await flush("w")).stdout.trim(), "waiting");
    assert.equal(posts().length, 0);
    assert.equal(readFileSync(statePath("w"), "utf8"), before);
  });

  test("batch boundary: batch-1 prompts wait, exactly batch prompts save", async () => {
    track("b", [user("prompt number one"), user("prompt number two")]);
    assert.equal((await flush("b", { env: { PAVII_MEMORY_BATCH: "3" } })).stdout.trim(), "waiting");
    assert.equal((await flush("b", { env: { PAVII_MEMORY_BATCH: "2" } })).stdout.trim(), "saved");
  });

  test("assistant turns do not count toward the batch", async () => {
    track("as", [user("a single prompt"), assistant("a1"), assistant("a2"), assistant("a3")]);
    assert.equal((await flush("as")).stdout.trim(), "waiting");
  });

  test("idle: last activity older than PAVII_MEMORY_IDLE_MIN saves a small batch", async () => {
    track("i", [user("one prompt only")], { startedAt: Date.now() - 31 * 60_000 });
    assert.equal((await flush("i")).stdout.trim(), "saved");
  });

  test("idle is measured from lastSaveAt when there is one", async () => {
    track("i2", [user("one prompt only")], { startedAt: Date.now() - 120 * 60_000, lastSaveAt: Date.now() - 60_000 });
    assert.equal((await flush("i2")).stdout.trim(), "waiting");
  });

  test("--force saves below the batch size", async () => {
    track("f", [user("one prompt only")]);
    assert.equal((await flush("f", { force: true })).stdout.trim(), "saved");
    assert.equal(posts()[0].body.items[0].document_id, "conversation:f:1");
  });
});

describe("flush: daily cap", () => {
  test("at the cap nothing is sent, a line is logged, the turns are sent the next day", async () => {
    track("cap", [user("prompt before the cap one"), user("prompt before the cap two")]);
    mkdirSync(join(tmp.home, "logs"), { recursive: true });
    writeFileSync(ledger(), JSON.stringify({ input: 900, output: 100, saves: 5 }));
    const r = await flush("cap", { env: { PAVII_MEMORY_DAILY_TOKENS: "1000" } });
    assert.equal(r.stdout.trim(), "limit");
    assert.equal(posts().length, 0);
    assert.match(logText(), /daily limit reached \(1000 tokens\); session cap keeps 2 unsaved turns/);
    assert.equal(readState("cap").saved, 0, "unsaved part is kept");

    // next day: today's ledger does not exist yet (yesterday's file stays as it was)
    renameSync(ledger(), ledger(utcDay(-1)));
    const n = await flush("cap", { env: { PAVII_MEMORY_DAILY_TOKENS: "1000" } });
    assert.equal(n.stdout.trim(), "saved");
    const c = posts()[0].body.items[0];
    assert.equal(c.document_id, "conversation:cap:1");
    assert.ok(c.content.includes("prompt before the cap one") && c.content.includes("prompt before the cap two"));
  });

  test("one token below the cap still sends", async () => {
    track("cap2", [user("prompt number one"), user("prompt number two")]);
    mkdirSync(join(tmp.home, "logs"), { recursive: true });
    writeFileSync(ledger(), JSON.stringify({ input: 900, output: 99, saves: 5 }));
    assert.equal((await flush("cap2", { env: { PAVII_MEMORY_DAILY_TOKENS: "1000" } })).stdout.trim(), "saved");
  });

  test("--force does not bypass the cap", async () => {
    track("cap3", [user("prompt number one")]);
    assert.equal((await flush("cap3", { force: true, env: { PAVII_MEMORY_DAILY_TOKENS: "0" } })).stdout.trim(), "limit");
    assert.equal(posts().length, 0);
  });
});

describe("flush: failures lose nothing", () => {
  test("HTTP 500 leaves saved/pieces unchanged and the next success sends the same turns as piece 1", async () => {
    track("e", [user("prompt number one"), user("prompt number two")]);
    srv.setHandler(({ method }) => (method === "POST" ? { status: 500, json: { error: "boom" } } : undefined));
    assert.equal((await flush("e")).stdout.trim(), "error");
    assert.deepEqual({ saved: readState("e").saved, pieces: readState("e").pieces }, { saved: 0, pieces: 0 });
    assert.match(logText(), /save failed for e: HTTP 500/);
    assert.ok(!existsSync(ledger()), "no spend recorded for a failed save");

    srv.setHandler(({ method }) => (method === "POST" ? { status: 200, json: { usage: {} } } : undefined));
    assert.equal((await flush("e")).stdout.trim(), "saved");
    const item = posts().at(-1).body.items[0];
    assert.equal(item.document_id, "conversation:e:1");
    assert.ok(item.content.includes("prompt number one"));
    assert.deepEqual(JSON.parse(readFileSync(ledger(), "utf8")), { input: 0, output: 0, saves: 1 });
  });

  test("server down leaves saved unchanged", async () => {
    track("d", [user("prompt number one"), user("prompt number two")]);
    const r = await flush("d", { api: `http://127.0.0.1:${await freePort()}` });
    assert.equal(r.stdout.trim(), "error");
    assert.equal(r.code, 0);
    assert.equal(readState("d").saved, 0);
    assert.match(logText(), /save error for d:/);
  });

  test("a 200 with a non-JSON body is an error and keeps saved unchanged", async () => {
    track("nj", [user("prompt number one"), user("prompt number two")]);
    srv.setHandler(({ method }) => (method === "POST" ? { status: 200, raw: "<html>" } : undefined));
    assert.equal((await flush("nj")).stdout.trim(), "error");
    assert.equal(readState("nj").saved, 0);
  });

  test("state writes leave no .tmp and no lock behind; state stays valid JSON after a failure", async () => {
    track("a", [user("prompt number one"), user("prompt number two")]);
    // make the ledger write fail after the server accepted the save
    mkdirSync(ledger(), { recursive: true });
    const before = readFileSync(statePath("a"), "utf8");
    assert.equal((await flush("a")).stdout.trim(), "error");
    assert.equal(readFileSync(statePath("a"), "utf8"), before);
    assert.doesNotThrow(() => readState("a"));
    let left = readdirSync(sessions());
    assert.deepEqual(left, ["a.json"], `left over: ${left}`);

    renameSync(ledger(), `${ledger()}.dir`);
    assert.equal((await flush("a")).stdout.trim(), "saved");
    left = readdirSync(sessions());
    assert.deepEqual(left, ["a.json"], `left over: ${left}`);
    assert.equal(readState("a").saved, 2);
  });
});

describe("flush: state and lock edges", () => {
  test("unknown session: no-state", async () => {
    assert.equal((await flush("nobody")).stdout.trim(), "no-state");
    assert.equal(posts().length, 0);
  });

  test("transcript file gone: no-state", async () => {
    writeState("gone", { transcript: join(tmp.dir, "missing.jsonl"), bank: BANK, saved: 0, startedAt: Date.now(), pieces: 0 });
    assert.equal((await flush("gone", { force: true })).stdout.trim(), "no-state");
  });

  test("Windows-style transcript path with backslashes", { skip: process.platform !== "win32" && "Windows path" }, async () => {
    writeTranscript(transcript, [user("windows path prompt")]);
    writeState("win", { transcript: transcript.replace(/\//g, "\\"), bank: BANK, saved: 0, startedAt: Date.now(), pieces: 0 });
    assert.equal((await flush("win", { force: true })).stdout.trim(), "saved");
  });

  test("a held lock: busy; the lock is not removed", async () => {
    track("lk", [user("prompt number one"), user("prompt number two")]);
    mkdirSync(join(sessions(), "lk.lock"));
    assert.equal((await flush("lk")).stdout.trim(), "busy");
    assert.ok(existsSync(join(sessions(), "lk.lock")));
    assert.equal(posts().length, 0);
  });

  test("a lock older than 10 minutes is taken over", async () => {
    track("old", [user("prompt number one"), user("prompt number two")]);
    const p = join(sessions(), "old.lock");
    mkdirSync(p);
    const t = (Date.now() - 11 * 60_000) / 1000;
    utimesSync(p, t, t);
    assert.equal((await flush("old")).stdout.trim(), "saved");
    assert.ok(!existsSync(p));
  });

  test("corrupt state file: no-state, nothing sent", async () => {
    mkdirSync(sessions(), { recursive: true });
    writeFileSync(statePath("bad"), "{not json");
    assert.equal((await flush("bad", { force: true })).stdout.trim(), "no-state");
  });
});
