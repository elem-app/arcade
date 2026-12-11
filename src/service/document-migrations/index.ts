import { validate } from "@elem-app/arc/parser";
import type { Document } from "@elem-app/arc/types";

import { removeNewcopyAliases } from "./remove-newcopy-aliases.js";

/**
 * An idempotent transformation of the preceding migration's output.
 * Each migration checks its own applicability and preserves unrelated data.
 * The runner owns the detached input; migrations may mutate it or replace it.
 */
export type DocumentMigration = (document: unknown) => unknown;

// Release-owned enablement: remove an entry to disable that migration.
const documentMigrations: readonly DocumentMigration[] = [removeNewcopyAliases];

/** Clone, migrate in order, and validate a persisted document without writing it. */
export function migrateDocument(
  document: unknown,
  migrations: readonly DocumentMigration[] = documentMigrations,
): Document {
  let candidate = structuredClone(document);
  for (const migrate of migrations) candidate = migrate(candidate);
  // Arc's validator checks unknown structure before document-local semantics.
  const current = candidate as Document;
  const issues = validate(current);
  if (issues.length > 0) {
    throw new Error(
      `Invalid persisted Arc document:\n${issues.map((issue) => `${issue.code}: ${issue.message}`).join("\n")}`,
    );
  }
  return current;
}
