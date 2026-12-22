import { DatabaseSync } from "node:sqlite";
import type { Sql } from "../src/memory.ts";

/** A Durable Object's `ctx.storage.sql` over an in-memory node:sqlite database. */
export function memorySql(): Sql {
  const db = new DatabaseSync(":memory:");
  return {
    exec: (query, ...bindings) => {
      if (/^\s*(?:DELETE|UPDATE|INSERT)\b[^]*\bLIKE\b/.test(query) && bindings.some((one) => typeof one === "string" && one.includes("%") && Buffer.byteLength(one) > 50)) {
        throw new Error("LIKE or GLOB pattern too complex: a Durable Object allows 50 bytes");
      }
      const rows = db.prepare(query).all(...bindings) as Record<string, unknown>[];
      return { toArray: () => rows };
    },
  };
}
