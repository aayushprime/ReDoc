import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isDocumentType } from "@redoc/core";
import { storageFromEnv } from "@redoc/storage";
import { createDb } from "../client.js";
import { createDocument } from "../documents.js";

interface ManifestDoc {
  id: string;
  type: string;
  title: string;
  versions: { version: number; file: string }[];
}

/**
 * Seed version 1 of each fixture document. Idempotent (keyed on the manifest id),
 * so it runs on every `docker compose up`.
 *
 * It deliberately does NOT talk to Redis: it only writes `queued` extraction rows.
 * The worker's reconciler picks them up — the same path that recovers from a
 * lost enqueue or a Redis FLUSHALL, so the seed exercises recovery on every boot.
 */
export async function seed(fixturesDir: string) {
  const manifest: ManifestDoc[] = JSON.parse(await readFile(join(fixturesDir, "documents.json"), "utf8"));
  const storage = storageFromEnv();
  const h = createDb();
  try {
    for (const doc of manifest) {
      if (!isDocumentType(doc.type)) throw new Error(`unknown type ${doc.type} in manifest`);
      const v1 = doc.versions.find((v) => v.version === 1);
      if (!v1) continue;
      const bytes = new Uint8Array(await readFile(join(fixturesDir, v1.file)));
      const stored = await storage.put(bytes);
      const res = await createDocument(h.db, {
        type: doc.type,
        title: doc.title,
        externalId: doc.id,
        file: { storageKey: stored.key, sha256: stored.sha256, size: stored.size, filename: v1.file.split("/").pop() },
      });
      console.log(`[seed] ${doc.id}: ${res.existed ? "already present" : `created (extraction ${res.extractionId} queued)`}`);
    }
  } finally {
    await h.close();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const dir = resolve(process.env.FIXTURES_DIR ?? "../../fixtures");
  seed(dir).catch((err) => {
    console.error("[seed] failed", err);
    process.exit(1);
  });
}
