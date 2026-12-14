/**
 * The configuration of a run outside Cloudflare (`next dev`, `next start`,
 * the tests): `process.env`, with the limits kept in an in-memory SQLite
 * database made from the same migration as the Worker's D1. It lasts as
 * long as the process, which is enough to try the flow on one machine and
 * not a way to host it. The Worker never loads this file: Cloudflare hands
 * it its bindings.
 */
import type { DatabaseSync, SQLInputValue } from "node:sqlite";

import type { D1, Env } from "./env.ts";

/** D1's few methods over SQLite. `raw` is the database itself, for a test to look into. */
export function memoryDb(): { db: D1; raw: DatabaseSync } | null {
  try {
    // Asked of the runtime, not imported: a bundler has nothing to resolve.
    const sqlite = process.getBuiltinModule("node:sqlite");
    const { readFileSync } = process.getBuiltinModule("node:fs");
    const raw = new sqlite.DatabaseSync(":memory:");
    raw.exec(readFileSync(`${process.cwd()}/worker/migrations/0001_init.sql`, "utf8"));
    const db: D1 = {
      prepare: (sql) => ({
        bind: (...values) => ({
          first: async <T>() => (raw.prepare(sql).get(...(values as SQLInputValue[])) ?? null) as T | null,
          all: async <T>() => ({ results: raw.prepare(sql).all(...(values as SQLInputValue[])) as T[] }),
          run: async () => raw.prepare(sql).run(...(values as SQLInputValue[])),
        }),
      }),
    };
    return { db, raw };
  } catch {
    return null;
  }
}

const SLOT = Symbol.for("buffer.local.limits");

/** `process.env` and one database for the life of the process. Without SQLite the relayer and the faucet answer 503. */
export function local(): Env {
  const kept = globalThis as { [SLOT]?: D1 | null };
  if (kept[SLOT] === undefined) kept[SLOT] = memoryDb()?.db ?? null;
  return { ...(process.env as unknown as Env), DB: kept[SLOT] ?? undefined };
}
