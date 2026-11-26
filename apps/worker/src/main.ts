import { createDb } from "@redoc/db";
import { extractorFromEnv } from "@redoc/llm";
import { EXTRACTION_QUEUE, createExtractionQueue, redisConnection, type ExtractionJobData } from "@redoc/queue";
import { storageFromEnv } from "@redoc/storage";
import { Worker } from "bullmq";
import { pino } from "pino";
import { RetryLaterError, processExtraction } from "./pipeline.js";
import { startReconciler } from "./reconciler.js";

const log = pino({ name: "worker", level: process.env.LOG_LEVEL ?? "info" });
const num = (name: string, dflt: number) => Number(process.env[name] ?? dflt);

const config = {
  leaseMs: num("LEASE_MS", 30_000),
  maxAttempts: num("MAX_ATTEMPTS", 3),
};

const { db, close: closeDb } = createDb();
const extractor = extractorFromEnv();
const storage = storageFromEnv();
const connection = redisConnection("worker");
const queue = createExtractionQueue(connection);

const worker = new Worker<ExtractionJobData>(
  EXTRACTION_QUEUE,
  async (job) => {
    const result = await processExtraction({ db, storage, extractor, config, log }, job.data.extractionId);
    return result; // RetryLaterError propagates -> BullMQ backoff retry
  },
  { connection: redisConnection("worker"), concurrency: num("WORKER_CONCURRENCY", 4) },
);
worker.on("failed", (job, err) => {
  if (!(err instanceof RetryLaterError)) log.error({ jobId: job?.id, err }, "job errored");
});
worker.on("error", (err) => log.error({ err }, "worker error"));

const stopReconciler = startReconciler(db, queue, log, {
  intervalMs: num("RECONCILE_INTERVAL_MS", 10_000),
  graceMs: num("RECONCILE_GRACE_MS", 5_000),
});

log.info({ provider: extractor.provider, model: extractor.model, ...config }, "worker started");

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info({ signal }, "shutting down; waiting for active jobs");
  stopReconciler();
  // Active jobs get to finish; anything killed mid-way is recovered via lease expiry.
  await worker.close().catch((err) => log.error({ err }, "worker close"));
  await queue.close().catch(() => {});
  await closeDb().catch(() => {});
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
