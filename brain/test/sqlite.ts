import { DatabaseSync } from "node:sqlite";
import type { Sql } from "../src/memory.ts";

/** A Durable Object's `ctx.storage.sql` over an in-memory node:sqlite database. */
export function memorySql(): Sql {
  const db = new DatabaseSync(":memory:");
  return {
    exec: (query, ...bindings) => {
      const rows = db.prepare(query).all(...bindings) as Record<string, unknown>[];
      return { toArray: () => rows };
    },
  };
}
