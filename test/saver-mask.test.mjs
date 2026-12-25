// mask(), newTurns(), lineCount(): pure functions, imported in this test file's own process (node --test runs
// every file in a fresh process) after PAVII_MEMORY_HOME/PAVII_MEMORY_API are pointed away from any real install.
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { assistant, tempDir, toolResult, toolUse, user, writeTranscript } from "./helpers.mjs";

const tmp = tempDir();
process.env.PAVII_MEMORY_HOME = tmp.home;
process.env.PAVII_MEMORY_API = "http://127.0.0.1:1"; // nothing here talks to a server
const { mask, newTurns, lineCount, isAutomated } = await import("../src/saver.mjs");
after(() => tmp.cleanup());

const M = "[MASKED]";
const rep = (c, k) => c.repeat(k);

describe("mask: every secret family", () => {
  const cases = [
    ["PEM RSA block", "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA1234\nabcd==\n-----END RSA PRIVATE KEY-----"],
    ["PEM untyped block", "-----BEGIN PRIVATE KEY-----\r\nMIIEvQIBADANBg\r\n-----END PRIVATE KEY-----"],
    ["PEM OPENSSH block", "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END OPENSSH PRIVATE KEY-----"],
    ["sk- plain", `sk-${rep("a", 16)}`],
    ["sk-ant-", `sk-ant-api03-${rep("Ab9_", 8)}`],
    ["sk-proj-", `sk-proj-${rep("x1", 12)}`],
    ["sk-or-", `sk-or-v1-${rep("f0", 16)}`],
    ["ghp_", `ghp_${rep("A", 20)}`],
    ["gho_", `gho_${rep("b", 36)}`],
    ["github_pat_", `github_pat_11ABCDEFG_${rep("z", 40)}`],
    ["xoxb", "xoxb-1234567890-abcdefghij"],
    ["xoxp", "xoxp-0000000000-1111111111"],
    ["AKIA", "AKIAIOSFODNN7EXAMPLE"],
    ["AIza", `AIza${rep("S", 35)}`],
    ["ya29", `ya29.${rep("a0", 15)}`],
    ["JWT", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"],
    ["phc_", `phc_${rep("Q", 20)}`],
    ["phx_", `phx_${rep("r", 30)}`],
  ];
  for (const [name, secret] of cases) {
    test(name, () => {
      assert.equal(mask(secret), M);
      assert.equal(mask(`before ${secret} after`), `before ${M} after`);
    });
  }

  test("Bearer and bearer tokens", () => {
    assert.equal(mask(`Authorization: Bearer ${rep("t", 16)}`), `Authorization: ${M}`);
    assert.equal(mask(`curl -H "authorization: bearer abc.DEF-123_456~+/=xyz"`), `curl -H "authorization: ${M}"`);
  });

  test("NAME=value keeps the name, masks the value", () => {
    assert.equal(mask("API_KEY=abcd1234"), `API_KEY=${M}`);
    assert.equal(mask("export DB_PASSWORD=hunter22"), `export DB_PASSWORD=${M}`);
    assert.equal(mask("password: hunter2"), `password: ${M}`);
    assert.equal(mask("client_secret = s3cr3t!x"), `client_secret = ${M}`);
    assert.equal(mask("private-key: abcdefgh"), `private-key: ${M}`);
    assert.equal(mask("apikey:zzzz"), `apikey:${M}`);
    assert.equal(mask("GITHUB_TOKEN=whatever-it-is"), `GITHUB_TOKEN=${M}`);
    assert.equal(mask("pwd=abcd; next"), `pwd=${M}; next`);
  });

  test("NAME=value with quoted values (double and single)", () => {
    assert.equal(mask('password: "correct horse battery"'), `password: ${M}`);
    assert.equal(mask("DB_PASSWORD='s3cr3t!'"), `DB_PASSWORD=${M}`);
  });

  test("JSON-style quoted name and value (\"password\": \"...\") is masked", () => {
    assert.equal(mask('{"api_key": "abcd-efgh"}'), `{"api_key": ${M}}`);
    assert.equal(mask('{"password":"hunter22"}'), `{"password":${M}}`);
  });

  test("a known token under a secret-looking name is masked once and the name kept", () => {
    assert.equal(mask(`GITHUB_TOKEN=ghp_${rep("A", 24)}`), `GITHUB_TOKEN=${M}`);
  });
});

describe("mask: boundaries and things left alone", () => {
  test("empty string", () => assert.equal(mask(""), ""));

  test("values shorter than 4 characters are untouched", () => {
    for (const s of ["password: x", "password: abc", "token=ab", 'secret: "abc"', "pwd='ab'"]) assert.equal(mask(s), s);
    assert.equal(mask("password: abcd"), `password: ${M}`); // exactly 4 is masked
    assert.equal(mask('secret: "abcd"'), `secret: ${M}`);
  });

  test("length limits of token families: one below is untouched, at the limit is masked", () => {
    assert.equal(mask(`sk-${rep("a", 15)}`), `sk-${rep("a", 15)}`);
    assert.equal(mask(`ghp_${rep("A", 19)}`), `ghp_${rep("A", 19)}`);
    assert.equal(mask("xoxb-123456789"), "xoxb-123456789");
    assert.equal(mask("AKIAIOSFODNN7EXAMPL"), "AKIAIOSFODNN7EXAMPL");
    assert.equal(mask(`AIza${rep("S", 29)}`), `AIza${rep("S", 29)}`);
    assert.equal(mask(`ya29.${rep("a", 19)}`), `ya29.${rep("a", 19)}`);
    assert.equal(mask(`phc_${rep("Q", 19)}`), `phc_${rep("Q", 19)}`);
    assert.equal(mask(`Bearer ${rep("t", 15)}`), `Bearer ${rep("t", 15)}`);
  });

  test("ordinary prose is untouched", () => {
    const prose = [
      "The password policy requires rotation every 90 days.",
      "We talked about tokens and the secret plan for the launch.",
      "Run the task-runner on the sketch-of-the-design branch.",
      "Moved the retry policy to crates/retry/src/policy.rs at 10:30.",
      "Look at C:\\Users\\me\\AppData\\Local\\pavii-memory\\logs\\saver.log and D:\\work\\tools\\env.sh",
      "an eyJ-shaped word eyJhbGciOi alone is not a JWT",
      "",
    ];
    for (const p of prose) assert.equal(mask(p), p);
  });

  test("masking is idempotent", () => {
    const sample = [
      "-----BEGIN EC PRIVATE KEY-----\nAAAA\n-----END EC PRIVATE KEY-----",
      `token=${rep("z", 10)} and sk-${rep("k", 20)} and Bearer ${rep("b", 20)}`,
      'password: "two words here" then AKIAIOSFODNN7EXAMPLE',
      "plain text stays",
    ].join("\n");
    const once = mask(sample);
    assert.equal(mask(once), once);
    assert.ok(!once.includes("AKIA") && !once.includes("sk-k") && !once.includes("two words"));
  });
});

describe("newTurns", () => {
  let dir;
  before(() => { dir = join(tmp.dir, "t"); });
  const file = (name, lines) => { const p = join(dir, name); writeTranscript(p, lines); return p; };

  test("only lines after `from` are used, end is the line count", () => {
    const p = file("from.jsonl", [user("first old prompt"), assistant("old answer"), user("new prompt here"), assistant("new answer")]);
    const r = newTurns(p, 2);
    assert.deepEqual(r.turns.map((t) => t.text), ["new prompt here", "new answer"]);
    assert.equal(r.prompts, 1);
    assert.equal(r.end, 4);
    const all = newTurns(p, 0);
    assert.equal(all.turns.length, 4);
    assert.equal(all.prompts, 2);
  });

  test("`from` at or past the end gives no turns", () => {
    const p = file("past.jsonl", [user("a prompt"), assistant("answer")]);
    assert.deepEqual(newTurns(p, 2), { turns: [], prompts: 0, end: 2 });
    assert.deepEqual(newTurns(p, 99), { turns: [], prompts: 0, end: 2 });
  });

  test("tool calls and tool results are dropped; text next to a tool call is kept", () => {
    const mixed = JSON.stringify({ type: "assistant", message: { role: "assistant", content: [
      { type: "text", text: "I will list the files" }, { type: "tool_use", id: "x", name: "Bash", input: {} }] } });
    const p = file("tools.jsonl", [user("please list"), toolUse(), toolResult(), mixed]);
    const r = newTurns(p, 0);
    assert.deepEqual(r.turns.map((t) => [t.role, t.text]), [["user", "please list"], ["assistant", "I will list the files"]]);
    assert.equal(r.prompts, 1, "a tool result is not a user prompt");
    assert.ok(!JSON.stringify(r.turns).includes("file-list-output"));
  });

  test("automated notices are dropped, an embedded system-reminder is stripped", () => {
    const notices = [
      "<system-reminder>be nice</system-reminder>",
      "<task-notification>done</task-notification>",
      "<cross-session-message>hi</cross-session-message>",
      "<agent-message>x</agent-message>",
      "<command-name>/clear</command-name>",
      "<local-command-stdout>ok</local-command-stdout>",
      "<bash-input>ls</bash-input>",
      "<user-prompt-submit-hook>x</user-prompt-submit-hook>",
      "[SYSTEM NOTIFICATION] something",
      "[Request interrupted by user]",
      "Caveat: The messages below were generated by the user while running local commands.",
      "   <system-reminder>leading spaces</system-reminder>",
    ];
    for (const n of notices.slice(1, -1)) assert.ok(isAutomated(n), n);
    const p = file("auto.jsonl", [...notices.map((t) => user(t)), user("<system-reminder>noise</system-reminder>real words from the user")]);
    const r = newTurns(p, 0);
    assert.deepEqual(r.turns.map((t) => t.text), ["real words from the user"]);
    assert.equal(r.prompts, 1);
  });

  test("meta, compaction summaries, sidechains and non-message entries are dropped", () => {
    const p = file("flags.jsonl", [
      user("meta entry text", { isMeta: true }),
      user("This session is being continued from a previous conversation", { isCompactSummary: true }),
      user("subagent prompt", { isSidechain: true }),
      assistant("subagent answer", { isSidechain: true }),
      JSON.stringify({ type: "summary", summary: "a summary" }),
      JSON.stringify({ type: "system", content: "system text" }),
      user("kept prompt"),
    ]);
    assert.deepEqual(newTurns(p, 0).turns.map((t) => t.text), ["kept prompt"]);
  });

  test("user pastes: 3000 chars kept whole, 3001 cut to 1200 plus a note", () => {
    const p = file("paste.jsonl", [user(rep("a", 3000)), user(rep("b", 3001))]);
    const [kept, cut] = newTurns(p, 0).turns;
    assert.equal(kept.text, rep("a", 3000));
    assert.ok(cut.text.startsWith(rep("b", 1200)));
    assert.ok(!cut.text.startsWith(rep("b", 1201)));
    assert.match(cut.text, /\[… 1801 more characters of pasted text left out\]$/);
  });

  test("assistant text: 1500 kept whole, 1501 cut to 1500", () => {
    const p = file("asst.jsonl", [assistant(rep("c", 1500)), assistant(rep("d", 1501))]);
    const [kept, cut] = newTurns(p, 0).turns;
    assert.equal(kept.text, rep("c", 1500));
    assert.equal(cut.text, `${rep("d", 1500)} […]`);
  });

  test("secrets are masked in turns", () => {
    const p = file("secret.jsonl", [user(`my key is sk-${rep("q", 24)} ok`)]);
    assert.equal(newTurns(p, 0).turns[0].text, `my key is ${M} ok`);
  });

  test("empty transcript", () => {
    const p = file("empty.jsonl", []);
    assert.deepEqual(newTurns(p, 0), { turns: [], prompts: 0, end: 0 });
    assert.equal(lineCount(p), 0);
  });

  test("malformed JSON lines are skipped but counted; blank lines are not counted", () => {
    const p = join(dir, "bad.jsonl");
    writeTranscript(p, ["{not json", "", user("good prompt"), "42", '"a string"', "[1,2]", "true", '{"type":"user"}', '{"type":"user","message":null}']);
    let r;
    assert.doesNotThrow(() => { r = newTurns(p, 0); });
    assert.deepEqual(r.turns.map((t) => t.text), ["good prompt"]);
    assert.equal(r.end, 8);
    assert.equal(lineCount(p), 8);
  });

  test("a JSON `null` line does not throw", () => {
    const p = join(dir, "null.jsonl");
    writeTranscript(p, ["null", user("prompt after a null line")]);
    let r;
    assert.doesNotThrow(() => { r = newTurns(p, 0); });
    assert.deepEqual(r.turns.map((t) => t.text), ["prompt after a null line"]);
  });

  test("Windows CRLF transcripts parse", () => {
    const p = join(dir, "crlf.jsonl");
    writeTranscript(p, [`${user("crlf prompt")}\r`, `${assistant("crlf answer")}\r`]);
    const r = newTurns(p, 0);
    assert.deepEqual(r.turns.map((t) => t.text), ["crlf prompt", "crlf answer"]);
  });

  test("missing transcript file does not throw (AC: missing file)", () => {
    assert.equal(lineCount(join(dir, "nope.jsonl")), 0);
    assert.doesNotThrow(() => newTurns(join(dir, "nope.jsonl"), 0));
  });
});
