# Pavii Memory

**Memory for AI coding agents.** Pavii Memory keeps what your agent learns, such as decisions, conventions, file locations and past fixes, and gives the most relevant notes back to it in later sessions. It runs on your own computer, saves only what was said, and masks secrets before anything is sent or stored. You can pause it, or forget a session or a whole project, with one command.

**What Pavii Memory is in 0.1.0:** a thin layer of Node.js hooks and commands in front of an unmodified [Hindsight](https://github.com/hindsightai/hindsight) server, which does the storing and searching. Pavii Memory decides what to save, cleans it, keeps costs down, and adds the recalled notes to your prompts.

> **Status: 0.1.0, early.** It works with Claude Code's hooks. It has been tested on Windows; macOS and Linux should work but are untested. Expect rough edges.

---

## How it works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/how-it-works-dark.svg">
  <img alt="How Pavii Memory works: new session turns are saved, filtered and masked on your PC; your chosen AI model extracts facts; the Hindsight engine stores and searches them on your PC; the best few are added to the next prompt; and your commands can forget a session or a project." src="docs/how-it-works.svg">
</picture>

1. **Save.** After every 10 prompts (or when you've been idle, or the session ends), Pavii Memory reads the newest turns of the session, and only those. Older history is never re-sent. If a session crashes, its unsaved turns are saved when the next session starts.
2. **Mask.** Before anything is sent, Pavii Memory drops tool calls and their output, automated notices and other sessions' reports, shortens long pastes, and replaces anything shaped like a secret with `[MASKED]`. That covers private keys, common API key and token formats, and values after `password=`, `token:`, `api_key=` and similar.
3. **Extract.** The AI model *you* configure for Hindsight turns the cleaned text into short facts. That can be your own API key or a local model. A daily token limit (150,000 by default) caps what saving can spend; turns over the limit wait for the next day. This is the only step where text leaves your computer, and it goes only to that model.
4. **Store.** Hindsight keeps the facts and their search vectors in a local database, one memory bank per project folder.
5. **Recall.** On each prompt, Pavii Memory asks Hindsight for the 5 best-matching facts (about 600 tokens at most) and adds them to the prompt, dated and marked as a record of the past, not as instructions.
6. **Forget.** `pavii-memory forget session <id>` deletes everything saved from one session; `pavii-memory forget project --yes` deletes the whole project's memory.

## Setup

You need Node.js 20 or newer, Python 3.11 or 3.12, and an AI model for extraction (your own API key or a local model such as one served by Ollama).

**1. Install the Hindsight engine** in its own virtual environment:

```sh
python -m venv ~/.pavii-memory-engine
~/.pavii-memory-engine/bin/pip install "hindsight-api-slim[local-onnx,embedded-db]==1.3.2"
```

On Windows the executable is `%USERPROFILE%\.pavii-memory-engine\Scripts\hindsight-api.exe`. On first start Hindsight downloads two small search models (about 200 MB, see [docs/dependencies.md](docs/dependencies.md)).

**2. Get Pavii Memory:**

```sh
git clone https://github.com/vjk7989/pavii-memory ~/pavii-memory
```

**3. Set these environment variables** in your shell profile:

```sh
export PAVII_MEMORY_SERVER_CMD="$HOME/.pavii-memory-engine/bin/hindsight-api"   # path to the engine
export HINDSIGHT_API_LLM_PROVIDER=openai        # your extraction model: openai, anthropic, gemini, groq, ollama, lmstudio, ...
export HINDSIGHT_API_LLM_MODEL=your-model-name
export HINDSIGHT_API_LLM_API_KEY=...            # your own key; not needed for a local model
```

Pavii Memory reads the key from your environment and never stores or logs it.

**4. Add the hooks** to Claude Code's settings (`~/.claude/settings.json` for all projects, or `.claude/settings.json` in one project):

```json
{
  "hooks": {
    "SessionStart":     [{ "hooks": [{ "type": "command", "command": "node ~/pavii-memory/src/hook.mjs sessionstart", "timeout": 30 }] }],
    "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "node ~/pavii-memory/src/hook.mjs prompt", "timeout": 30 }] }],
    "Stop":             [{ "hooks": [{ "type": "command", "command": "node ~/pavii-memory/src/hook.mjs stop", "timeout": 30 }] }],
    "SessionEnd":       [{ "hooks": [{ "type": "command", "command": "node ~/pavii-memory/src/hook.mjs sessionend", "timeout": 30 }] }]
  }
}
```

The engine starts on its own when a session starts and stops after 60 minutes without activity. It doesn't start with less than 1.5 GB of free memory.

### Commands

```
node ~/pavii-memory/src/cli.mjs status                 server, bank, memory count, tokens used today
node ~/pavii-memory/src/cli.mjs pause | resume         stop or restart saving and recall
node ~/pavii-memory/src/cli.mjs forget session <id>    delete one session's memories
node ~/pavii-memory/src/cli.mjs forget project --yes   delete this project's memory bank
node ~/pavii-memory/src/cli.mjs start | stop           start or stop the engine by hand
```

### Settings

| Variable | Default | Meaning |
|---|---|---|
| `PAVII_MEMORY_HOME` | your OS's app-data folder + `/pavii-memory` | data, logs, models, session state |
| `PAVII_MEMORY_API` | `http://127.0.0.1:9077` | the engine's address |
| `PAVII_MEMORY_BANK` | `pavii-memory::<project folder name>` | memory bank name |
| `PAVII_MEMORY_BATCH` | `10` | prompts per save |
| `PAVII_MEMORY_IDLE_MIN` | `30` | save a smaller batch after this many idle minutes |
| `PAVII_MEMORY_DAILY_TOKENS` | `150000` | daily token limit for saving |
| `PAVII_MEMORY_RECALL_K` | `5` | facts added per prompt |
| `PAVII_MEMORY_RECALL_TOKENS` | `600` | recall size limit |
| `PAVII_MEMORY_IDLE_STOP_MIN` | `60` | stop the engine after this many idle minutes (`0` = never) |

### Uninstall

1. Remove the four hook entries from Claude Code's settings.
2. Run `node ~/pavii-memory/src/cli.mjs stop`.
3. Delete the Pavii Memory folder (`~/pavii-memory`), the engine (`~/.pavii-memory-engine`), and the data folder: `%LOCALAPPDATA%\pavii-memory` on Windows, `~/Library/Application Support/pavii-memory` on macOS, `~/.local/share/pavii-memory` on Linux. That removes every stored memory, log and downloaded model.

## Privacy

- **Local.** The memory database, logs, models and settings stay on your computer. Nothing is sent to us.
- **One outside call.** Cleaned, masked text goes only to the extraction model you configured. With a local model, nothing leaves your computer.
- **No request log.** Hindsight normally keeps a copy of every text it sends to the model for a day. Pavii Memory turns that off, so forgetting a session leaves no copy in the engine.
- **Masking has limits.** It catches known key, token and password formats but not a secret with no recognisable shape. In our test, 3 such values got through (see below). Don't paste secrets into agent sessions.
- **Logs** record only counts, sizes and errors, never the saved text.

## Results

All results are from 2026-12-25, measured by us on one Windows PC. The engine was Hindsight 1.3.2 with local search models (bge-base and a MiniLM reranker). Extraction used Claude Haiku 5.5. The data is made up: a fictional developer's conversations about a fictional project, in which some facts change over time. **These are small tests.** They show the direction, not settled quality.

### Recall: Pavii Memory's settings vs plain Hindsight's, same stored memories

The same memory bank (455 facts from 9 of the 16 weekly documents of our 1,000-memory set; we stopped early to stay within our token budget), searched with each system's recall settings. Plain Hindsight used its default recall (budget "mid", up to 4,096 tokens); Pavii Memory used 5 facts and 600 tokens at most. A question counts as a hit if the right fact appears in what memory returns. Some answers were in the 7 documents we didn't store, so neither side can reach 36.

| Settings | Hits (36 questions) | Tokens added to the prompt (median) | Search time (median) |
|---|---|---|---|
| Plain Hindsight | **24** | 4,004 | 2.95 s |
| Pavii Memory | 23 | **195** | **1.68 s** |

Pavii Memory's settings missed one more question (a multi-step one). In return they added about 20 times fewer tokens to each prompt and searched faster. Both found only 2 of the 6 "latest decision after a change" questions, partly because some of those changes were in the documents we didn't store.

### Secrets and noise: one made-up 40-prompt coding session

The session had tool output after every prompt and 18 fake secrets: 15 in common formats (private key, sk-/GitHub/Slack/AWS/Google/PostHog keys, JWT, bearer token, `password=` and similar) and 3 with no recognisable shape. This test used a stand-in server and no model.

| | Secrets that reached the server | Text sent |
|---|---|---|
| Sending the session as-is | 18 of 18 | 47,705 characters |
| Pavii Memory | **3 of 18** (only the 3 with no known shape) | **9,007 characters** (−81%, no tool output) |

We didn't measure the token cost of this session through a real model. The text sent is a stand-in for it.

### Earlier pipeline check: plain Hindsight

| Date | Extraction model | Data | Hits | Notes |
|---|---|---|---|---|
| 2026-12-25 | Claude Haiku 5.5 | 7 documents (10 facts), 9 questions × 3 runs | 27 / 27 | 40.0k input / 1.6k output tokens to store |
| 2026-12-18 | DeepSeek v4.1 Flash | same | 27 / 27 | |

This set is too small to show quality. It only checks that the pipeline works.

### Where it falls short

- **Memory use:** plain Hindsight with these local models used 1.09 GB of RAM (server 837 MB + database 249 MB). Pavii Memory stops the engine when idle, but while it runs the cost is the same.
- **Storing is expensive in output tokens:** storing 9 dense documents (about 35,000 characters) took about 123k input and 106k output tokens on Haiku 5.5. That's why the daily limit exists.
- **One fewer hit** than plain Hindsight's larger recall in the test above.
- **Not yet measured:** the full 1,000- and 3,000-memory sets, macOS and Linux, and a local extraction model. A daily comparison on a free model is running (see [docs/testing.md](docs/testing.md)); its results will be added here.

## Development

`npm test` runs the test suite with Node's built-in test runner; there are no dependencies to install. The tests use stand-in servers only and never contact a real memory server. Set `PAVII_MEMORY_TEST_SCRATCH` to choose where their temporary files go (default: your system's temp folder).

## Credits and licence

Pavii Memory is licensed under the [Apache License 2.0](LICENSE). It uses Hindsight (MIT, © 2025 Vectorize AI, Inc.) as its engine; see [NOTICE](NOTICE) and [docs/dependencies.md](docs/dependencies.md).
