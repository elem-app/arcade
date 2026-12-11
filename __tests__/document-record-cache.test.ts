import { parse } from "@elem-app/arc/parser";
import { toArcRef } from "@elem-app/arc/runtime";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ArcHostService } from "../src/service/arc-host.js";
import * as migrations from "../src/service/document-migrations/index.js";
import { InMemoryArcHostStore } from "../src/storage/in-memory.js";
import { probeRetention } from "../src/utils/retention-probe.js";
import { beginActivatedDriver } from "./arc-host-helpers.js";
import { deferred } from "./helpers.js";
import { createTestArcHost } from "./work-event-fixtures.js";

const hosts: ArcHostService[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(hosts.splice(0).map((host) => host.stop()));
});

async function setup(capacity = 32, shared = false) {
  const store = new InMemoryArcHostStore();
  const writes = vi.spyOn(store, "putArcDocumentRecord");
  const host = await createTestArcHost({
    store,
    documentRecordCacheSize: capacity,
    snapshotRuntimeCacheSize: 0,
  });
  hosts.push(host);
  await host.registerArcs(
    ["A", "B", "C"].map((source) => ({
      source,
      document: parse(
        `"arc"; ${shared && source !== "C" ? 'import { Main as Shared } from "C";' : ""} function Main(){ this.trigger=()=>true; $instruct("${source}"); }`,
      ),
      manifest: {
        workspaceScope: "run",
        contextIsolation: "role",
        bundle: { "guide/": "/tmp/original" },
      },
    })),
  );
  const ids = new Map(
    writes.mock.calls.map(([record]) => [record.source, record.id]),
  );
  const reads = vi.spyOn(store, "getArcDocumentRecord");
  const migrate = vi.spyOn(migrations, "migrateDocument");
  const capture = (source: string) =>
    host.captureDocumentSnapshot([toArcRef(source, "Main")]);
  return { host, store, ids, reads, migrate, capture };
}

describe("Migrated document record cache", () => {
  it("promotes resident record hits and evicts the least recently used record", async () => {
    const { host, ids, reads, migrate, capture } = await setup(2);
    for (const source of ["A", "B", "A", "C", "A", "B"]) {
      await capture(source);
      expect(probeRetention(host).caches.documentRecords).toBeLessThanOrEqual(
        2,
      );
    }
    expect(reads.mock.calls.map(([id]) => id)).toEqual([
      ids.get("A"),
      ids.get("B"),
      ids.get("C"),
      ids.get("B"),
    ]);
    expect(migrate).toHaveBeenCalledTimes(4);
    expect(probeRetention(host).transient.documentLoads).toBe(0);
  });

  it.each([0, 32])(
    "shares a pending dependency across captures with record capacity %s",
    async (capacity) => {
      const { host, store, ids, reads, migrate, capture } = await setup(
        capacity,
        true,
      );
      const entered = deferred();
      const release = deferred();
      reads.mockImplementation(async (id) => {
        if (id === ids.get("C")) {
          entered.resolve();
          await release.promise;
        }
        return InMemoryArcHostStore.prototype.getArcDocumentRecord.call(
          store,
          id,
        );
      });
      const loading = Promise.all([capture("A"), capture("B")]);
      try {
        await entered.promise;
        expect(probeRetention(host).transient.documentLoads).toBeGreaterThan(0);
        release.resolve();
        await loading;
        expect(
          reads.mock.calls.filter(([id]) => id === ids.get("C")),
        ).toHaveLength(1);
        expect(migrate).toHaveBeenCalledTimes(3);
        await capture("A");
        expect(reads).toHaveBeenCalledTimes(capacity === 0 ? 5 : 3);
        expect(migrate).toHaveBeenCalledTimes(capacity === 0 ? 5 : 3);
        expect(probeRetention(host).caches.documentRecords).toBe(
          capacity === 0 ? 0 : 3,
        );
        expect(probeRetention(host).transient.documentLoads).toBe(0);
      } finally {
        release.resolve();
        await loading;
      }
    },
  );

  it.each(["missing", "storage failure", "invalid document"] as const)(
    "releases concurrent record waiters after %s and retries",
    async (failure) => {
      const { host, store, reads, capture } = await setup();
      const entered = deferred();
      const release = deferred();
      reads.mockImplementationOnce(async (id) => {
        entered.resolve();
        await release.promise;
        if (failure === "missing") return undefined;
        if (failure === "storage failure") throw new Error("store unavailable");
        const record =
          (await InMemoryArcHostStore.prototype.getArcDocumentRecord.call(
            store,
            id,
          ))!;
        return {
          ...record,
          document: { ...record.document, unexpected: true },
        };
      });
      const loading = Promise.allSettled([capture("A"), capture("A")]);
      await entered.promise;
      release.resolve();
      expect((await loading).map((result) => result.status)).toEqual([
        "rejected",
        "rejected",
      ]);
      expect(reads).toHaveBeenCalledTimes(1);
      expect(probeRetention(host).transient.documentLoads).toBe(0);
      expect(probeRetention(host).caches.documentRecords).toBe(0);
      expect((await capture("A")).documents[0]!.source).toBe("A");
      expect(reads).toHaveBeenCalledTimes(2);
      expect(probeRetention(host).caches.documentRecords).toBe(1);
    },
  );

  it("isolates returned documents and bundles while reusing private migrated records", async () => {
    const { host, reads, migrate, capture } = await setup();
    const first = await capture("A");
    first.documents[0]!.document.roots[0]!.identifier = "Changed";
    expect(
      (await capture("A")).documents[0]!.document.roots[0]!.identifier,
    ).toBe("Main");
    const dialog = { cursor: { user: 0, self: 0 }, lastTurns: [] };
    await host.registerArcs([
      { source: "B", delete: true },
      { source: "C", delete: true },
    ]);
    const driver = await beginActivatedDriver(host, dialog);
    const workspace = await host.getRunWorkspaceContext(driver.arcRunId);
    workspace.workspaceBundle["guide/"] = "/tmp/changed";
    expect(
      (await host.getRunWorkspaceContext(driver.arcRunId)).workspaceBundle,
    ).toEqual({ "guide/": "/tmp/original" });
    expect(reads).toHaveBeenCalledTimes(1);
    expect(migrate).toHaveBeenCalledTimes(1);
  });

  it("loads replacement record IDs while reusing the old pinned revision", async () => {
    const { host, reads, migrate, capture } = await setup();
    await host.registerArcs([
      { source: "B", delete: true },
      { source: "C", delete: true },
    ]);
    const dialog = { cursor: { user: 0, self: 0 }, lastTurns: [] };
    const driver = await beginActivatedDriver(host, dialog);
    await host.registerArc(
      "A",
      parse(
        '"arc"; function Main(){ this.trigger=()=>true; $instruct("replacement"); }',
      ),
      undefined,
      { replace: true },
    );
    expect((await capture("A")).documents[0]!.document).toEqual(
      parse(
        '"arc"; function Main(){ this.trigger=()=>true; $instruct("replacement"); }',
      ),
    );
    expect(
      (await host.getRunWorkspaceContext(driver.arcRunId)).workspaceBundle,
    ).toEqual({ "guide/": "/tmp/original" });
    expect(reads).toHaveBeenCalledTimes(2);
    expect(migrate).toHaveBeenCalledTimes(2);
  });

  it("clears resident records at stop and prevents a late load from repopulating them", async () => {
    const { host, store, reads, capture } = await setup();
    await capture("A");
    const entered = deferred();
    const release = deferred();
    reads.mockImplementationOnce(async (id) => {
      entered.resolve();
      await release.promise;
      return InMemoryArcHostStore.prototype.getArcDocumentRecord.call(
        store,
        id,
      );
    });
    const loading = capture("B");
    try {
      await entered.promise;
      await host.stop();
      expect(probeRetention(host).caches.documentRecords).toBe(0);
      release.resolve();
      await loading;
      expect(probeRetention(host).caches.documentRecords).toBe(0);
      expect(probeRetention(host).transient.documentLoads).toBe(0);
    } finally {
      release.resolve();
      await loading;
    }
  });
});
