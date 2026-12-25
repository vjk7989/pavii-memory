// bankFor / projectRoot (src/config.mjs). Both read the env and os.homedir() when called, so they are imported here
// (this file runs in its own process) and every test sets a fake home through USERPROFILE and HOME.
import assert from "node:assert/strict";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { after, afterEach, beforeEach, describe, test } from "node:test";
import { expectedBank, tempDir } from "./helpers.mjs";

const scratch = tempDir();
process.env.PAVII_MEMORY_HOME = scratch.home;
process.env.PAVII_MEMORY_API = "http://127.0.0.1:1"; // nothing here talks to a server
delete process.env.PAVII_MEMORY_BANK;
const { bankFor, projectRoot } = await import("../src/config.mjs");
after(() => scratch.cleanup());

const SHAPE = /^pavii-memory::[A-Za-z0-9._-]{0,40}-[0-9a-f]{8}$/;
const WIN = process.platform === "win32";
let tmp, home, saved;
const mk = (...p) => { const d = join(tmp.dir, ...p); mkdirSync(d, { recursive: true }); return d; };
const gitDir = (d) => mkdirSync(join(d, ".git"), { recursive: true });
const gitFile = (d) => writeFileSync(join(d, ".git"), "gitdir: ../main/.git/worktrees/wt\n");

beforeEach(() => {
  tmp = tempDir();
  home = mk("users", "me");
  saved = { USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME, BANK: process.env.PAVII_MEMORY_BANK };
  process.env.USERPROFILE = home;
  process.env.HOME = home;
  delete process.env.PAVII_MEMORY_BANK;
});
afterEach(async () => {
  for (const [k, v] of Object.entries({ USERPROFILE: saved.USERPROFILE, HOME: saved.HOME, PAVII_MEMORY_BANK: saved.BANK })) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  await tmp.cleanup();
});

describe("bank shape", () => {
  test("pavii-memory::<readable root name>-<8 hex of sha256(normalised root)>", () => {
    const d = mk("work", "Alpha_1.2-x");
    assert.equal(bankFor(d), expectedBank(d));
    assert.match(bankFor(d), SHAPE);
    assert.ok(bankFor(d).startsWith(`pavii-memory::${WIN ? "alpha_1.2-x" : "Alpha_1.2-x"}-`));
  });

  test("spaces and unicode in the name are replaced; the readable part stays within 40 chars", () => {
    const d = mk("work", "my proj ü 日本 😀");
    const b = bankFor(d);
    assert.match(b, SHAPE);
    assert.equal(b, expectedBank(d));
    assert.ok(b.startsWith("pavii-memory::my-proj-"));
    const long = mk("work", "a very long project name with spaces and more words than forty");
    const lb = bankFor(long);
    assert.match(lb, SHAPE);
    const readable = lb.slice("pavii-memory::".length, -9);
    assert.equal(readable.length, 40);
    assert.equal(readable, "a-very-long-project-name-with-spaces-and");
  });

  test("readable part exactly 40 chars is kept whole, 41 is cut to 40", () => {
    const forty = mk("work", "b".repeat(40)), fortyOne = mk("work", "c".repeat(41));
    assert.equal(bankFor(forty).slice("pavii-memory::".length, -9), "b".repeat(40));
    assert.equal(bankFor(fortyOne).slice("pavii-memory::".length, -9), "c".repeat(40));
    assert.notEqual(bankFor(fortyOne), bankFor(mk("work", "c".repeat(42))), "the hash still tells cut names apart");
  });

  test("PAVII_MEMORY_BANK wins, also inside a repo; an empty value does not", () => {
    const repo = mk("repo"); gitDir(repo);
    process.env.PAVII_MEMORY_BANK = "team bank";
    assert.equal(bankFor(join(repo)), "team bank");
    assert.equal(bankFor(home), "team bank");
    process.env.PAVII_MEMORY_BANK = "";
    assert.equal(bankFor(repo), expectedBank(repo));
  });
});

describe("project root", () => {
  test("same folder name in two places: different banks", () => {
    const a = mk("one", "proj"), b = mk("two", "proj");
    assert.notEqual(bankFor(a), bankFor(b));
    assert.equal(bankFor(a).slice(0, -9), bankFor(b).slice(0, -9));
  });

  test("a subfolder of a git repo has the root's bank", () => {
    const repo = mk("repo"); gitDir(repo);
    const sub = mk("repo", "src", "deep", "er");
    assert.equal(projectRoot(sub), resolve(repo));
    assert.equal(bankFor(sub), bankFor(repo));
    assert.equal(bankFor(sub), expectedBank(repo));
  });

  test("a folder with no .git anywhere above is its own project", () => {
    const d = mk("plain", "sub");
    assert.equal(projectRoot(d), resolve(d));
    assert.notEqual(bankFor(d), bankFor(mk("plain")));
  });

  test("a .git file (worktree or submodule) is its own project, not the outer repo", () => {
    const outer = mk("main"); gitDir(outer);
    const wt = mk("main", "worktrees-here", "wt"); gitFile(wt);
    const inWt = mk("main", "worktrees-here", "wt", "src");
    assert.equal(projectRoot(inWt), resolve(wt));
    assert.equal(bankFor(inWt), bankFor(wt));
    assert.notEqual(bankFor(wt), bankFor(outer));
    assert.equal(bankFor(mk("main", "worktrees-here")), bankFor(outer), "beside the worktree is still the outer repo");
  });

  test("a trailing separator, '.' and '..' give the same bank", () => {
    const d = mk("trail", "proj");
    assert.equal(bankFor(`${d}${sep}`), bankFor(d));
    assert.equal(bankFor(`${d}/`), bankFor(d));
    assert.equal(bankFor(join(d, ".")), bankFor(d));
    assert.equal(bankFor(join(d, "x", "..")), bankFor(d));
  });

  test("Windows: case and slash variants of one path give one bank", { skip: !WIN && "paths are case-sensitive outside Windows" }, () => {
    const d = mk("Case", "MyProj");
    const variants = [d, d.toUpperCase(), d.toLowerCase(), d.replaceAll("\\", "/"), `${d.replaceAll("\\", "/").toUpperCase()}/`, `${d}\\`];
    for (const v of variants) assert.equal(bankFor(v), bankFor(d), v);
    const repo = mk("Repo"); gitDir(repo);
    const sub = mk("Repo", "Src");
    assert.equal(bankFor(sub.toUpperCase()), bankFor(repo));
  });

  test("outside Windows, case variants are different projects", { skip: WIN && "Windows paths ignore case" }, () => {
    const a = mk("Proj"), b = mk("proj");
    assert.notEqual(bankFor(a), bankFor(b));
  });

  test("a moved folder gets a different bank", () => {
    const before = mk("old-place", "proj");
    const b1 = bankFor(before);
    mk("new-place");
    const after = join(tmp.dir, "new-place", "proj");
    renameSync(before, after);
    assert.notEqual(bankFor(after), b1);
    assert.equal(bankFor(after).slice(0, -9), b1.slice(0, -9));
  });
});

describe("dotfiles: a .git at the home folder", () => {
  test("a plain project below home uses its own folder", () => {
    gitDir(home);
    const d = mk("users", "me", "code", "plain");
    assert.equal(projectRoot(d), resolve(d));
    assert.equal(bankFor(d), expectedBank(d));
    assert.notEqual(bankFor(d), bankFor(home));
  });

  test("a repo below home uses the repo root", () => {
    gitDir(home);
    const repo = mk("users", "me", "code", "repo"); gitDir(repo);
    const sub = mk("users", "me", "code", "repo", "lib");
    assert.equal(projectRoot(sub), resolve(repo));
    assert.equal(bankFor(sub), bankFor(repo));
  });

  test("the home folder itself is its own project", () => {
    gitDir(home);
    assert.equal(projectRoot(home), resolve(home));
    assert.equal(bankFor(home), expectedBank(home));
  });

  test("a .git above home is ignored too", () => {
    gitDir(join(tmp.dir, "users"));
    const d = mk("users", "me", "code", "plain2");
    assert.equal(projectRoot(d), resolve(d));
  });

  test("a sibling of home whose name starts with home's name is not below home", () => {
    // home = <tmp>/users/me; <tmp>/users/me-repo is a repo of its own
    const repo = mk("users", "me-repo"); gitDir(repo);
    const sub = mk("users", "me-repo", "src");
    assert.equal(projectRoot(sub), resolve(repo));
  });

  test("Windows: a home path differing only in case is still recognised", { skip: !WIN && "Windows paths ignore case" }, () => {
    gitDir(home);
    process.env.USERPROFILE = home.toUpperCase();
    const d = mk("users", "me", "code", "plain3");
    assert.equal(projectRoot(d), resolve(d));
  });
});
