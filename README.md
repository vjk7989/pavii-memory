# Medulla

**Memory for AI coding agents.** Medulla keeps what your agent learns: decisions, conventions, file locations, and past fixes. A new session starts with that knowledge instead of from zero. Medulla runs on your own computer, saves only what was said, masks secrets before anything is stored, and lets you read, correct, or delete every memory.

> **Status: early development. Nothing is released yet.** This page describes what Medulla is being built to do and what we have measured so far. Anything not yet built or measured is marked as such.

---

## How it works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/how-it-works-dark.svg">
  <img alt="How Medulla works: session turns are saved, filtered and masked on your PC, your chosen AI model extracts facts, Medulla stores them on your PC, recalls them into the next prompt, and you can forget any of them." src="docs/how-it-works.svg">
</picture>

1. **Save.** After every few prompts, Medulla reads the newest turns of the session, and only those. Older history is never re-sent. Turns that haven't been saved survive a crash and are saved by the next session.
2. **Mask.** Before anything leaves the agent, Medulla drops tool output, automated notices, and long pasted logs, and replaces anything shaped like a secret with `[MASKED]`. That covers private keys, API keys and tokens, and `password=` style values.
3. **Extract.** The AI model *you* choose turns the masked text into short facts, such as "the retry policy moved to `crates/retry/src/policy.rs`". That can be your own API key or a model running on your machine. This is the only step where text leaves Medulla, and it goes only to that model.
4. **Store.** Facts and their search vectors are kept in a local database on your PC, one memory bank per project.
5. **Recall.** On each new prompt, Medulla searches the bank and adds the few most relevant facts to the prompt. They're marked as a record of the past, never as instructions.
6. **Forget.** A memory page lets you read, search, correct, and delete facts, forget a whole session, or wipe a project.

## What Medulla adds to plain Hindsight

Medulla builds on [Hindsight](https://github.com/hindsightai/hindsight) (MIT). Each change below is switched on only if it beats plain Hindsight in the same test (see [Benchmarks](#benchmarks)).

| Change | Why | State |
|---|---|---|
| Save only new turns, in batches, crash-safe | The cost per save stays flat however long the session runs | Prototype working |
| Filter and mask before saving | Secrets and tool output never reach the model or the store | Prototype working |
| Daily token limit | A busy day can't run up a bill; unsaved turns wait for tomorrow | Prototype working |
| Time-aware recall | "What did we decide last week?" boosts facts from that week | Planned |
| Extraction check | A fact is dropped if its paths, numbers, or names don't appear in the source text | Planned |
| Date and source in front of each fact before indexing | Fewer search misses | Planned |
| Best facts first and last, fewer of them | Fewer tokens added to every prompt | Planned |
| Update on write | A reversed decision replaces the old one instead of both being recalled | Planned |
| Server stops when idle | No memory used when you aren't working | Planned |

## Setup

Not available yet. Medulla will first ship inside [HyperOx](https://hyper0x.org) as a switch under **Settings → 0x Modes → Medulla**. It's off by default and applies only to agents run inside HyperOx. A standalone install will follow once the measurements below are done.

What you'll need:

- an AI model for extraction: your own API key, or a local model;
- about 400 MB of memory while Medulla runs (our target; not yet met, see Limits) and none while it's idle;
- a few hundred MB of disk for the store.

## Privacy

- **Local by default.** The store, the logs, and the settings stay on your computer. Nothing is sent to us.
- **One outside call.** Masked text goes only to the AI model you configured, for extraction. With a local model, nothing leaves your computer.
- **Masking has limits.** The pattern list catches common key, token, and password formats, but a secret with no recognisable shape gets through. Don't paste secrets into agent sessions.
- **You stay in control.** Every memory can be viewed, corrected, or deleted, and turning Medulla off stops saving at once.
- **Team memory** (planned) never shares anything personal automatically. A person shares a memory or approves a suggestion first.

## Limits

- **Memory use is too high today.** Plain Hindsight with its local search models used **1.09 GB** of RAM on our test PC. The target is 400 MB while running and 0 when idle.
- **Saves still cost tokens.** On Claude Haiku 5.5 a save used about 15k–100k tokens, depending on how much was said (live trial, 2026-12-25).
- **Masking is pattern-based** and can't catch every secret.
- **Recall is heuristic.** A recalled fact can be stale or irrelevant. Facts carry dates so the agent can weigh them.
- **Using a Claude subscription to run extraction in the background is not clearly allowed** by Anthropic's terms. Medulla is designed for your own API key or a local model.

## Benchmarks

Only results we measured ourselves are listed, with date, model, data size, and method. **Medulla has no benchmark results yet.** The rows below are plain Hindsight, the baseline Medulla must beat.

### Small retrieval test: plain Hindsight 1.3.2

Made-up data: one person's conversations about a fictional project, with facts that later change. Each question is scored by whether the gold fact appears in what memory returns ("gold hit").

| Date | Extraction model | Data | Questions | Gold hits | Recall p50 | Tokens to ingest |
|---|---|---|---|---|---|---|
| 2026-12-25 | Claude Haiku 5.5 | 7 documents (10 memories) | 9 × 3 runs | **27 / 27** | 154–265 ms | 40.0k in / 1.6k out |
| 2026-12-18 | DeepSeek v4.1 Flash | 7 documents (10 memories) | 9 × 3 runs | **27 / 27** | ~320 ms | not recorded |

**This test is small.** Every system can return everything at this size, so it checks the pipeline, not quality. The larger tests are below.

### Where plain Hindsight loses

- **Memory use:** 1.09 GB of RAM on a Windows PC (server 837 MB + database 249 MB), far above our target.
- **Cost of background consolidation:** with consolidation on, ingesting 1,000 memories took well over 2M tokens before we stopped it. Medulla runs with consolidation off.
- **Speed:** in the same small test, another memory system searched faster (about 100 ms). We have withheld that comparison until we've confirmed its licence allows publishing benchmarks.

### Still to measure

| Test | Data | Status |
|---|---|---|
| 1,000 memories, 3 random seeds | made-up, 16 documents, 41 questions | not run yet |
| 3,000 memories | made-up, 16 documents, 41 questions | not run yet |
| Medulla vs plain Hindsight, each change on its own | the same sets | waits for the changes |
| Memory use of lighter configurations (smaller search model, no reranker) | — | queued |

## Open decisions

- **Licence for Medulla itself:** not chosen yet.
- **Publishing comparisons with closed-source memory systems:** pending a licence check.

## Credits

Medulla builds on Hindsight by Vectorize AI, Inc. (MIT). Any Hindsight code included here keeps its original copyright and licence text; see [NOTICE](NOTICE).
