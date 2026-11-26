import { Queue, type ConnectionOptions } from "bullmq";
import { Redis } from "ioredis";

/**
 * The Redis/Postgres line:
 *   Redis (BullMQ) holds ONLY a pointer: { extractionId }, with jobId = extractionId.
 *   It coordinates *who works on what, when* (dispatch, retries with backoff,
 *   stalled-worker detection). Losing all of it is harmless: Postgres has every
 *   queued/extracting row and the reconciler re-enqueues them.
 */
export const EXTRACTION_QUEUE = "extraction";

export interface ExtractionJobData {
  extractionId: string;
}

/**
 * Workers need maxRetriesPerRequest: null (blocking commands must wait out a Redis
 * blip). Producers (the API) must fail fast instead, so an upload never hangs on
 * Redis: the row is already committed and the reconciler will enqueue it.
 */
export function redisConnection(
  kind: "worker" | "producer",
  url = process.env.REDIS_URL ?? "redis://localhost:6379",
): Redis {
  return kind === "worker"
    ? new Redis(url, { maxRetriesPerRequest: null, enableReadyCheck: true })
    : new Redis(url, { maxRetriesPerRequest: 1, enableOfflineQueue: false, connectTimeout: 2_000 });
}

export function createExtractionQueue(connection: ConnectionOptions): Queue<ExtractionJobData> {
  return new Queue<ExtractionJobData>(EXTRACTION_QUEUE, {
    connection,
    defaultJobOptions: {
      attempts: 3,
      backoff: { type: "exponential", delay: 5_000 },
      // Outcomes live in Postgres; don't keep job history in Redis. This also means
      // a re-enqueue with the same jobId after completion is accepted (needed for user retries).
      removeOnComplete: true,
      removeOnFail: true,
    },
  });
}

/**
 * Enqueue (idempotent): jobId = extractionId, so while a job for this extraction
 * is waiting/active/delayed, further adds are no-ops. Never throws — a failed
 * enqueue is recovered by the reconciler from the `queued` row in Postgres.
 */
export async function enqueueExtraction(
  queue: Queue<ExtractionJobData>,
  extractionId: string,
  log: (msg: string, err?: unknown) => void = console.warn,
): Promise<boolean> {
  try {
    await withTimeout(queue.add("extract", { extractionId }, { jobId: extractionId }), 3_000);
    return true;
  } catch (err) {
    log(`[queue] enqueue failed for ${extractionId}; reconciler will retry`, err);
    return false;
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: NodeJS.Timeout;
  return Promise.race([
    p.finally(() => clearTimeout(t)),
    new Promise<T>((_, reject) => {
      t = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
    }),
  ]);
}
