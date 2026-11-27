# ReDoc


## How to run
Setup your env variables. Then docker compose up.

```sh
cp .env.example .env          # set ANTHROPIC_API_KEY *or* OPENROUTER_API_KEY
docker compose up --build
```

Open router is the provider I've chosen and the default model is `openai/gpt-4o-mini`.

| | |
|---|---|
| UI | http://localhost:8080 |
| API | http://localhost:4001 (also proxied at `:8080/api`); inside Docker it listens on 3001 |
| Postgres / Redis (host) | `localhost:54329` / `localhost:63799` (non-default ports to avoid clashes) |

`docker compose up` starts Postgres and Redis, then a one-shot `migrate` container that runs migrations and seeds **version 1** of the three fixture documents (idempotent). 

**What to click first**
1. Open the list. The three seeded documents go *Queued → Extracting → Extracted* (the list polls while anything is in flight).
2. Open the **invoice**. Click a value to highlight its quote in the document text. Approve a few, and **Correct** one (with a note).
3. Click **Upload new version** and choose `fixtures/documents/invoice-001.v2.pdf`. When it finishes, exactly **due date** and **total amount** are under *Needs review*, each showing the v1 value and who approved it. The other three say *Carried over from v1*. Switch to the **v1** tab to see the untouched history (read-only).
4. The **market report** has a gap (*median household income*, which isn't in the document), shown with its reason.

**For local dev**
```sh
pnpm install
docker compose up -d postgres redis
cp .env.example .env            # points at the compose Postgres/Redis host ports
pnpm build && pnpm db:migrate && pnpm db:seed
pnpm dev                        # api :3001, worker, web :5173 (proxies /api)
```

**Tests**
```sh
pnpm test               # unit (core logic against the real fixture PDFs, web formatting)
pnpm test:integration   # Postgres + Redis via Testcontainers (needs Docker); API + worker + mock LLM
pnpm lint && pnpm typecheck
```

---

## Layout

Repo has a apps/ for things that will run. 
1. api : The Node.js/Fastify server
2. worker: The worker that processes the documents
3. web: the React/Vite UI that is served to the browser

packages/ for things that can be reused
4. contracts : Schema for validation and types that are used by all api, worker and web for coordination
5. core: Core logic for pdf to text, what counts as evidence, normalization
6. db: Drizzle based database interface, and functions that run on the database (views)
7. llm : Interface to interact with the OpenRouterAPI (other providers can be added)
8. queue : BullMQ/Redis queue definition
9. Storage: File storage (currently local file storage) but can be replaced using a object storage backend like s3.
10. config:  Shared config for typescript and lint tools

Each package is designed to be usable in a different project should the need arise. It is designed for minimal coupling. Eg. db package has all dependencies it needs to run SQL for a new cli tool we might write.


## Schema
The guiding principle for our schema design is 
1. no data loss
2. no unsettled extractions 

`Document` which is just a pointer for the user to refer to a document.
`DocumentVersion` is a table representing an actual file on the storage backend with a Tagged Version (because documents can have multiple versions)
`Extractions` a extraction is a pointer to a version of a document which is used to manage extractions (that can run multiple times on the same file)
`ExtractionAttempts` is a log of each time a llm extraction api is called and it is tagged with the extraction's id.
`ExtractedValues` is a table which holds the data extracted by the llm.
`Reviews` is a table that holds user's corrected values, approval data and can refer to a previous review.

We treat `ExtractionAttempts` and `Reviews` as a append only log. And each read query is a view from the Document -> DocumentVersion -> Extractions -> ExtractedValues -> Reviews
We can create all our APIs following this chain.

Correction is just a review row, so the extracted values are never deleted.
Constraints like a extraction requiring evidence and gap is enforced by DB constraints like UNIQUE and CHECK.
Evidence for extraction is evaluated using the text from PDF and this text extraction is also saved in the `DocumentVersions` table.
```
documents            id, external_id (unique, for idempotent seeding), type, title, latest_version_no
document_versions    id, document_id, version_no  UNIQUE(document_id, version_no)
                     storage_key, file_sha256, parsed_text, parser_version
extractions          id, version_id UNIQUE, status, attempts, lease_token, lease_expires_at,
                     last_error, baseline_version_id, superseded_by_version_id
extraction_attempts  extraction_id, attempt_no, provider, model, prompt (jsonb), raw_response (jsonb),
                     error, tokens                       ← every LLM call, success or failure
extracted_values     id, version_id, extraction_id, field, field_type, value (canonical, null = gap),
                     raw_value, evidence, evidence_start/end, gap_reason,
                     carry_status (new|unchanged|changed), prev_value_id → extracted_values,
                     review_status, current_review_id    UNIQUE(version_id, field)
reviews              id, value_id, action (approved|corrected|carried_over), corrected_value, note,
                     reviewer, carried_from_review_id → reviews      ← append-only
```




## How extraction is coordinated
Guiding principle: Never depend on Redis for persistence. Postgres is the single source of truth.

Uploads feel instant because the upload api only saves file, commits rows then returns immediately. Then enqueues in the background. 
Workers receive the task from the queue but don't depend on the queue semantics to see the task through. They explicitly claim the task using persistent fields in the Postgres db with expiration. While the worker is working the `lease token` and `lease expiry` is updated in Postgres so other workers don't start the same extraction. Because, different document versions have different extraction ids, new version's extraction can begin without waiting on the old. 
If the workers did mid task, after the expiration, the task will be re-dispatched by BullMQ (ack last) and a new worker can take over (after the lease expires, otherwise the database will not allow it).
This setup works when the queue is persistent but we cannot depend on Redis for persistence. So, we have a cronjob (a setInterval) that will explicitly query the database every 10 seconds and then enqueue the tasks into the queue. The workers coordinate using a Postgres lock when running the cronjob so only one runs at a time, but even in the case of a re-queueing of the same extraction will be deduplicated by BullMQ in Redis because the taskId is the extractionID.
Once a version of a document is extracted and saved to Postgres, database explicitly does nothing (ON CONFLICT DO NOTHING) for future versions, so while rerunning the tasks might call the LLM apis twice, there are never duplicate values for the same extraction.


## Evidence validation (hallucination defence)
The model schema enforces the evidence and reason via `structured outputs`
It is checked via a simple normalization scheme(removes whitespace, linebreaks, ligatures) that the original text from PDF has the text the LLM has provided as value. So we don't trust LLM blindly.
Then the value is also normalized depending on its type and saved.
Everything else becomes a gap. Either the model explicitly reports a gap or we cant find the evidence, value we show it as a gap.

Our rule for how new extraction transforms old values.
---
| # | old value | new value | old status | carry_status | new status |
|---|---|---|---|---|---|
| 1 | gap | gap | pending | `unchanged` | `pending` |
| 2 | gap | gap | reviewed | `unchanged` | `carried_over` |
| 3 | gap | some typed value | any | `changed` | `pending` |
| 4 | some typed value | gap | any | `changed` | `pending` |
| 5 | X | X, and the old evidence still appears in the new text | pending | `unchanged` | `pending` |
| 6 | X | X, and the old evidence still appears in the new text | reviewed | `unchanged` | `carried_over` |
| 7 | X | X, but the old evidence is gone from the new text | any | `changed` | `pending` |
| 8 | X | Y (different value) | any | `changed` | `pending` |
| 9 | none (no baseline version, or the field is new) | anything | none | `new` | `pending` |


Known limitation: if the same value appears in two places and the approved passage survives while the *other* place changes, we carry over. That's defensible (the reviewer approved that passage), but a context-window comparison around the quote would be stricter.


---

## Open decisions and what I chose
- GPT 4o-mini assuming the documents uploaded are simple.
Complex PDFs with tables, forms will require more sophisticated OCR/LLMs. The fixtures given had simple
- Correction/Re-extraction never loses data.
 DB Schema, extraction commits all designed to work without data loss from previous version.
- Simple `unpdf` extraction over complex OCR.
	Again, sample PDFs are all digital PDFs. 
- Review screen with UI/UX in mind
	Webapp was designed for multiple uploads, filters, search, and intuitive UI.
- Polling over SSE/WebSockets.
	Because the messages are only one directional (server -> client) and status updates are short lived and not critical. 2s is tolerable
- Drizzle over Raw SQL
Thin wrapper over Postgres for better DX.
- LLM/Storage Backend Abstracted via interface so they are replaceable easily
- Simple (AI assisted) normalization functions for matching llm output and conversion to canonical form.
- Redis/BullMQ over Temporal: While temporal is designed to handle complex workflows and persistence requirements, I chose the Redis/BullMQ for simplicity.

## What I cut, and what's next
- Auth and roles: I would integrate Oauth, SSO for an actual product.
- OCR and Multipage PDFs: Realistic use case would require something like GoogleOCR to catch even scanned images.
 The review UI mostly works for multipage pdfs right now but will require a scrubbing feature and more sophisticated evidence matching algorithm.
 - Large upload handling: Automatic compression might be required.
 - Auto-classification Using AI: Instead of asking user for the type of document, a ML model could classify the document before running the extraction pipeline.
 - Custom models for extraction: While LLMs are good enough, other models might be cheaper/faster for certain type of documents.
 - Observability: I would add OTel for observability for API latencies, queue depth, evidence matching percentage.


## At 10,000 documents (and beyond)
A real production system handling 10k documents would require,
1. More workers that scale depending on the queue length.
2. Re-queuing is currently done from the worker itself. This is not ideal when there are many workers, as there will always be a race. A separate Pod/Cronjob/Process that will re-queue would be better.
3. Actual S3 integration.
4. Temporal/AirFlow for retryable mid workflow.
5. Partitioning on documents/users via hash.

## API

| Method | Path | Notes |
|---|---|---|
| `POST` | `/documents` | multipart: `type` (`invoice`\|`lease`\|`market_report`), `title?`, `file` → `202` with the document |
| `POST` | `/documents/:id/versions` | multipart `file` → `202`; supersedes in-flight older versions |
| `GET` | `/documents` | list with status, current version, progress |
| `GET` | `/documents/:id[?version=N]` | current version + status + values (with evidence, review, previous) + text |
| `GET` | `/documents/:id/progress` | pending / approved / corrected / carriedOver / gaps |
| `POST` | `/documents/:id/retry` | re-queue a failed latest version (no-op if queued/extracting) |
| `POST` | `/values/:id/review` | `{"action":"approve"}` or `{"action":"correct","value":"…","note":"…"}`; header `x-reviewer` |
| `GET` | `/documents/:id/versions/:n/attempts` | prompts + raw LLM responses for debugging |
| `GET` | `/documents/:id/versions/:n/file` | original PDF |
| `GET` | `/health`, `/ready` | liveness; readiness (DB required, Redis reported) |
