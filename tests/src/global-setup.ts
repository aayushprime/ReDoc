import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { RedisContainer, type StartedRedisContainer } from "@testcontainers/redis";
import { runMigrations } from "@redoc/db/migrate";
import type { TestProject } from "vitest/node";

let pg: StartedPostgreSqlContainer | undefined;
let redis: StartedRedisContainer | undefined;

export async function setup(project: TestProject) {
  [pg, redis] = await Promise.all([new PostgreSqlContainer("postgres:17-alpine").start(), new RedisContainer("redis:7.4-alpine").start()]);
  await runMigrations(pg.getConnectionUri());
  project.provide("pgUrl", pg.getConnectionUri());
  project.provide("redisUrl", redis.getConnectionUrl());
}

export async function teardown() {
  await Promise.all([pg?.stop(), redis?.stop()]);
}

declare module "vitest" {
  export interface ProvidedContext {
    pgUrl: string;
    redisUrl: string;
  }
}
