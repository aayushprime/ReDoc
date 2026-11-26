import { createDb } from "@redoc/db";
import { createExtractionQueue, enqueueExtraction, redisConnection } from "@redoc/queue";
import { storageFromEnv } from "@redoc/storage";
import { buildApp } from "./app.js";

const { db, close: closeDb } = createDb();
const redis = redisConnection("producer");
redis.on("error", () => {}); // logged via enqueue failures / readiness; avoid noisy unhandled errors
const queue = createExtractionQueue(redis);

const app = await buildApp({
  db,
  storage: storageFromEnv(),
  enqueue: (id) => enqueueExtraction(queue, id, (msg, err) => app.log.warn({ err }, msg)),
  redisPing: async () => (await redis.ping()) === "PONG",
  maxUploadBytes: Number(process.env.MAX_UPLOAD_BYTES ?? 20 * 1024 * 1024),
  basicAuth: process.env.BASIC_AUTH || undefined,
  logger: { level: process.env.LOG_LEVEL ?? "info" },
});

const port = Number(process.env.PORT ?? 3001);
await app.listen({ host: "0.0.0.0", port });

async function shutdown() {
  await app.close();
  await queue.close().catch(() => {});
  redis.disconnect();
  await closeDb();
  process.exit(0);
}
process.on("SIGTERM", () => shutdown());
process.on("SIGINT", () => shutdown());
