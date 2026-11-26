import { FIELD_SPECS, PARSER_VERSION, PdfParseError, isDocumentType, parsePdfText, validateExtraction } from "@redoc/core";
import {
  claimExtraction,
  commitExtraction,
  failExtraction,
  heartbeat,
  recordAttempt,
  releaseForRetry,
  saveParsedText,
  type Db,
} from "@redoc/db";
import { ExtractorError, type Extractor } from "@redoc/llm";
import type { BlobStorage } from "@redoc/storage";
import type { Logger } from "pino";

export interface WorkerConfig {
  /** How long a claim is valid without a heartbeat. A killed worker's job is re-claimable after this. */
  leaseMs: number;
  /** Max claims per extraction before it is marked failed (covers crash loops too). */
  maxAttempts: number;
}

export interface PipelineDeps {
  db: Db;
  storage: BlobStorage;
  extractor: Extractor;
  config: WorkerConfig;
  log: Logger;
}

/** Thrown to ask BullMQ to retry the job later with backoff. The DB row is already back to `queued`. */
export class RetryLaterError extends Error {
  override name = "RetryLaterError";
}

export type Outcome =
  | { outcome: "extracted"; inserted: number; carried: number; changed: number }
  | { outcome: "skipped"; reason: string }
  | { outcome: "failed"; error: string }
  | { outcome: "lease-lost"; reason: string };

/**
 * Process one extraction end to end. Safe to call any number of times for the
 * same id, concurrently or after crashes: see the state machine in @redoc/db/extraction.
 */
export async function processExtraction(deps: PipelineDeps, extractionId: string): Promise<Outcome> {
  const { db, storage, extractor, config } = deps;
  const log = deps.log.child({ extractionId });

  const res = await claimExtraction(db, extractionId, config);
  if (res.kind === "skipped") {
    log.info({ reason: res.reason }, "skip");
    return { outcome: "skipped", reason: res.reason };
  }
  if (res.kind === "exhausted") {
    log.warn({ attempts: res.extraction.attempts }, "attempts exhausted; marked failed");
    return { outcome: "failed", error: res.extraction.lastError ?? "attempts exhausted" };
  }
  const { extraction, version, documentType, leaseToken } = res.claim;
  log.info({ versionId: version.id, attempt: extraction.attempts }, "claimed");

  let leaseLost = false;
  const hb = setInterval(() => {
    heartbeat(db, extractionId, leaseToken, config.leaseMs)
      .then((ok) => {
        if (!ok) leaseLost = true;
      })
      .catch((err) => log.warn({ err }, "heartbeat failed"));
  }, Math.max(1000, Math.floor(config.leaseMs / 3)));

  try {
    if (!isDocumentType(documentType)) throw new PermanentError(`unknown document type "${documentType}"`);
    const specs = FIELD_SPECS[documentType];

    let text = version.parsedText;
    if (text === null) {
      const bytes = await storage.get(version.storageKey);
      const parsed = await parsePdfText(bytes);
      text = await saveParsedText(db, version.id, parsed.text, parsed.pages, PARSER_VERSION);
    }

    const startedAt = new Date();
    let response;
    try {
      response = await extractor.extract({ documentType, fields: specs, text });
    } catch (err) {
      const e = err instanceof ExtractorError ? err : new ExtractorError(String((err as Error)?.message ?? err), false);
      await recordAttempt(db, {
        extractionId, attemptNo: extraction.attempts, provider: extractor.provider, model: extractor.model,
        prompt: e.prompt ?? {}, rawResponse: e.raw, error: e.message, inputTokens: null, outputTokens: null, startedAt,
      });
      throw e;
    }
    await recordAttempt(db, {
      extractionId, attemptNo: extraction.attempts, provider: response.provider, model: response.model,
      prompt: response.prompt, rawResponse: response.raw, error: null,
      inputTokens: response.inputTokens, outputTokens: response.outputTokens, startedAt,
    });

    if (leaseLost) return { outcome: "lease-lost", reason: "lease lost during LLM call" };

    const values = validateExtraction(specs, text, response.results);
    const commit = await commitExtraction(db, {
      extractionId, token: leaseToken, versionId: version.id, documentId: version.documentId,
      versionNo: version.versionNo, text, values,
    });
    if (!commit.committed) {
      log.warn({ reason: commit.reason }, "commit rejected");
      return { outcome: "lease-lost", reason: commit.reason };
    }
    log.info({ inserted: commit.inserted, carried: commit.carried, changed: commit.changed, gaps: values.filter((v) => !v.value).length }, "extracted");
    return { outcome: "extracted", inserted: commit.inserted, carried: commit.carried, changed: commit.changed };
  } catch (err) {
    const message = (err as Error)?.message ?? String(err);
    const retryable =
      err instanceof ExtractorError ? err.retryable : !(err instanceof PdfParseError || err instanceof PermanentError);
    if (retryable && extraction.attempts < config.maxAttempts) {
      const released = await releaseForRetry(db, extractionId, leaseToken, message);
      log.warn({ err: message, attempt: extraction.attempts, released }, "transient failure; will retry");
      if (released) throw new RetryLaterError(message);
      return { outcome: "lease-lost", reason: "lease lost before release" };
    }
    await failExtraction(db, extractionId, leaseToken, message);
    log.error({ err: message, attempt: extraction.attempts }, "extraction failed");
    return { outcome: "failed", error: message };
  } finally {
    clearInterval(hb);
  }
}

class PermanentError extends Error {
  override name = "PermanentError";
}
