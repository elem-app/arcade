import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parse } from "@elem-app/arc/parser";
import { toArcRef, toNodeRef, type ArcTraversalSet } from "@elem-app/arc/runtime";
import type { Document } from "@elem-app/arc/types";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ArcHostService } from "../src/service/arc-host.js";
import * as migrations from "../src/service/document-migrations/index.js";
import { arcRunKey, type ArcHostStore } from "../src/storage/base.js";
import { InMemoryArcHostStore } from "../src/storage/in-memory.js";
import { JsonFileArcHostStore } from "../src/storage/json-file.js";
import type { ArcDocumentRecord } from "../src/types/host.js";
import { taskId } from "../src/types/task.js";
import {
  beginDriver,
  expectSoleDriver,
  expectSoleHandshake,
  projectorFor,
} from "./arc-host-helpers.js";
import fixture from "./fixtures/document-migrations/node-owned-newcopy-aliases.json";
import { ALICE_OWNER } from "./helpers.js";
import { createTestArcHost } from "./work-event-fixtures.js";

const hosts: ArcHostService[] = [];
const directories: string[] = [];
const ref = toArcRef("main", "Main");
const projectDialog = projectorFor(fixture.dialog);

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(hosts.splice(0).map((host) => host.stop()));
  await Promise.all(
    directories
      .splice(0)
      .map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function hostFor(store: ArcHostStore) {
  const host = await createTestArcHost({ store });
  hosts.push(host);
  return host;
}

async function registerCurrent(host: ArcHostService, changed = false) {
  await host.registerArcs(
    fixture.documents.map(({ source, text }) => ({
      source,
      document: parse(
        changed ? text.replace("local work", "different work") : text,
      ),
    })),
  );
}

async function seedHistoricalRun(store: ArcHostStore, caseName = "local") {
  const first = await hostFor(store);
  await registerCurrent(first);
  const step = expectSoleDriver(
    await first.begin({
      principal: ALICE_OWNER,
      arcRefs: [ref],
      projectDialog,
    }),
  );
  const state = (await store.getState(arcRunKey(step.arcRunId)))!;
  const snapshot = (await store.getArcDocumentSnapshot(state.snapshotId))!;
  const records: ArcDocumentRecord[] = [];
  for (const id of snapshot.documents) {
    const record = (await store.getArcDocumentRecord(id))!;
    const historical = fixture.documents.find(
      (item) => item.source === record.source,
    )!;
    const old = {
      ...record,
      document: structuredClone(historical.document) as unknown as Document,
    };
    await store.putArcDocumentRecord(old);
    records.push(old);
  }
  const historical = fixture.cases.find((item) => item.name === caseName)!;
  const saved = {
    ...state,
    traversals: structuredClone(historical.traversals) as ArcTraversalSet,
  };
  await store.putState(arcRunKey(state.arcRunId), saved);
  await first.stop();
  return { state: saved, snapshot, records, historical };
}

describe("Arc host document migration", () => {
  it.each([
    ["memory", "local"],
    ["memory", "imported"],
    ["json", "local"],
    ["json", "imported"],
  ] as const)(
    "reconstructs persisted node-owned copy aliases in %s storage at the %s copy frontier without rewriting documents",
    async (storage, caseName) => {
      let store: ArcHostStore = new InMemoryArcHostStore();
      let directory: string | undefined;
      if (storage === "json") {
        directory = await mkdtemp(join(tmpdir(), "arcade-migration-"));
        directories.push(directory);
        store = new JsonFileArcHostStore({ dir: directory });
      }
      const { state, snapshot, records, historical } = await seedHistoricalRun(
        store,
        caseName,
      );
      if (directory) store = new JsonFileArcHostStore({ dir: directory });
      const reader = await hostFor(store);
      const write = vi.spyOn(store, "putArcDocumentRecord");
      const copy = caseName === "local" ? "Local#body/0" : "Helper#body/1";
      expect(
        await reader.nodeInfoForRef(
          toNodeRef("main", ["Main", copy]),
          state.arcRunId,
        ),
      ).toMatchObject({ name: caseName === "local" ? "Local" : "Helper" });
      let driver = await beginDriver(reader, state.arcRunId, fixture.dialog);
      expect(driver.frontier.briefs.instructions).toEqual(
        historical.instructions,
      );
      const expected =
        caseName === "local"
          ? ["local work", "imported work", "leaf work"]
          : ["imported work", "leaf work"];
      for (const text of expected) {
        const task = driver.frontier.tasks.find(
          (item) => item.kind === "instruction",
        )!;
        expect(task).toMatchObject({ texts: [text] });
        driver = (
          await driver.advance({
            dialog: fixture.dialog,
            input: {
              reports: [],
              instructionCoverage: { [taskId(task)]: "applied" },
            },
          })
        ).driver;
      }
      expect(driver.frontier.status).toBe("completed");
      expect(write).not.toHaveBeenCalled();
      expect(await store.getArcDocumentSnapshot(snapshot.id)).toEqual(snapshot);
      for (const record of records)
        expect(await store.getArcDocumentRecord(record.id)).toEqual(record);
      expect(await store.getState(arcRunKey(state.arcRunId))).toMatchObject({
        snapshotId: snapshot.id,
        arcRunId: state.arcRunId,
        lifecycle: "completed",
      });
    },
  );

  it("joins a historical snapshot after registering the same current documents", async () => {
    const store = new InMemoryArcHostStore();
    const { state } = await seedHistoricalRun(store);
    const reader = await hostFor(store);
    await registerCurrent(reader);
    const choice = expectSoleHandshake(
      await reader.begin({
        principal: ALICE_OWNER,
        arcRefs: [ref],
        projectDialog,
      }),
    );
    expect(choice.requirement).toMatchObject({
      kind: "run-choice",
      candidates: [expect.objectContaining({ arcRunId: state.arcRunId })],
    });
    const before = await store.getState(arcRunKey(state.arcRunId));
    expect(
      await reader.resolveHandshake(
        choice.handshakeId,
        { runChoice: { action: "join", arcRunId: state.arcRunId } },
        { projectDialog },
      ),
    ).toMatchObject({ status: "joined", arcRunId: state.arcRunId });
    expect(await store.getState(arcRunKey(state.arcRunId))).toEqual(before);
    const reads = vi.spyOn(store, "getArcDocumentRecord");
    const migrate = vi.spyOn(migrations, "migrateDocument");
    const repeated = expectSoleHandshake(
      await reader.begin({
        principal: ALICE_OWNER,
        arcRefs: [ref],
        projectDialog,
      }),
    );
    expect(repeated.requirement).toMatchObject({
      kind: "run-choice",
      candidates: [expect.objectContaining({ arcRunId: state.arcRunId })],
    });
    expect(reads).not.toHaveBeenCalled();
    expect(migrate).not.toHaveBeenCalled();
  });

  it("keeps a changed current definition distinct from a migrated active snapshot", async () => {
    const store = new InMemoryArcHostStore();
    const { state } = await seedHistoricalRun(store);
    const reader = await hostFor(store);
    await registerCurrent(reader, true);
    const fresh = expectSoleDriver(
      await reader.begin({
        principal: ALICE_OWNER,
        arcRefs: [ref],
        projectDialog,
      }),
    );
    expect(fresh.arcRunId).not.toBe(state.arcRunId);
    expect(fresh.frontier.tasks).toContainEqual(
      expect.objectContaining({ texts: ["different work"] }),
    );
  });

  it("captures migrated persisted definitions without mutating store-owned records", async () => {
    const store = new InMemoryArcHostStore();
    const host = await hostFor(store);
    await registerCurrent(host);
    const read = store.getArcDocumentRecord.bind(store);
    const shared = new Map<string, ArcDocumentRecord>();
    vi.spyOn(store, "getArcDocumentRecord").mockImplementation(async (id) => {
      if (!shared.has(id)) {
        const record = (await read(id))!;
        const historical = fixture.documents.find(
          (item) => item.source === record.source,
        )!;
        shared.set(id, {
          ...record,
          document: structuredClone(historical.document) as unknown as Document,
        });
      }
      return shared.get(id);
    });
    const snapshot = await host.captureDocumentSnapshot([ref]);
    for (const { source, document } of snapshot.documents) {
      expect(document).toEqual(
        parse(fixture.documents.find((item) => item.source === source)!.text),
      );
    }
    expect(
      [...shared.values()].every(
        (record) => "newcopyAliases" in record.document.roots[0]!,
      ),
    ).toBe(true);
  });

  it("reports record context for invalid migrated data and retries after a corrected read", async () => {
    const store = new InMemoryArcHostStore();
    const { state, records } = await seedHistoricalRun(store);
    const record = records.find((item) => item.source === "main")!;
    await store.putArcDocumentRecord({
      ...record,
      document: { ...record.document, unexpected: true } as Document,
    });
    const reader = await hostFor(store);
    await expect(
      beginDriver(reader, state.arcRunId, fixture.dialog),
    ).rejects.toThrow(
      new RegExp(`${record.id}.*main.*INVALID_DOCUMENT_SHAPE`, "s"),
    );
    await store.putArcDocumentRecord(record);
    expect(
      (await beginDriver(reader, state.arcRunId, fixture.dialog)).frontier
        .status,
    ).toBe("ready");
  });

  it("uses the enabled migration list when rebuilding a historical run", async () => {
    const store = new InMemoryArcHostStore();
    const { state } = await seedHistoricalRun(store);
    const migrate = migrations.migrateDocument;
    vi.spyOn(migrations, "migrateDocument").mockImplementation((document) =>
      migrate(document, []),
    );
    const reader = await hostFor(store);
    await expect(
      beginDriver(reader, state.arcRunId, fixture.dialog),
    ).rejects.toThrow(/newcopyAliases.*unsupported field/);
    vi.restoreAllMocks();
    expect(
      (await beginDriver(reader, state.arcRunId, fixture.dialog)).frontier
        .status,
    ).toBe("ready");
  });
});
