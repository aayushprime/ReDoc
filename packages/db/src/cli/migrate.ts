import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { createDb } from "../client.js";

const migrationsFolder = fileURLToPath(new URL("../../drizzle", import.meta.url));

export async function runMigrations(url?: string) {
  const h = createDb(url, { max: 1 });
  try {
    await migrate(h.db, { migrationsFolder });
  } finally {
    await h.close();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runMigrations()
    .then(() => console.log("[migrate] done"))
    .catch((err) => {
      console.error("[migrate] failed", err);
      process.exit(1);
    });
}
