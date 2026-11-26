import multipart from "@fastify/multipart";
import {
  documentQuerySchema,
  listDocumentsQuerySchema,
  reviewQueueQuerySchema,
  reviewRequestSchema,
  uploadFieldsSchema,
  type ApiErrorDto,
} from "@redoc/contracts";
import { looksLikePdf } from "@redoc/core";
import {
  ConflictError,
  NotFoundError,
  ValidationError,
  addVersion,
  createDocument,
  getDocumentDetail,
  getProgress,
  getReviewQueue,
  listAttempts,
  listDocumentsPage,
  requestRetry,
  reviewValue,
  type Db,
} from "@redoc/db";
import type { BlobStorage } from "@redoc/storage";
import { and, eq } from "drizzle-orm";
import { schema } from "@redoc/db";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { timingSafeEqual } from "node:crypto";
import { z, ZodError } from "zod";

export interface AppDeps {
  db: Db;
  storage: BlobStorage;
  /** Fire-and-forget enqueue; must never throw (the reconciler covers failures). */
  enqueue: (extractionId: string) => Promise<unknown>;
  /** Optional readiness probe for Redis. */
  redisPing?: () => Promise<boolean>;
  maxUploadBytes?: number;
  /** "user:pass" to require HTTP basic auth (for a public deployment). */
  basicAuth?: string;
  logger?: boolean | object;
}

const uuidParam = z.object({ id: z.uuid() });
const versionParam = z.object({ id: z.uuid(), versionNo: z.coerce.number().int().positive() });

class HttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const maxUploadBytes = deps.maxUploadBytes ?? 20 * 1024 * 1024;
  const app = Fastify({ logger: deps.logger ?? false, bodyLimit: 1024 * 1024 });

  await app.register(multipart, { limits: { fileSize: maxUploadBytes, files: 1, fields: 10 } });

  if (deps.basicAuth) {
    const expected = Buffer.from(`Basic ${Buffer.from(deps.basicAuth).toString("base64")}`);
    app.addHook("onRequest", async (req, reply) => {
      if (req.url === "/health") return;
      const got = Buffer.from(req.headers.authorization ?? "");
      if (got.length !== expected.length || !timingSafeEqual(got, expected)) {
        reply.header("www-authenticate", 'Basic realm="redoc"');
        throw new HttpError(401, "unauthorized", "authentication required");
      }
    });
  }

  app.setErrorHandler((err, req, reply) => {
    const send = (status: number, body: ApiErrorDto) => reply.status(status).send(body);
    if (err instanceof HttpError) return send(err.status, { error: err.code, message: err.message });
    if (err instanceof ZodError) return send(400, { error: "validation_error", message: "invalid request", details: err.issues });
    if (err instanceof ValidationError) return send(400, { error: "validation_error", message: err.message });
    if (err instanceof NotFoundError) return send(404, { error: "not_found", message: err.message });
    if (err instanceof ConflictError) return send(409, { error: "conflict", message: err.message });
    const e = err as { code?: string; statusCode?: number; message?: string };
    if (e.code === "FST_REQ_FILE_TOO_LARGE") return send(413, { error: "file_too_large", message: `max upload size is ${maxUploadBytes} bytes` });
    if (e.statusCode && e.statusCode < 500) return send(e.statusCode, { error: "bad_request", message: e.message ?? "bad request" });
    req.log.error({ err }, "unhandled error");
    return send(500, { error: "internal_error", message: "internal error" });
  });

  app.setNotFoundHandler((req, reply) => {
    // Log who is calling unknown routes (stray dev tools hitting the port show up here).
    req.log.warn(
      { method: req.method, url: req.url, origin: req.headers.origin, userAgent: req.headers["user-agent"], upgrade: req.headers.upgrade },
      "route not found",
    );
    const body: ApiErrorDto = { error: "not_found", message: `no route ${req.method} ${req.url.split("?")[0]}` };
    return reply.status(404).send(body);
  });

  const reviewer = (req: FastifyRequest) => {
    const h = req.headers["x-reviewer"];
    const name = (Array.isArray(h) ? h[0] : h)?.trim().slice(0, 100);
    return name || "anonymous";
  };

  /** Read a multipart upload: one PDF file plus simple fields, fully buffered (bounded by maxUploadBytes). */
  async function readUpload(req: FastifyRequest) {
    if (!req.isMultipart()) throw new HttpError(415, "unsupported_media_type", "expected multipart/form-data");
    const fields: Record<string, string> = {};
    let file: { data: Buffer; filename: string } | undefined;
    for await (const part of req.parts()) {
      if (part.type === "file") {
        if (part.fieldname !== "file") {
          await part.toBuffer();
          continue;
        }
        file = { data: await part.toBuffer(), filename: part.filename };
      } else {
        fields[part.fieldname] = String(part.value);
      }
    }
    if (!file) throw new HttpError(400, "file_required", 'multipart field "file" is required');
    if (!looksLikePdf(file.data)) throw new HttpError(415, "not_a_pdf", "file is not a PDF");
    const stored = await deps.storage.put(new Uint8Array(file.data));
    return {
      fields,
      file: { storageKey: stored.key, sha256: stored.sha256, size: stored.size, filename: file.filename },
    };
  }

  app.get("/health", async () => ({ ok: true }));

  app.get("/ready", async (_req, reply) => {
    const dbOk = await deps.db.execute("select 1").then(() => true, () => false);
    const redisOk = deps.redisPing ? await deps.redisPing().catch(() => false) : null;
    // Redis is not required to accept uploads (the reconciler enqueues later), so only the DB gates readiness.
    return reply.status(dbOk ? 200 : 503).send({ db: dbOk, redis: redisOk });
  });

  app.get("/documents", async (req) => listDocumentsPage(deps.db, listDocumentsQuerySchema.parse(req.query)));

  app.get("/review-queue", async (req) => getReviewQueue(deps.db, reviewQueueQuerySchema.parse(req.query).current));

  app.post("/documents", async (req, reply) => {
    const { fields, file } = await readUpload(req);
    const parsed = uploadFieldsSchema.parse({ type: fields.type, title: fields.title || undefined });
    const title = parsed.title ?? (file.filename.replace(/\.pdf$/i, "").trim() || "Untitled document");
    const created = await createDocument(deps.db, { type: parsed.type, title, file });
    void deps.enqueue(created.extractionId); // after commit; never awaited by the client
    const detail = await getDocumentDetail(deps.db, created.documentId);
    return reply.status(202).header("location", `/documents/${created.documentId}`).send(detail);
  });

  app.post("/documents/:id/versions", async (req, reply) => {
    const { id } = uuidParam.parse(req.params);
    const { file } = await readUpload(req);
    const created = await addVersion(deps.db, id, file);
    void deps.enqueue(created.extractionId);
    const detail = await getDocumentDetail(deps.db, id);
    return reply.status(202).send({ ...detail, supersededExtractions: created.supersededExtractionIds.length });
  });

  app.get("/documents/:id", async (req) => {
    const { id } = uuidParam.parse(req.params);
    const { version } = documentQuerySchema.parse(req.query);
    return getDocumentDetail(deps.db, id, version);
  });

  app.get("/documents/:id/progress", async (req) => {
    const { id } = uuidParam.parse(req.params);
    return getProgress(deps.db, id);
  });

  app.post("/documents/:id/retry", async (req, reply) => {
    const { id } = uuidParam.parse(req.params);
    const { extraction, requeued } = await requestRetry(deps.db, id);
    if (requeued) void deps.enqueue(extraction.id);
    return reply.status(202).send({ requeued, status: extraction.status });
  });

  app.get("/documents/:id/versions/:versionNo/attempts", async (req) => {
    const { id, versionNo } = versionParam.parse(req.params);
    return { attempts: await listAttempts(deps.db, id, versionNo) };
  });

  app.get("/documents/:id/versions/:versionNo/file", async (req, reply) => {
    const { id, versionNo } = versionParam.parse(req.params);
    const [v] = await deps.db
      .select({ key: schema.documentVersions.storageKey, name: schema.documentVersions.originalFilename })
      .from(schema.documentVersions)
      .where(and(eq(schema.documentVersions.documentId, id), eq(schema.documentVersions.versionNo, versionNo)));
    if (!v) throw new NotFoundError("version not found");
    const data = await deps.storage.get(v.key);
    return reply
      .header("content-type", "application/pdf")
      .header("content-disposition", `inline; filename="${(v.name ?? "document.pdf").replace(/"/g, "")}"`)
      .send(Buffer.from(data));
  });

  app.post("/values/:id/review", async (req) => {
    const { id } = uuidParam.parse(req.params);
    const body = reviewRequestSchema.parse(req.body);
    const row = await reviewValue(deps.db, id, { ...body, reviewer: reviewer(req) });
    return { review: row };
  });

  return app;
}
