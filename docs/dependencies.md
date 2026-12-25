# What Pavii Memory needs, and their licences

Pavii Memory itself is plain Node.js with no npm dependencies. It does not bundle or redistribute any of the software below: you install it yourself. All of it permits open-source and commercial use.

## Required

| Component | Version tested | Licence | Notes |
|---|---|---|---|
| Node.js | 20+ (tested on 22) | MIT | runs Pavii Memory |
| Python | 3.11–3.12 | PSF | runs the Hindsight server |
| [Hindsight](https://github.com/hindsightai/hindsight) server, `hindsight-api-slim[local-onnx,embedded-db]` | 1.3.2 | MIT | the memory engine |
| pg0 (embedded PostgreSQL + pgvector, installed with Hindsight) | 0.18.1 | MIT (PostgreSQL and pgvector: PostgreSQL License) | the local database |

Hindsight's own Python dependencies were scanned on 2026-12-25. Nearly all are MIT, BSD, Apache-2.0, ISC or PSF. The exceptions are all usable in commercial and open-source projects:

- `certifi`: MPL-2.0
- `tqdm` and `orjson`: MPL-2.0 together with MIT or Apache-2.0
- `psycopg2-binary`: LGPL with exceptions, used as an unmodified library
- `email-validator`: Unlicense
- `detect-installer`: 0BSD

## Models

Pavii Memory sets these by default (you can override them with the same `HINDSIGHT_API_*` variables). They're the setup we measured, and they avoid Hindsight's own default reranker, which is over 2 GB.

| Model | Size | Licence | Used for |
|---|---|---|---|
| [Xenova/bge-base-en-v1.5](https://huggingface.co/Xenova/bge-base-en-v1.5) (ONNX copy of BAAI/bge-base-en-v1.5) | ~110 MB | MIT | search vectors |
| [Xenova/ms-marco-MiniLM-L-6-v2](https://huggingface.co/Xenova/ms-marco-MiniLM-L-6-v2) (ONNX copy of cross-encoder/ms-marco-MiniLM-L6-v2) | ~90 MB | Apache-2.0 (the original's licence; the ONNX copy carries no licence tag of its own) | reranking search results |
| AI model for extraction | — | your provider's terms | your own API key or a local model |
