import { parse } from "@elem-app/arc/parser";
import { describe, expect, it } from "vitest";

import {
  migrateDocument,
  type DocumentMigration,
} from "../src/service/document-migrations/index.js";
import { removeNewcopyAliases } from "../src/service/document-migrations/remove-newcopy-aliases.js";

function document() {
  return parse(`"arc"; function Main() {
    this.hostParams = { newcopyAliases: "authored value" };
    $enter(newcopy(Child));
    function Child() { $instruct("work"); }
  }`);
}

function oldDocument() {
  const current = document();
  const root = current.roots[0]!;
  return {
    ...current,
    roots: [
      {
        ...root,
        newcopyAliases: [
          { identifier: "Child#body/0", target: "Child", imported: false },
        ],
        children: root.children.map((child) => ({
          ...child,
          newcopyAliases: [],
        })),
      },
    ],
  };
}

describe("Persisted document migrations", () => {
  it("migrates only obsolete node fields and isolates repeated results from the stored document", () => {
    const old = oldDocument();
    const before = structuredClone(old);
    const migrated = migrateDocument(old);
    expect(migrated).toEqual(document());
    expect(migrated.roots[0]!.hostParams).toEqual({
      newcopyAliases: "authored value",
    });
    expect(migrateDocument(migrated)).toEqual(migrated);
    migrated.roots[0]!.children[0]!.identifier = "changed";
    expect(old).toEqual(before);
  });

  it("validates current documents with migrations disabled and rejects obsolete fields", () => {
    const current = document();
    const migrated = migrateDocument(current, []);
    expect(migrated).toEqual(current);
    expect(migrated).not.toBe(current);
    expect(() => migrateDocument(oldDocument(), [])).toThrow(
      /newcopyAliases.*unsupported field/,
    );
  });

  it("passes replacement results through independently applicable ordered migrations", () => {
    const current = document();
    const unwrapV1: DocumentMigration = (input) => {
      const value = input as { version?: number; document?: unknown };
      return value?.version === 1
        ? { version: 2, document: value.document }
        : input;
    };
    const unwrapV2: DocumentMigration = (input) => {
      const value = input as { version?: number; document?: unknown };
      return value?.version === 2 ? value.document : input;
    };
    const migrations = [unwrapV1, unwrapV2, removeNewcopyAliases];
    expect(
      migrateDocument({ version: 1, document: oldDocument() }, migrations),
    ).toEqual(current);
    expect(
      migrateDocument(
        { version: 2, document: oldDocument() },
        migrations.slice(1),
      ),
    ).toEqual(current);
    expect(() =>
      migrateDocument(
        { version: 1, document: oldDocument() },
        migrations.slice(1),
      ),
    ).toThrow();
    expect(() =>
      migrateDocument({ version: 1, document: oldDocument() }, [
        unwrapV2,
        unwrapV1,
        removeNewcopyAliases,
      ]),
    ).toThrow();
  });

  it.each([
    [
      "unknown field",
      (value: ReturnType<typeof oldDocument>) => ({
        ...value,
        unexpected: true,
      }),
    ],
    ["missing roots", () => ({ imports: [], hostModules: [] })],
    ["malformed root", () => ({ imports: [], hostModules: [], roots: [null] })],
    [
      "malformed children",
      (value: ReturnType<typeof oldDocument>) => ({
        ...value,
        roots: [{ ...value.roots[0], children: {} }],
      }),
    ],
    [
      "unknown statement",
      (value: ReturnType<typeof oldDocument>) => ({
        ...value,
        roots: [
          {
            ...value.roots[0],
            statements: [{ kind: "unknown", id: "body/0" }],
          },
        ],
      }),
    ],
  ] as const)(
    "preserves validation failure for %s after migration",
    (_name, corrupt) => {
      expect(() => migrateDocument(corrupt(oldDocument()))).toThrow(
        /Invalid persisted Arc document/,
      );
    },
  );
});
