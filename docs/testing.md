# How Pavii Memory is tested

Two kinds of testing: the code tests that run on every change, and a slow daily comparison that measures memory quality and cost over weeks.

## Code tests (every change)

`npm test` runs the whole suite with Node's built-in runner. It covers saving, masking, the daily limit, crash recovery, recall, the commands, and starting and stopping the engine, including its database. The tests use stand-in servers only and spend no tokens. A change goes in only when the suite passes.

## Daily comparison

### What runs

Every day, one batch per system, on the **same data, the same questions and the same AI model**:

| System | What it is |
|---|---|
| Plain Hindsight | Hindsight 1.3.2 with its default recall settings |
| Pavii Memory | the same engine behind Pavii Memory: masking, filtering and Pavii Memory's recall settings |

Other memory systems are compared only if their licence allows publishing benchmark results. Any such results are reported in a separate table.

### Model

A free model through OpenRouter (currently `z-ai/glm-5.3:free`), for extraction and nothing else. Background consolidation is off for both systems. The free tier allows about 50 requests a day, so a batch stays under 48. That makes the comparison slow (weeks) but free.

Results on the free model are reported separately from results on other models and are never ranked against them.

### Data

Made-up data only: a fictional developer's conversations about fictional projects, where some facts change over time (a decision reversed, a file moved, a person replaced). It contains no real person's text.

| Set | Size | Questions |
|---|---|---|
| 1k | about 1,000 facts in 16 weekly documents, 3 different shuffles of the filler | 41 |
| 3k | about 3,000 facts | 41 |
| Coding sessions | long made-up sessions with tool output, planted fake secrets and changed decisions | reworded questions, kept apart from the ones used for tuning |

Public benchmark sets are added only after their licence is checked to allow commercial use.

### How a result counts

- **Found:** the right fact is in what memory returns (checked with fixed patterns, no AI judge).
- **Latest decision:** for a fact that changed, only the newest value counts as found.
- **Tokens to save** (input and output, as reported by the engine) and **tokens added to each prompt**.
- **Search time** (median and 95th percentile).
- **Secrets that reach the engine** (coding sessions only).

A difference is reported only when it holds over at least 3 runs. Results where Pavii Memory loses are reported alongside its wins.

### When it stops

- A day's batch is skipped when the test machine is short of memory, or when another heavy job is running.
- A batch stops at the request limit. Unfinished documents carry over to the next day.
- The comparison stops when every set is done, or after two failed days in a row. The second case is investigated before it restarts.

### How results reach the README

When a set is complete, its numbers go into the README's Results section with the date, model, data size and method. A set that is only partly done is either labelled as partial or left out.
