# ReDoc: PDF extraction with human review

PDFs go in. An LLM extracts typed values, each with a verbatim quote as evidence. A reviewer approves or corrects every value. When a revised PDF arrives, reviews whose evidence didn't change carry over, and only the changed values go back to the reviewer.

> The original assignment brief is preserved in [`ASSIGNMENT.md`](./ASSIGNMENT.md).

---

## Run it

```sh
cp .env.example .env          # set ANTHROPIC_API_KEY *or* OPENROUTER_API_KEY
docker compose up --build
```

Two LLM providers are built in. Both use JSON-schema structured outputs, and both pass through the same evidence validation:

| `LLM_PROVIDER` | Key | Default `LLM_MODEL` |
|---|---|---|
| `anthropic` | `ANTHROPIC_API_KEY` | `claude-opus-5-5` |
| `openrouter` | `OPENROUTER_API_KEY` | `openai/gpt-4o-mini` (any OpenRouter model id works) |

`LLM_PROVIDER` defaults to whichever key is set, Anthropic first. Keys can also come from your shell environment; Compose passes them through.

| | |
|---|---|
| UI | http://localhost:8080 |
| API | http://localhost:4001 (also proxied at `:8080/api`); inside Docker it listens on 3001 |
| Postgres / Redis (host) | `localhost:54329` / `localhost:63799` (non-default ports to avoid clashes) |

`docker compose up` starts Postgres and Redis, then a one-shot `migrate` container that runs migrations and seeds **version 1** of the three fixture documents (idempotent). After that the API, worker and web containers start. The seed only writes `queued` rows to Postgres. The worker's reconciler picks them up within a few seconds, which is the same path that recovers from a Redis flush.

**What to click first**
1. Open the list. The three seeded documents go *Queued → Extracting → Extracted* (the list polls while anything is in flight).
2. Open the **invoice**. Click a value to highlight its quote in the document text. Approve a few, and **Correct** one (with a note).
3. Click **Upload new version** and choose `fixtures/documents/invoice-001.v2.pdf`. When it finishes, exactly **due date** and **total amount** are under *Needs review*, each showing the v1 value and who approved it. The other three say *Carried over from v1*. Switch to the **v1** tab to see the untouched history (read-only).
4. The **market report** has a gap (*median household income*, which isn't in the document), shown with its reason.

No API key? The stack still starts. Extractions fail with a "no LLM API key configured" error, a visible, retryable state. Add a key, `docker compose up -d worker`, and click **Retry extraction**.

**Deploying to your own server**
```sh
# .env on the server
BASIC_AUTH=reviewer:a-long-password       # enables HTTP basic auth on everything nginx serves
OPENROUTER_API_KEY=sk-or-v1-...           # LLM_PROVIDER defaults to openrouter in the prod override
# LLM_MODEL=openai/gpt-4o-mini            # any OpenRouter model id

docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build
```
`docker-compose.prod.yml` publishes only nginx (port 80, `WEB_PORT` to change it). Postgres, Redis and the API stay on the internal network. With `BASIC_AUTH` set, nginx challenges every request, UI and `/api` alike, and the API checks the same credentials again in case its port is ever exposed. Put TLS in front of it (Caddy, Cloudflare Tunnel or a load balancer), because basic auth over plain HTTP sends the password in clear.

**Local dev without Docker for the apps**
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

```
apps/
  api/        Fastify HTTP API. Upload, read models, review, retry. Never calls the LLM.
  worker/     BullMQ worker + Postgres→Redis reconciler. The only place extraction runs.
  web/        Vite + React + TanStack Query review UI. Served by nginx in Docker.
packages/
  contracts/  Domain vocabulary (types, statuses, field specs) + API DTOs/zod schemas. No Node deps, so web imports it.
  core/       Pure domain logic: PDF→text, evidence normalisation/matching, typed value
              normalisation, extraction validation, carry-over planning. Most unit tests live here.
  db/         Drizzle schema + migrations, write paths (state machine, commits, reviews),
              read models, migrate/seed CLIs.
  llm/        Extractor interface: Anthropic SDK, OpenRouter (OpenAI-compatible, plain fetch), deterministic mock.
              Shared prompt; each provider classifies its errors as retryable or permanent.
  queue/      BullMQ queue definition + idempotent enqueue. The whole Redis surface area.
  storage/    Content-addressed blob storage (local disk volume; S3 driver would slot in).
  config/     Shared tsconfig + ESLint flat config.
tests/        Integration tests that cross package boundaries (API + worker + DB + Redis).
```

The boundaries follow what changes together and what must not depend on what. `core` is pure and has no I/O, so the rules that matter most (what counts as evidence, what counts as unchanged) are tested in milliseconds against the real PDFs. `db` owns every SQL statement, so the consistency guarantees live in one place. The API and the worker are separate processes because they fail and scale separately: an API restart never touches running extractions, and killing the worker mid-extraction is a recoverable event, not data loss. `contracts` has no Node deps, so the web app shares types with the API without bundling server code.

`turbo.json` wires `build → typecheck/lint/test/test:integration` with `dependsOn: ["^build"]`, so packages build in dependency order and test results are cached by inputs.

---

## Schema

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

How they relate:

- **A document has versions, and each version has exactly one extraction** (`UNIQUE(version_id)`). Values belong to a version, so each version keeps a complete, immutable snapshot of what was extracted from it.
- **Values are written once** by the extraction commit. `UNIQUE(version_id, field)` is the last line of defence against duplicates. A gap is a row with `value = null` and a `gap_reason` (enforced by a CHECK constraint).
- **Reviews are an append-only log.** The "current" review of a value is a denormalised pointer (`current_review_id`, `review_status`) updated in the same transaction as the insert. That makes progress counts a single `GROUP BY` over an index instead of a "latest review per value" query.
- **Corrections are annotations, not overwrites.** The extracted value is never changed. A correction is a review row with `corrected_value`. The API returns both `value` (what the model said) and `effectiveValue` (what a human says it is), and the UI shows the extracted value struck through under the correction. You keep provenance: you can always tell whether a number came from the model or from a person.
- **Carry-over copies reviews forward explicitly.** On re-extraction, an unchanged value on v2 gets its own `reviews` row with `action = carried_over` and `carried_from_review_id` pointing at the *original human review* (chains collapse, so v3 still points at the v1 review). I chose this over resolving "inherit from the layer below" at read time because progress counts stay trivial, the audit trail is explicit, and old versions never change after the fact.
- `prev_value_id` links a value to the same field in the baseline version. That link is how a "changed" value shows its previous value and review.
- **Parsed text is stored per version.** Evidence validation and the review UI for version N always use exactly the text version N was extracted from, even after N+1 exists or the parser is upgraded (`parser_version` records which parser produced it).

---

## How extraction is coordinated

**The rule: Postgres records what has to happen and what did happen. Redis only decides who works on what, and when.**

| Lives in Postgres (must survive) | Lives in Redis (can be lost) |
|---|---|
| documents, versions, files' keys, parsed text | a job `{ extractionId }` with `jobId = extractionId` |
| extraction status, attempts, last error, lease | retry/backoff scheduling, stalled-job detection |
| every LLM prompt + raw response | nothing else; completed/failed jobs are removed immediately |
| values, reviews | |

### Lifecycle

```
upload ─tx─▶ version + extraction(queued) ──commit──▶ enqueue jobId=extractionId (best effort, 3s timeout)
                                                           │
worker:  claim  ── UPDATE … SET status='extracting', attempts+1, lease_token=<new>, lease_expires_at=now()+30s
                    WHERE id=? AND (status='queued' OR (status='extracting' AND lease_expires_at < now()))
         heartbeat every lease/3 (extends the lease only while it still holds the token)
         parse PDF (once per version) → call LLM → record attempt → validate evidence
         commit ── one tx: SELECT … FOR UPDATE WHERE lease_token=<mine> AND status='extracting'
                   insert values ON CONFLICT DO NOTHING, carry reviews forward, status='extracted'
reconciler (every 10s + on boot, one instance via pg advisory lock):
         re-enqueue  queued rows older than 5s  +  extracting rows whose lease expired
```

**Uploads feel instant.** The API commits the rows and returns `202`. The enqueue runs after the commit, is never awaited by the client, and uses a fail-fast Redis connection. If Redis is down the upload still succeeds and the reconciler enqueues the work later.

**The extraction row is the outbox.** There is no separate outbox table. A `queued` extraction row *is* the durable intent, and the reconciler is the relay. Enqueue-after-commit can be lost, and that's fine.

**Restart or kill mid-extraction.** The worker stops heartbeating, so the lease expires (30s by default). The reconciler re-enqueues the row and any worker re-claims it. Graceful `SIGTERM` lets active jobs finish (20s grace period). A crash loop can't go on forever: the claim counts attempts, and once `attempts > MAX_ATTEMPTS` the extraction is marked `failed` with a reason.

**Redis `FLUSHALL` + restart.** Nothing a user can see was ever in Redis. Every `queued` or stale `extracting` row is re-enqueued by the reconciler on boot. A worker still holding a now-deleted job finishes and commits to Postgres normally.

**Extracting the same version twice can't duplicate values**, whether the cause is a retry, recovery, a duplicate job or a double click:
1. `jobId = extractionId` dedupes jobs while one is waiting or active.
2. The claim is a conditional `UPDATE`: only one worker can hold the lease.
3. The commit is fenced by the lease token. A worker that lost its lease (superseded, re-claimed after a crash, or slow) cannot write. Once a version is `extracted`, every later claim is skipped.
4. `UNIQUE(version_id, field)` with `ON CONFLICT DO NOTHING` as the final backstop.

Integration tests run five concurrent `processExtraction` calls on the same id and assert one set of values.

**Failure is a state.** Errors are classified:
- **Transient** (429, 5xx, connection, truncated output): the row goes back to `queued` and BullMQ retries with exponential backoff.
- **Permanent** (bad key, refusal, unparseable PDF, attempts exhausted): `failed`, with `last_error` shown in the UI.

`POST /documents/:id/retry` re-queues a failed latest version and is a no-op while one is already queued or extracting, so an impatient user can't start a second run. Every attempt (prompt, raw response or error, tokens) is stored in `extraction_attempts` and exposed at `GET /documents/:id/versions/:n/attempts`.

---

## Evidence validation (hallucination defence)

The model must return, per field, `{found, value, evidence, reason}` via **structured outputs** (JSON schema, so the shape is guaranteed). Then `core/validateExtraction` stores a value only if all of these hold:

1. `evidence` occurs **verbatim** in *this version's* parsed text. "Verbatim" means the same characters in the same order, after removing differences the PDF extractor introduces rather than the author: whitespace and line breaks collapse to a single space, NFKC (ligatures, NBSP), typographic quotes and dashes fold to ASCII, soft hyphens are dropped. Matching stays case- and punctuation-sensitive. The match maps back to original offsets, and the UI uses them to highlight the quote.
2. `value` normalises to its type (ISO date, `1234.50 USD`, plain numbers).
3. For numeric types, if the quote contains numbers, one of them equals the value. For dates, the year must match. This catches a real quote paired with a value it doesn't support.

Anything else becomes a **gap**: `value: null` plus a reason. The model's rejected claim is kept in `raw_value`/`evidence` for debugging and is shown greyed out in the UI. A field the model reports as not found is a gap with the model's reason. A field the model omits is a gap saying so. Reviewers can still enter a value for a gap.

---

## Re-extraction: what "unchanged" means

For each field, compare against the **most recent earlier version whose extraction completed** (the baseline):

```
both gaps                                                         → unchanged
one gap                                                           → changed
same typed value  AND  the baseline's evidence still appears
(normalised-verbatim) anywhere in the new version's text          → unchanged
otherwise                                                         → changed
```

- **Unchanged** + baseline was reviewed: the review is carried over (`carried_over`, pointing at the original).
- **Unchanged** + never reviewed: stays pending.
- **Changed**: pending, with the previous value, quote and review shown beside it.

**Why it holds up when the text shifts:** it never compares offsets, line numbers or pages, only whether the passage the reviewer approved is still in the document and whether the value is the same. The revised invoice inserts a paragraph and changes the header, so most offsets move, and the unit test on the real v1/v2 PDFs still re-opens exactly `due_date` and `total_amount`. If the model quotes a *different* passage for the same unchanged value, it still carries over as long as the old passage survives. When the passage was edited or removed, the field goes back to pending even if the value matches. The rule deliberately prefers an extra re-review over silently keeping a stale approval.

Known limitation: if the same value appears in two places and the approved passage survives while the *other* place changes, we carry over. That's defensible (the reviewer approved that passage), but a context-window comparison around the quote would be stricter.

### New version while the previous one is still extracting: **supersede**

Uploading v(N+1) marks any `queued`/`extracting` extraction of an older version `superseded`, in the same transaction that creates the new version. The older worker's commit is rejected by the fencing check, so a late result can never write values or carry reviews. v(N+1) compares against the latest *extracted* version. Reasoning: the user has told us the old file is obsolete, and spending LLM calls and reviewer time on it is waste. Superseded versions stay visible in the version tabs with that status.

Reviews keep working during re-extraction: the reviewable version is the newest *extracted* one. A review and a carry-over commit serialise on the same row locks. Either the review lands first and gets carried over, or the commit lands first and the review gets a `409` pointing at the new version. Older versions are read-only history.

---

## Open decisions and what I chose

| Decision | Choice | Why |
|---|---|---|
| Correction model | Annotation beside the value (append-only reviews) | Provenance; nothing is overwritten; history is free |
| New version mid-extraction | Supersede | Latest file wins; no wasted LLM/review work; fencing makes it safe |
| Parsed text | Stored per version | Deterministic evidence validation and UI per version, independent of parser upgrades |
| Review screen | Rendered PDF (pdf.js) beside a compact field list. The selected field's quote is found in the pdf.js text layer with the same normalisation the backend uses (`@redoc/core/text`), and lit on the page. A dock holds the PDF/text toggle, previous/next document in the review queue, and the version picker. Keyboard: `j`/`k` move, `a` approve, `e` correct, `n`/`p` document, `t` PDF or text | Reviewers compare against the page they know, not a text dump. One normaliser on both sides means the highlight and the server-side validation agree on what "verbatim" means |
| Bulk upload | Up to 20 PDFs per batch, a default type with per-file overrides; each file is its own `POST /documents`, 4 in flight | Every document stays independent: one bad file fails alone, and the API keeps one simple endpoint |
| UI updates | Polling (2s), **only** while something is queued/extracting | Updates are rare and short-lived and come from one source. SSE/websockets would add infra (sticky connections, Redis pub/sub fan-out) for a few seconds of latency on a page that is idle 99% of the time. TanStack Query also refetches on focus. |
| Queue | BullMQ on Redis | Brief requirement. Temporal is excellent but hides the very consistency problem being evaluated, and adds a cluster. |
| ORM | Drizzle | Thin over SQL: conditional `UPDATE … RETURNING`, `FOR UPDATE`, partial indexes and `ON CONFLICT` are first-class, and the schema is TypeScript. (Prisma would work; these patterns are less natural there.) |
| LLM | Pluggable `Extractor`: Claude (`claude-opus-5-5`, effort `low`) or any OpenRouter model (default `openai/gpt-4o-mini`, `temperature: 0`, strict `json_schema`, `require_parameters` so OpenRouter only routes to upstreams that honour the schema) | Guaranteed shape, so parsing never fails on format. The provider is a config choice; evidence validation is the safety net that makes a cheap model acceptable, since a sloppy quote becomes a gap, not a wrong value. |
| Auth | **Cut.** Reviewer name sent as `x-reviewer`, stored on each review. Optional HTTP basic auth (`BASIC_AUTH`) for a public deploy. | Not in scope. Reviews are already attributed, so real auth (Clerk/OIDC) slots in at the API edge. |
| File storage | Content-addressed blobs on a shared volume behind a `BlobStorage` interface | Immutable keys mean versions can't be overwritten; S3/GCS is a driver swap |
| Money | `"1234.50 USD"` canonical strings | Avoids floats; currency kept; compared numerically |

## What I cut, and what's next

- **Auth and roles** (above). Next: OIDC/Clerk at the API, reviewer identity from the token, and optimistic concurrency on reviews (`If-Match: currentReviewId`) instead of last-write-wins.
- **OCR.** Scanned PDFs fail with a clear "no extractable text" error.
- **Per-page evidence.** Text is stored with page breaks but evidence spans aren't tied to pages. Rendering the PDF with highlights (pdf.js) would beat the text panel.
- **Large uploads** go through the API (20 MB cap). At scale: presigned direct-to-S3 uploads and a scan step.
- **Refusal fallback.** A model refusal is a permanent failure today. Next: server-side fallback models.
- **Observability.** Structured logs only. Next: OpenTelemetry traces through API → queue → worker, plus metrics on queue depth, extraction latency, gap rate and evidence-rejection rate (a useful prompt-quality signal).
- **A deployed instance.** The images are production-shaped (non-root, healthchecks, migrations as a one-shot job). Cloud Run (api, web, worker with min-instances=1) + Cloud SQL + Memorystore would be the target, using the same images.

## At 10,000 documents (and beyond)

- **The design already scales by construction.** The reconciler scans a *partial index* over non-terminal extractions only, so it stays tiny however many documents exist. List progress is one indexed `GROUP BY` on the denormalised review status.
- **Things to change:**
  - Paginate `GET /documents` (keyset on `updated_at, id`) and add filters ("needs review", type, status).
  - Stop returning full text in the detail payload; fetch it lazily.
  - Move blobs to S3/GCS.
  - Run several workers with a BullMQ rate limiter matched to the LLM provider's limits.
  - Use the Message Batches API for bulk re-extraction (around half the cost when latency doesn't matter).
  - Cache prompts if field instructions grow.
- **The review queue becomes the product.** At this volume, the bottleneck is reviewer time, not the LLM. Next steps:
  - Cross-document queues ("every pending total_amount").
  - Keyboard-first review.
  - Assignment and locking.
  - Measure per-field accuracy from corrections, and use it to decide which fields could be auto-approved when evidence and value pass strict checks.
- **Partitioning.** `extraction_attempts` (large JSON) should be partitioned by month or moved to object storage with a pointer.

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
