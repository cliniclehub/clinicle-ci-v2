# The vector database: Milvus

The Knowledge Base ranks passages by meaning with an embedding model (Ollama, `qwen3-embedding:0.6b` by default). The
vectors are kept in **Milvus**, not in the server's memory, so they survive a restart and are computed once per passage.

Nobody has to set Milvus up or touch it:

- **Collections are created automatically.** The first time vectors for an embedding model are stored, the server creates
  the collection `knowledge_<model>` (for example `knowledge_qwen3_embedding_0_6b`) with the vectors' size, an
  AUTOINDEX on the inner product (the vectors are unit length, so that is cosine similarity) and strong consistency.
  A different embedding model gets a collection of its own, so vectors of different sizes never mix.
- **A passage is one row**: its id is the SHA-256 of its text, so the same passage in two libraries is embedded once.
  Fields: `id`, `vector`, `text`.
- **Milvus does the ranking.** A question's vector is searched against the passages being considered; the server applies
  the same similarity floors as before.
- **If Milvus does not answer**, the Knowledge Base falls back to ranking by words, and the Knowledge Base screen shows
  semantic ranking as unavailable. Nothing is lost: vectors are rebuilt in the background when it is back.

## Where it runs

| Setup | Milvus |
|---|---|
| `devops/deploy/compose.yaml`, `docker-compose.yml` | A `milvus` service (Milvus standalone with embedded etcd and local storage, one container), data in the `milvus` volume, reachable only from the other containers. The server waits for it to be healthy. |
| `devops/deploy/podman/compose.yaml` | The same service, published on `127.0.0.1:19530` for the host-networked server. |
| The installer (`devops/deploy/install.sh`) | The same service in the `compose.yaml` it writes, with `OMB_MILVUS_URL` set and the server waiting for it to be healthy. It also writes the two config files to `milvus/` in the install's folder (`/opt/openmausbot`). The data is the folder `milvus/data` there, not a Docker volume, like everything else the installer stores; it is made for root alone (mode 700). Running the installer again on an older install adds all of this. |
| `update.sh` on an install the installer made | An install whose `compose.yaml` has no `milvus` service gets the installer's current `compose.yaml` and `Caddyfile`, the two config files and the `milvus/data` folder at its next update. Milvus's image is downloaded before the server is stopped, and an update that cannot download it changes nothing. A rollback puts the old `compose.yaml` back and keeps `milvus/`. With nothing to update to, `update.sh` adds nothing and says that running the installer again does. |
| `pnpm demo start` | Starts (or reuses) a `clinicle-milvus` Docker container on `127.0.0.1:19530`, volume `clinicle-milvus-data`. |
| Anything else | Run `milvusdb/milvus` yourself and set `OMB_MILVUS_URL` (default `http://127.0.0.1:19530`), and `OMB_MILVUS_TOKEN` if it has a login. |

`devops/deploy/milvus/` holds its two small config files. `MILVUS_IMAGE` in the Compose `.env` pins another image. The
installer and `update.sh` carry their own copies of the Compose service and the two files
(`devops/scripts/agent-app/server-installer.test.ts` keeps them equal to the ones here).

On an install made by the installer, an update's copy of the data and `--rollback` cover the server's `data/` only.
The vectors in `milvus/data` are left as they are: the server stores them again from the Knowledge Base's documents
when a passage has none.

`compose.desktops.yaml` runs the server on the desktops container's network, where the `milvus` service name does not
resolve: set `OMB_MILVUS_URL` to an address that does.

## The Data Context Engine's search indexes

Two more groups of collections are created the same way, by the governed platform rather than the Knowledge Base:

| Collection | Holds | Described in |
|---|---|---|
| `semantic_glossary_<model>` | One vector per approved glossary entry (concept, metric, code meaning, verified example, document passage) | [semantic-memory.md](semantic-memory.md#the-search-index) |
| `semantic_catalog_<model>` | One vector per searchable text of an approved data catalog (value, column, metric) | [catalog-search-index.md](catalog-search-index.md) |

Their rows hold the vector, the workspace, ids and a hash of the text, and no text at all: what an id means is read
from `agent-platform.db`. Every row carries its workspace and every search names one, so one workspace's rows are never
ranked for another. They are kept in step through a queue with retries; how to look at it, retry, repair or rebuild is
in [semantic-operations.md](semantic-operations.md).

## What is not in Milvus

Conversations, runs, the agent platform's configuration and audit (SQLite files in the data folder), the Knowledge Base's
documents (JSON files and the original PDFs in the data folder), and the tables a bot loads for analysis (DuckDB). Milvus
holds the embeddings, with a copy of each passage's text.

## Data protection

Passage text and vectors go to Milvus, which is a container on the same machine or Compose network, never to an AI
provider. The data-protection policy still decides which engines may receive Knowledge Base text.
