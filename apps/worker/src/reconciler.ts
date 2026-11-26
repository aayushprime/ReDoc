import { findWorkToRecover, withAdvisoryLock, type Db } from "@redoc/db";
import { enqueueExtraction, type ExtractionJobData } from "@redoc/queue";
import type { Queue } from "bullmq";
import type { Logger } from "pino";

const RECONCILER_LOCK_KEY = 0x7265646f; // "redo"

/**
 * Postgres -> Redis reconciliation. Postgres is the source of truth for what work
 * exists; this makes sure every non-terminal extraction has a job in Redis:
 *   - `queued` rows whose enqueue was lost (API crashed after commit, Redis down,
 *     Redis FLUSHALL, rows written by the seed script)
 *   - `extracting` rows whose lease expired (worker killed mid-extraction)
 * Adding is idempotent (jobId = extraction id), so over-enqueueing is harmless.
 * Only one reconciler runs at a time cluster-wide (advisory lock).
 */
export async function reconcileOnce(
  db: Db,
  queue: Queue<ExtractionJobData>,
  log: Logger,
  graceMs: number,
): Promise<number> {
  const n = await withAdvisoryLock(db, RECONCILER_LOCK_KEY, async () => {
    const rows = await findWorkToRecover(db, graceMs);
    let ok = 0;
    for (const r of rows) {
      if (await enqueueExtraction(queue, r.id, (m, err) => log.warn({ err }, m))) ok++;
    }
    if (rows.length) log.info({ found: rows.length, enqueued: ok }, "reconciled");
    return ok;
  });
  return n ?? 0;
}

export function startReconciler(db: Db, queue: Queue<ExtractionJobData>, log: Logger, opts: { intervalMs: number; graceMs: number }) {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const tick = async () => {
    try {
      await reconcileOnce(db, queue, log, opts.graceMs);
    } catch (err) {
      log.error({ err }, "reconcile failed");
    }
    if (!stopped) timer = setTimeout(tick, opts.intervalMs);
  };
  void tick(); // run immediately on boot: recovers anything left by a crash or flush
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
