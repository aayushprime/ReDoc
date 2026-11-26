import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

/**
 * Blob storage for uploaded PDFs. Files are content-addressed (sha256), so
 * re-uploading identical bytes is a no-op and objects are immutable — a version
 * row can point at its blob forever without worrying about overwrites.
 *
 * Only a local-disk driver ships (a Docker volume shared by api + worker).
 * In production this interface gets an S3/GCS driver; nothing else changes.
 */
export interface BlobStorage {
  put(data: Uint8Array): Promise<{ key: string; sha256: string; size: number }>;
  get(key: string): Promise<Uint8Array>;
}

export function sha256(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

export class LocalDiskStorage implements BlobStorage {
  private readonly root: string;
  constructor(root: string) {
    this.root = resolve(root);
  }

  private pathFor(key: string): string {
    const p = resolve(this.root, key);
    if (!p.startsWith(this.root + "/")) throw new Error(`invalid storage key: ${key}`);
    return p;
  }

  async put(data: Uint8Array) {
    const digest = sha256(data);
    const key = join("pdf", digest.slice(0, 2), `${digest}.pdf`);
    const path = this.pathFor(key);
    const exists = await stat(path).then(() => true, () => false);
    if (!exists) {
      await mkdir(dirname(path), { recursive: true });
      // write-then-rename so a crash never leaves a half-written blob under the final key
      const tmp = `${path}.${randomUUID()}.tmp`;
      await writeFile(tmp, data);
      await rename(tmp, path);
    }
    return { key, sha256: digest, size: data.byteLength };
  }

  async get(key: string) {
    return new Uint8Array(await readFile(this.pathFor(key)));
  }
}

export function storageFromEnv(): BlobStorage {
  return new LocalDiskStorage(process.env.STORAGE_DIR ?? "./data/blobs");
}
