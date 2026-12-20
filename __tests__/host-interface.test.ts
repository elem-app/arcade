import { parse } from "@elem-app/arc/parser";
import { Runtime, toNodeRef } from "@elem-app/arc/runtime";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { modelReportContract } from "../src/service/semantic-schema.js";
import {
  InMemoryArcHostStore,
  JsonFileArcHostStore,
  arcRunKey,
  probeRetention,
  taskId,
  type ArcRunId,
  type Dialog,
} from "../src/testing.js";
import type { HostCall } from "../src/types/host-module.js";
import {
  StepDriver,
  advanceView,
  beginActivatedDriver,
  beginActivatedView,
  expectSoleDriver,
  expectSoleTrigger,
  observeSnapshotReads,
} from "./arc-host-helpers.js";
import {
  ALICE_OWNER,
  GROUPED_OBSERVE_SOURCE,
  HOST_MODULE_DECLARATIONS,
  INVALID_INSTRUCTION_SOURCE,
  OBSERVE_SOURCE,
  STRUCT_OBSERVE_SOURCE,
  WATCH_SOURCE,
  deferred,
  hostModule,
  makeArcHost,
  makeArcHostWithSource,
} from "./helpers.js";
import {
  createTestArcHost,
  historyFor,
  moduleHubFor,
  uponPublication,
  userMessage,
  workEventsFor,
} from "./work-event-fixtures.js";

const snapshotDialog: Dialog = { cursor: { user: 0, self: 0 }, lastTurns: [] };
const snapshotManifest = {
  workspaceScope: "run" as const,
  contextIsolation: "role" as const,
  bundle: { "guide/": "/tmp/snapshot-root" },
};

async function snapshotReadFixture(
  store:
    | InMemoryArcHostStore
    | JsonFileArcHostStore = new InMemoryArcHostStore(),
) {
  const host = await createTestArcHost({ store, documentRecordCacheSize: 0 });
  await host.registerArcs([
    {
      source: "root",
      document: parse(
        '"arc"; import { Work } from "imported"; function Main() { this.trigger = () => true; $enter(Work); }',
      ),
      manifest: snapshotManifest,
    },
    {
      source: "imported",
      document: parse(
        '"arc"; function Work() { this.description = "Pinned work"; $instruct("Work"); }',
      ),
      manifest: {
        ...snapshotManifest,
        bundle: { "guide/": "/tmp/snapshot-imported" },
      },
    },
  ]);
  const driver = await beginActivatedDriver(host, snapshotDialog);
  const reads = observeSnapshotReads(store);
  const ref = toNodeRef("imported", ["Work"]);
  return { store, host, driver, reads, ref };
}

describe("Snapshot read caching", () => {
  it.each(["single root", "ambiguous roots"] as const)(
    "reuses warm live trigger snapshot reads with %s",
    async (roots) => {
      const store = new InMemoryArcHostStore();
      const host = await createTestArcHost({
        store,
        documentRecordCacheSize: 0,
      });
      await host.registerArc(
        "trigger-cache",
        parse(`"arc";
function Main() { this.description = "Captured trigger"; this.trigger = () => judge("Start?"); }
${roots === "ambiguous roots" ? 'function Other() { this.trigger = () => judge("Other?"); }' : ""}`),
        snapshotManifest,
      );
      try {
        const probe = expectSoleTrigger(
          await host.begin({
            principal: ALICE_OWNER,
            message: userMessage(snapshotDialog),
          }),
        );
        const ref = toNodeRef("trigger-cache", ["Main"]);
        await host.getRunWorkspaceContext(probe.arcRunId);
        await host.nodeInfoForRef(ref, probe.arcRunId);
        await host.registerArc(
          "trigger-cache",
          parse(
            '"arc"; function Main() { this.description = "Latest trigger"; }',
          ),
          snapshotManifest,
          { replace: true },
        );
        const reads = observeSnapshotReads(store);
        for (let i = 0; i < 2; i++) {
          expect(
            (await host.getRunWorkspaceContext(probe.arcRunId)).workspaceBundle,
          ).toEqual(roots === "single root" ? snapshotManifest.bundle : {});
          expect(
            (await host.nodeInfoForRef(ref, probe.arcRunId)).description,
          ).toBe("Captured trigger");
        }
        expect(reads.counts()).toEqual({ state: 0, snapshot: 0, record: 0 });
        expect((await host.nodeInfoForRef(ref)).description).toBe(
          "Latest trigger",
        );
        await expect(host.nodeInfoForRef(ref, "unknown-probe")).rejects.toThrow(
          "Unknown Arc run",
        );
        await expect(
          host.nodeInfoForRef(
            toNodeRef("trigger-cache", ["Absent"]),
            probe.arcRunId,
          ),
        ).rejects.toThrow("snapshot has no node");
      } finally {
        await host.stop();
      }
    },
  );

  it.each(["snapshot", "record"] as const)(
    "shares concurrent snapshot data while the %s read is pending",
    async (boundary) => {
      const { host, store, driver, reads, ref } = await snapshotReadFixture();
      await host.stop();
      const restarted = await createTestArcHost({
        store,
        documentRecordCacheSize: 0,
      });
      const entered = deferred();
      const release = deferred();
      if (boundary === "snapshot") {
        reads.snapshot.mockImplementationOnce(async (id) => {
          entered.resolve();
          await release.promise;
          return InMemoryArcHostStore.prototype.getArcDocumentSnapshot.call(
            store,
            id,
          );
        });
      } else {
        reads.record.mockImplementationOnce(async (id) => {
          entered.resolve();
          await release.promise;
          return InMemoryArcHostStore.prototype.getArcDocumentRecord.call(
            store,
            id,
          );
        });
      }
      reads.reset();
      const loading = Promise.all([
        restarted.getRunWorkspaceContext(driver.arcRunId),
        restarted.nodeInfoForRef(ref, driver.arcRunId),
        restarted.nodeInfoForRef(ref, driver.arcRunId),
      ]);
      try {
        await entered.promise;
        expect(reads.snapshot).toHaveBeenCalledTimes(1);
        release.resolve();
        const [workspace, node, otherNode] = await loading;
        expect(workspace.workspaceBundle).toEqual(snapshotManifest.bundle);
        expect(node).toEqual({ name: "Work", description: "Pinned work" });
        expect(otherNode).toEqual(node);
        expect(reads.counts()).toEqual({ state: 3, snapshot: 1, record: 2 });
      } finally {
        release.resolve();
        await loading;
        await restarted.stop();
      }
    },
  );

  it("loads independent snapshot identities while another load is held", async () => {
    const { host, store, driver, reads } = await snapshotReadFixture();
    const second = await beginActivatedDriver(host, snapshotDialog, {
      principal: "second",
    });
    const firstState = await store.getState(arcRunKey(driver.arcRunId));
    await host.stop();
    const restarted = await createTestArcHost({
      store,
      documentRecordCacheSize: 0,
    });
    const entered = deferred();
    const release = deferred();
    reads.snapshot.mockImplementation(async (id) => {
      if (id === firstState!.snapshotId) {
        entered.resolve();
        await release.promise;
      }
      return InMemoryArcHostStore.prototype.getArcDocumentSnapshot.call(
        store,
        id,
      );
    });
    reads.reset();
    const first = restarted.getRunWorkspaceContext(driver.arcRunId);
    try {
      await entered.promise;
      expect(
        (await restarted.getRunWorkspaceContext(second.arcRunId))
          .workspaceBundle,
      ).toEqual(snapshotManifest.bundle);
      expect(reads.snapshot).toHaveBeenCalledTimes(2);
      release.resolve();
      expect((await first).workspaceBundle).toEqual(snapshotManifest.bundle);
    } finally {
      release.resolve();
      await first;
      await restarted.stop();
    }
  });

  it.each(["read failure", "missing record", "invalid manifest"] as const)(
    "rejects all snapshot waiters after %s and retries the whole load",
    async (failure) => {
      const { host, store, driver, reads, ref } = await snapshotReadFixture();
      await host.stop();
      const restarted = await createTestArcHost({
        store,
        documentRecordCacheSize: 0,
      });
      const entered = deferred();
      const release = deferred();
      reads.record.mockImplementation(async (id) => {
        const record =
          await InMemoryArcHostStore.prototype.getArcDocumentRecord.call(
            store,
            id,
          );
        if (record?.source === "imported") {
          entered.resolve();
          await release.promise;
          if (failure === "read failure") throw new Error("Read failed");
          if (failure === "missing record") return undefined;
          return {
            ...record,
            manifest: { ...record.manifest, bundle: { guide: "relative" } },
          };
        }
        return record;
      });
      reads.reset();
      const loading = Promise.allSettled([
        restarted.getRunWorkspaceContext(driver.arcRunId),
        restarted.nodeInfoForRef(ref, driver.arcRunId),
      ]);
      try {
        await entered.promise;
        expect(reads.record).toHaveBeenCalledTimes(2);
        release.resolve();
        const results = await loading;
        const message =
          failure === "read failure"
            ? /Read failed/
            : failure === "missing record"
              ? /record not found/
              : /Invalid Arc manifest/;
        for (const result of results) {
          expect(result.status).toBe("rejected");
          if (result.status === "rejected")
            expect(result.reason.message).toMatch(message);
        }
        reads.record.mockImplementation((id) =>
          InMemoryArcHostStore.prototype.getArcDocumentRecord.call(store, id),
        );
        reads.reset();
        await restarted.getRunWorkspaceContext(driver.arcRunId);
        expect(
          (await restarted.nodeInfoForRef(ref, driver.arcRunId)).description,
        ).toBe("Pinned work");
        expect(reads.counts()).toEqual({ state: 2, snapshot: 1, record: 2 });
      } finally {
        release.resolve();
        await loading;
        await restarted.stop();
      }
    },
  );

  it("retries missing snapshots and rejects a source absent from a complete snapshot", async () => {
    const { host, store, driver, reads, ref } = await snapshotReadFixture();
    await host.stop();
    const restarted = await createTestArcHost({
      store,
      documentRecordCacheSize: 0,
    });
    try {
      reads.snapshot.mockResolvedValueOnce(undefined);
      await expect(
        restarted.nodeInfoForRef(ref, driver.arcRunId),
      ).rejects.toThrow("snapshot not found");
      await expect(
        restarted.nodeInfoForRef(ref, driver.arcRunId),
      ).resolves.toHaveProperty("name", "Work");
      const state = (await store.getState(arcRunKey(driver.arcRunId)))!;
      await store.putState(arcRunKey(driver.arcRunId), {
        ...state,
        arcRef: "arc:absent:Main",
      });
      await expect(
        restarted.getRunWorkspaceContext(driver.arcRunId),
      ).rejects.toThrow("has no document for source absent");
    } finally {
      await restarted.stop();
    }
  });

  it.each(["data", "runtime"] as const)(
    "promotes snapshot data on a %s hit before LRU eviction",
    async (hit) => {
      const { host, store, driver, reads, ref } = await snapshotReadFixture();
      const second = await beginActivatedDriver(host, snapshotDialog, {
        principal: "second",
      });
      const third = await beginActivatedDriver(host, snapshotDialog, {
        principal: "third",
      });
      await host.stop();
      const restarted = await createTestArcHost({
        store,
        documentRecordCacheSize: 0,
        snapshotRuntimeCacheSize: 2,
      });
      try {
        await restarted.nodeInfoForRef(ref, driver.arcRunId);
        await restarted.nodeInfoForRef(ref, second.arcRunId);
        if (hit === "data")
          await restarted.getRunWorkspaceContext(driver.arcRunId);
        else await restarted.nodeInfoForRef(ref, driver.arcRunId);
        await restarted.getRunWorkspaceContext(third.arcRunId);
        reads.reset();
        await restarted.getRunWorkspaceContext(driver.arcRunId);
        // B's runtime remains resident after its data is evicted. It must not hydrate data.
        await restarted.nodeInfoForRef(ref, second.arcRunId);
        expect(reads.counts()).toEqual({ state: 2, snapshot: 0, record: 0 });
        reads.reset();
        await restarted.getRunWorkspaceContext(second.arcRunId);
        expect(reads.counts()).toEqual({ state: 1, snapshot: 1, record: 2 });
      } finally {
        await restarted.stop();
      }
    },
  );

  it("bounds both snapshot caches at one completed entry", async () => {
    const { host, store, driver, reads, ref } = await snapshotReadFixture();
    const second = await beginActivatedDriver(host, snapshotDialog, {
      principal: "second",
    });
    await host.stop();
    const restarted = await createTestArcHost({
      store,
      documentRecordCacheSize: 0,
      snapshotRuntimeCacheSize: 1,
    });
    try {
      for (const id of [driver.arcRunId, second.arcRunId, driver.arcRunId]) {
        reads.reset();
        expect((await restarted.nodeInfoForRef(ref, id)).description).toBe(
          "Pinned work",
        );
        expect(reads.counts()).toEqual({ state: 1, snapshot: 1, record: 2 });
        await restarted.getRunWorkspaceContext(id);
        expect(reads.counts()).toEqual({ state: 2, snapshot: 1, record: 2 });
      }
    } finally {
      await restarted.stop();
    }
  });

  it("shares only outstanding snapshot loads when caching is disabled", async () => {
    const { host, store, driver, reads, ref } = await snapshotReadFixture();
    await host.stop();
    const restarted = await createTestArcHost({
      store,
      documentRecordCacheSize: 0,
      snapshotRuntimeCacheSize: 0,
    });
    const entered = deferred();
    const release = deferred();
    reads.snapshot.mockImplementationOnce(async (id) => {
      entered.resolve();
      await release.promise;
      return InMemoryArcHostStore.prototype.getArcDocumentSnapshot.call(
        store,
        id,
      );
    });
    reads.reset();
    const loading = Promise.all([
      restarted.getRunWorkspaceContext(driver.arcRunId),
      restarted.nodeInfoForRef(ref, driver.arcRunId),
    ]);
    try {
      await entered.promise;
      release.resolve();
      await loading;
      expect(reads.counts()).toEqual({ state: 2, snapshot: 1, record: 2 });
      reads.reset();
      await restarted.getRunWorkspaceContext(driver.arcRunId);
      await restarted.nodeInfoForRef(ref, driver.arcRunId);
      await restarted.nodeInfoForRef(ref, driver.arcRunId);
      expect(reads.counts()).toEqual({ state: 3, snapshot: 3, record: 6 });
    } finally {
      release.resolve();
      await loading;
      await restarted.stop();
    }
  });

  it.each(["action", "trigger"] as const)(
    "retains captured %s snapshot identity during session release",
    async (stage) => {
      const store = new InMemoryArcHostStore();
      const host = await createTestArcHost({
        store,
        documentRecordCacheSize: 0,
        snapshotRuntimeCacheSize: 0,
      });
      await host.registerArc(
        "release-cache",
        parse(
          `"arc"; function Main() { this.description = "Captured"; this.trigger = () => ${stage === "trigger" ? 'judge("Start?")' : "true"}; $instruct("Work"); }`,
        ),
        snapshotManifest,
      );
      const [step] = await host.begin({
        principal: ALICE_OWNER,
        message: userMessage(snapshotDialog),
      });
      if (step?.kind !== "trigger" && step?.kind !== "action")
        throw new Error("Expected live session");
      const entered = deferred();
      const release = deferred();
      const reads = observeSnapshotReads(store);
      reads.snapshot.mockImplementationOnce(async (id) => {
        entered.resolve();
        await release.promise;
        return InMemoryArcHostStore.prototype.getArcDocumentSnapshot.call(
          store,
          id,
        );
      });
      const ref = toNodeRef("release-cache", ["Main"]);
      const loading = Promise.all([
        host.getRunWorkspaceContext(step.arcRunId),
        host.nodeInfoForRef(ref, step.arcRunId),
      ]);
      try {
        await entered.promise;
        if (step.kind === "trigger") await host.releaseTrigger(step.arcRunId);
        else await host.releaseAction(step.arcRunId, step.frontier.frontierId);
        await host.registerArc(
          "release-cache",
          parse('"arc"; function Main() { this.description = "Replacement"; }'),
          { ...snapshotManifest, bundle: {} },
          { replace: true },
        );
        release.resolve();
        const [workspace, node] = await loading;
        expect(workspace.workspaceBundle).toEqual(snapshotManifest.bundle);
        expect(node.description).toBe("Captured");
        expect(reads.state).not.toHaveBeenCalled();
        if (stage === "trigger") {
          await expect(host.nodeInfoForRef(ref, step.arcRunId)).rejects.toThrow(
            "Unknown Arc run",
          );
          await expect(
            host.getRunWorkspaceContext(step.arcRunId),
          ).rejects.toThrow("no workspace context");
        } else {
          await expect(
            host.nodeInfoForRef(ref, step.arcRunId),
          ).resolves.toHaveProperty("description", "Captured");
          expect(reads.state).toHaveBeenCalledTimes(1);
        }
      } finally {
        release.resolve();
        await loading;
        await host.stop();
      }
    },
  );

  it("keeps cached manifests detached from returned workspace bundles", async () => {
    const { host, driver, reads, ref } = await snapshotReadFixture();
    try {
      const workspace = await host.getRunWorkspaceContext(driver.arcRunId);
      workspace.workspaceBundle["guide/"] = "/tmp/mutated";
      await host.registerHostModule("unused-cache-module", {
        declaration: HOST_MODULE_DECLARATIONS.booleanValue,
      });
      reads.reset();
      expect(
        (await host.getRunWorkspaceContext(driver.arcRunId)).workspaceBundle,
      ).toEqual(snapshotManifest.bundle);
      expect(
        (await host.nodeInfoForRef(ref, driver.arcRunId)).description,
      ).toBe("Pinned work");
      expect(reads.counts()).toEqual({ state: 0, snapshot: 0, record: 0 });
    } finally {
      await host.stop();
    }
  });

  it("reuses warm snapshot data and runtime without live action state reads", async () => {
    const { host, driver, reads, ref } = await snapshotReadFixture();
    try {
      await host.getRunWorkspaceContext(driver.arcRunId);
      await host.nodeInfoForRef(ref, driver.arcRunId);
      reads.reset();
      for (let i = 0; i < 3; i++) {
        expect(
          (await host.getRunWorkspaceContext(driver.arcRunId)).workspaceBundle,
        ).toEqual(snapshotManifest.bundle);
        expect(await host.nodeInfoForRef(ref, driver.arcRunId)).toEqual({
          name: "Work",
          description: "Pinned work",
        });
      }
      expect(reads.counts()).toEqual({ state: 0, snapshot: 0, record: 0 });
    } finally {
      await host.stop();
    }
  });

  it.each(["memory", "JSON"] as const)(
    "loads one complete %s snapshot for reconstructed metadata and keeps durable identity reads",
    async (storage) => {
      const dir =
        storage === "JSON"
          ? await mkdtemp(join(tmpdir(), "arcade-snapshot-cache-"))
          : undefined;
      const { host, store, driver, reads, ref } = await snapshotReadFixture(
        dir ? new JsonFileArcHostStore({ dir }) : undefined,
      );
      await host.stop();
      const restarted = await createTestArcHost({
        store,
        documentRecordCacheSize: 0,
      });
      try {
        reads.reset();
        expect(
          (await restarted.getRunWorkspaceContext(driver.arcRunId))
            .workspaceBundle,
        ).toEqual(snapshotManifest.bundle);
        expect(
          (await restarted.nodeInfoForRef(ref, driver.arcRunId)).description,
        ).toBe("Pinned work");
        expect(reads.counts()).toEqual({ state: 2, snapshot: 1, record: 2 });
        reads.reset();
        await restarted.getRunWorkspaceContext(driver.arcRunId);
        await restarted.nodeInfoForRef(ref, driver.arcRunId);
        expect(reads.counts()).toEqual({ state: 2, snapshot: 0, record: 0 });
      } finally {
        await restarted.stop();
        if (dir) await rm(dir, { recursive: true, force: true });
      }
    },
  );
});

describe("Arc host interface", () => {
  it("omits node guidance from every request in a shared trigger role batch", async () => {
    const host = await makeArcHost();
    await host.registerArc(
      "guided-triggers",
      parse(`"arc";
function First() {
  this.guidance = \`First policy.\`;
  this.trigger = () => judge(\`Requested?\`);
}
function Second() {
  this.guidance = \`Second policy.\`;
  this.trigger = () => judge(\`Requested?\`);
}
function Third() {
  this.trigger = () => judge(\`Requested?\`);
}`),
      { workspaceScope: "arc", bundle: {}, contextIsolation: "role" },
    );
    const dialog: Dialog = { cursor: { user: 0, self: 0 }, lastTurns: [] };
    const [step] = await host.begin({
      principal: ALICE_OWNER,
      message: userMessage(dialog),
    });
    if (step?.kind !== "trigger") throw new Error("Expected trigger work");
    expect(step.frontier.tasks).toHaveLength(1);
    const task = step.frontier.tasks[0]!;
    if (task.kind !== "semantic") throw new Error("Expected semantic task");
    expect(
      task.requests.map(({ sourceRef, guidance }) => ({ sourceRef, guidance })),
    ).toEqual([
      { sourceRef: "node:guided-triggers:First", guidance: undefined },
      { sourceRef: "node:guided-triggers:Second", guidance: undefined },
      { sourceRef: "node:guided-triggers:Third", guidance: undefined },
    ]);
  });

  it("carries grouped observation guidance from Arc into worker requests", async () => {
    const host = await makeArcHostWithSource(
      "guided-group",
      GROUPED_OBSERVE_SOURCE.replace(
        "function LearnPreferences() {",
        "function LearnPreferences() { this.guidance = `Use only explicit preferences.`;",
      ),
    );
    const frontier = await beginActivatedView(host, {
      cursor: { user: 0, self: 0 },
      lastTurns: [],
    });
    expect(frontier.tasks).toEqual([
      expect.objectContaining({
        requests: [
          expect.objectContaining({
            kind: "observation-group",
            guidance: "Use only explicit preferences.",
          }),
        ],
      }),
    ]);
  });

  it("exposes preparing between accepted workspace and execution commit and cleans failed commits", async () => {
    for (const fail of [false, true]) {
      const store = new InMemoryArcHostStore();
      const host = await createTestArcHost({ store });
      await host.registerArc(
        "preparing-view",
        parse(
          `"arc"; function Main() { this.trigger = () => true; $instruct("Work"); }`,
        ),
        { workspaceScope: "arc", bundle: {}, contextIsolation: "role" },
      );
      const dialog: Dialog = { cursor: { user: 0, self: 0 }, lastTurns: [] };
      const [step] = await host.begin({
        principal: ALICE_OWNER,
        message: userMessage(dialog),
      });
      if (step?.kind !== "handshake") throw new Error("Expected handshake");
      const id = step.arcRunId;
      expect(await host.getRunView(id)).toMatchObject({
        stage: "handshaking",
        handshakeId: step.handshakeId,
      });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let entered!: () => void;
      const entering = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const put = store.putState.bind(store);
      store.putState = async (key, state) => {
        entered();
        await gate;
        if (fail) throw new Error("commit failed");
        await put(key, state);
      };
      const resolving = host.resolveHandshake(step.handshakeId, {
        workspace: "/tmp/preparing-view",
      });
      const completed = resolving.then(
        (value) => ({ value }),
        (error) => ({ error }),
      );
      await entering;
      expect(await host.getRunView(id)).not.toMatchObject({
        stage: "handshaking",
      });
      expect(await host.getRunView(id)).toMatchObject({
        stage: "preparing",
        workspacePath: "/tmp/preparing-view",
      });
      expect(await host.getRunView(id)).not.toHaveProperty("reactivationCount");
      await uponPublication(
        workEventsFor(host),
        async () => (await workEventsFor(host).list(id)).length === 2,
      );
      expect(
        (await workEventsFor(host).list(id)).map((event) => event.kind),
      ).toEqual(["run:handshake-pending", "run:handshake-resolved"]);
      release();
      const result = await completed;
      if (fail) {
        expect(result).toHaveProperty("error");
        expect(probeRetention(host).transient.actioning).toBe(0);
        expect(await host.getRunView(id)).toBeUndefined();
        expect(
          (await workEventsFor(host).list(id)).some(
            (event) => event.kind === "run:started",
          ),
        ).toBe(false);
      } else {
        expect(result).toHaveProperty("value.status", "ok");
        expect(result).toHaveProperty("value.step.reactivationCount", 0);
        expect(await host.getRunView(id)).toMatchObject({
          stage: "actioning",
          lifecycle: "active",
          reactivationCount: 0,
        });
        await uponPublication(workEventsFor(host), async () =>
          (await workEventsFor(host).list(id)).some(
            (event) => event.kind === "run:started",
          ),
        );
        expect(
          (await workEventsFor(host).list(id)).find(
            (event) => event.kind === "run:started",
          ),
        ).toMatchObject({
          kind: "run:started",
          route: "fresh",
        });
      }
    }
  });

  it("keeps preparing readable while accepting an arc choice stages its next handshake", async () => {
    const host = await makeArcHost();
    for (const source of ["prepare-a", "prepare-b"])
      await host.registerArc(
        source,
        parse(
          `"arc"; function Main() { this.trigger = () => true; $instruct("Work"); }`,
        ),
        { workspaceScope: "arc", bundle: {}, contextIsolation: "role" },
      );
    const dialog: Dialog = { cursor: { user: 0, self: 0 }, lastTurns: [] };
    const steps = await host.begin({
      principal: ALICE_OWNER,
      activationPolicy: "choose",
      message: userMessage(dialog),
    });
    const first = steps[0];
    if (first?.kind !== "handshake") throw new Error("Expected arc choice");
    const id = first.arcRunId;
    let observed = false;
    workEventsFor(host).registerWorkEventHandler(async (event) => {
      if (event.kind === "run:handshake-resolved") {
        expect(await host.getRunView(id)).toMatchObject({ stage: "preparing" });
        observed = true;
      }
    });
    const next = await host.resolveHandshake(first.handshakeId, {
      arcChoice: { activate: true },
    });
    expect(observed).toBe(true);
    expect(next).toMatchObject({ status: "ok", step: { kind: "handshake" } });
    expect(await host.getRunView(id)).toMatchObject({ stage: "handshaking" });
  });

  it("dispatches unrelated semantic work before reaching an apply instruction", async () => {
    const arcHost = await makeArcHostWithSource(
      "instruction-prerequisite",
      `"arc";
function Main() {
  this.trigger = () => true;
  if (judge(\`ready\`)) {
    $instructLoop(\`Work.\`, { resolveWhen: \`finished\` });
  }
}`,
    );
    const dialog: Dialog = { cursor: { user: 0, self: 0 }, lastTurns: [] };
    const driver = await beginActivatedDriver(arcHost, dialog);
    expect(driver.frontier.tasks.map((task) => task.kind)).toEqual([
      "semantic",
    ]);
    const id = driver.frontier.briefs.judgments[0]!.id;
    const applying = await advanceView(driver, {
      instructionCoverage: {},
      reports: [
        { outcome: "completed", semantic: { judgments: { [id]: true } } },
      ],
    });
    expect(applying.tasks.map((task) => task.kind)).toEqual(["instruction"]);
    expect(applying.briefs.judgments).toHaveLength(1);
    expect(applying.briefs.judgments[0]!.id).not.toBe(id);
  });

  it.each([
    ["judgment", "return judge(`finished`);"],
    ["observation", "$observe(done); return done == true;"],
  ])(
    "defers apply-owned postcheck %s tasks until coverage",
    async (kind, check) => {
      const arcHost = await makeArcHostWithSource(
        "deferred-postcheck",
        `"arc";
function Main() {
  this.trigger = () => true;
  this.guidance = \`Use the current completion criteria.\`;
  let done = Bool();
  done.observing = \`finished\`;
  $instructLoop(\`Work.\`, { resolveWhen: () => { ${check} } });
}`,
      );
      const dialog: Dialog = { cursor: { user: 0, self: 0 }, lastTurns: [] };
      const driver = await beginActivatedDriver(arcHost, dialog);
      const brief = driver.frontier;
      expect(
        kind === "judgment"
          ? brief.briefs.judgments
          : brief.briefs.observations,
      ).toHaveLength(1);
      expect(brief.tasks.map((task) => task.kind)).toEqual(["instruction"]);
      const instruction = brief.tasks[0]!;
      if (instruction.kind !== "instruction")
        throw new Error("expected instruction task");
      expect(instruction.guidance).toEqual([
        "Use the current completion criteria.",
      ]);
      const postcheck = await advanceView(driver, {
        reports: [],
        instructionCoverage: { [taskId(instruction)]: "applied" },
      });
      expect(postcheck.tasks.map((task) => task.kind)).toEqual(["semantic"]);
      const semantic = postcheck.tasks[0]!;
      if (semantic.kind !== "semantic")
        throw new Error("expected semantic task");
      expect(semantic.requests).toHaveLength(1);
      expect(semantic.requests[0]?.kind).toBe(kind);
      expect(semantic.requests[0]?.guidance).toBe(
        "Use the current completion criteria.",
      );
      expect(semantic.activeInstruction?.guidance).toEqual(
        instruction.guidance,
      );
      expect(semantic.activeInstruction?.phase).toBe("postcheck");
    },
  );

  it("groups nonadjacent applications by worker and tools while dispatching direct observations", async () => {
    const host = await makeArcHostWithSource(
      "mixed",
      `"arc";function Main(){
      this.trigger=()=>true;let status=Str();let done=Bool();
      batch(
        $instruct("Outline",{hostParams:{workerRole:"writer",tools:["read","edit"]}}),
        $instruct("Check",{hostParams:{workerRole:"researcher"}}),
        $instructLoop("Draft",{hostParams:{workerRole:"writer",tools:["read","edit"]},resolveWhen:()=>{$observe(done,"Finished?");return done==true;}}),
        $observe(status,"Status?",{hostParams:{workerRole:"writer"}}),
        $instruct("Read",{hostParams:{workerRole:"writer",tools:["edit","read"]}})
      );
    }`,
    );
    try {
      const driver = await beginActivatedDriver(host, snapshotDialog);
      expect(
        driver.frontier.tasks.map((t) =>
          t.kind === "semantic"
            ? [t.role, t.requests.length, t.activeInstruction]
            : [t.role, t.texts, t.tools],
        ),
      ).toEqual([
        ["writer", 1, undefined],
        ["writer", ["Outline", "Draft"], ["read", "edit"]],
        ["researcher", ["Check"], []],
        ["writer", ["Read"], ["edit", "read"]],
      ]);
    } finally {
      await host.stop();
    }
  });

  it("forwards only applied IDs from a supplied instruction batch", async () => {
    const host = await makeArcHostWithSource(
      "coverage",
      `"arc"; function Main() {
      this.trigger = () => true;
      batch($instruct("Leave pending."),$instruct("Apply."));
    }`,
    );
    const boundary = vi.spyOn(Runtime.prototype, "progress");
    try {
      const driver = await beginActivatedDriver(host, snapshotDialog);
      const task = driver.frontier.tasks[0];
      if (task?.kind !== "instruction")
        throw new Error("Expected an instruction batch.");
      expect(task.texts).toEqual(["Leave pending.", "Apply."]);
      const [pending, applied] = task.briefIds;
      if (!pending || !applied)
        throw new Error("Expected two instruction IDs.");
      await advanceView(driver, {
        reports: [],
        instructionCoverage: { [pending]: "ignored", [applied]: "applied" },
      });
      expect(boundary.mock.calls.at(-1)?.[1]).toEqual({
        move: "proceed",
        instructions: { [applied]: { status: "applied" } },
      });
    } finally {
      boundary.mockRestore();
      await host.stop();
    }
  });

  it("commits instruction deflection evidence without application coverage", async () => {
    const arcHost = await makeArcHostWithSource(
      "instruction-deflection-before-coverage",
      `
"arc";

function Main() {
  this.trigger = () => {
    return true;
  };
  this.hostParams = {
    workerRole: "worker",
  };

  $instruct(\`A.\`, { deflectWhen: \`should A deflect\` });
}
`,
    );
    const dialog: Dialog = {
      cursor: { user: 0, self: 0 },
      lastTurns: [{ role: "user", message: "start" }],
    };
    const driver = await beginActivatedDriver(arcHost, dialog);
    const begun = driver.frontier;
    expect(begun.tasks.some((task) => task.kind === "instruction")).toBe(true);
    expect(begun.briefs.judgments).toHaveLength(1);

    const deflected = await advanceView(driver, {
      instructionCoverage: {},
      reports: [
        {
          outcome: "completed",
          semantic: {
            judgments: { [begun.briefs.judgments[0]!.id]: true },
          },
        },
      ],
    });
    expect(deflected.canProgress).toBe(false);
    expect(
      deflected.traversals.find((traversal) => traversal.ref === begun.arcRef),
    ).toMatchObject({ phase: "suspended", state: "deflected" });
  });

  it("keeps repeated persistent instructions committable after false postcheck", async () => {
    const arcHost = await makeArcHostWithSource(
      "persistent-instruction",
      `
"arc";

function Main() {
  this.trigger = () => {
    return true;
  };
  this.hostParams = {
    workerRole: "worker",
  };

  $instructLoop(\`Keep going.\`, {
    resolveWhen: \`\${self} is finished\`,
  });
  $instruct(\`Done.\`);
}
`,
    );
    const dialog: Dialog = {
      cursor: { user: 0, self: 0 },
      lastTurns: [{ role: "user", message: "start" }],
    };
    const driver = await beginActivatedDriver(arcHost, dialog);
    const begun = driver.frontier;
    const firstInstruction = begun.tasks.find(
      (task) => task.kind === "instruction" && task.phase === "apply",
    );

    expect(firstInstruction).toEqual(
      expect.objectContaining({
        kind: "instruction",
        texts: ["Keep going."],
      }),
    );

    const postcheck = await advanceView(driver, {
      reports: [],
      instructionCoverage: {
        [taskId(firstInstruction!)]: "applied",
      },
    });
    expect(postcheck.issues).toEqual([]);
    expect(postcheck.briefs.judgments).toHaveLength(1);

    const repeated = await advanceView(
      new StepDriver(arcHost, { ...driver.step, frontier: postcheck }),
      {
        instructionCoverage: {},
        reports: [
          {
            outcome: "completed",
            semantic: {
              judgments: {
                [postcheck.briefs.judgments[0]!.id]: false,
              },
            },
          },
        ],
      },
    );
    expect(repeated.issues).toEqual([]);
    expect(repeated.allowedMoves).toContain("proceed");

    const repeatedInstruction = repeated.tasks.find(
      (task) => task.kind === "instruction" && task.phase === "apply",
    );
    expect(repeatedInstruction).toEqual(
      expect.objectContaining({
        kind: "instruction",
        texts: ["Keep going."],
      }),
    );

    const repeatedPostcheck = await advanceView(
      new StepDriver(arcHost, { ...driver.step, frontier: repeated }),
      {
        reports: [],
        instructionCoverage: {
          [taskId(repeatedInstruction!)]: "applied",
        },
      },
    );
    expect(repeatedPostcheck.issues).toEqual([]);
    expect(repeatedPostcheck.briefs.judgments).toHaveLength(1);
  });

  it("dispatches no instruction task on a postcheck-only frontier", async () => {
    const arcHost = await makeArcHostWithSource(
      "postcheck-only-instruction",
      `
"arc";

function Main() {
  this.trigger = () => {
    return true;
  };
  this.hostParams = {
    workerRole: "worker",
  };

  $instructLoop(\`Keep going.\`, {
    resolveWhen: \`\${self} is finished\`,
  });
  $instruct(\`Done.\`);
}
`,
    );
    const dialog: Dialog = {
      cursor: { user: 0, self: 0 },
      lastTurns: [{ role: "user", message: "start" }],
    };
    const driver = await beginActivatedDriver(arcHost, dialog);
    const firstInstruction = driver.frontier.tasks.find(
      (task) => task.kind === "instruction",
    );

    const postcheck = await advanceView(driver, {
      reports: [],
      instructionCoverage: {
        [taskId(firstInstruction!)]: "applied",
      },
    });

    // The instruction is still pending and still on the brief, but only as a
    // `postcheck` item: re-dispatching it here would re-run the instruction
    // once per check cycle, so a persistent instruction would need two user
    // answers to resolve on the first satisfying one.
    expect(postcheck.briefs.instructions.map((item) => item.phase)).toEqual([
      "postcheck",
    ]);
    expect(
      postcheck.tasks.filter((task) => task.kind === "instruction"),
    ).toEqual([]);

    const semanticTasks = postcheck.tasks.filter(
      (task) => task.kind === "semantic",
    );
    expect(semanticTasks).toHaveLength(1);
    expect(semanticTasks[0]!.activeInstruction).toEqual(
      expect.objectContaining({ kind: "instruction", texts: ["Keep going."] }),
    );
  });

  it("surfaces tasks without executing them", async () => {
    const arcHost = await makeArcHostWithSource("watch", WATCH_SOURCE);

    const begun = await beginActivatedView(arcHost, {
      cursor: { user: 0, self: 0 },
      lastTurns: [],
    });

    expect(begun.status).toBe("ready");
    expect(begun.tasks).toEqual([
      expect.objectContaining({
        role: "researcher",
        texts: ["Watch for updates."],
      }),
    ]);
  });

  it("poisons action frontiers when a host call handler throws", async () => {
    const arcHost = await makeArcHost();
    await arcHost.registerHostModule(
      "rng",
      hostModule(
        moduleHubFor(arcHost),
        HOST_MODULE_DECLARATIONS.booleanRollFromNumber,
        async () => {
          throw new Error("rng handler failed");
        },
      ),
    );
    await arcHost.registerArc(
      "host-call",
      parse(`
"arc";

import Dice from "host:rng";

function Main() {
  this.trigger = () => {
    return true;
  };

  let lucky = Bool();
  lucky.$set(Dice.roll(20));

  if (lucky) {
    $instruct(\`Rolled lucky.\`);
  }
}
`),
    );

    const begun = await beginActivatedView(arcHost, {
      cursor: { user: 0, self: 0 },
      lastTurns: [],
    });

    expect(begun.status).toBe("poisoned");
    expect(begun.issues).toEqual([
      expect.objectContaining({
        kind: "poisoned-traversal",
        reasonCode: "host-call-failed",
        reason: "Host call rng.roll failed: rng handler failed",
      }),
    ]);
  });

  it("resolves trigger-stage host calls before activating a matching arc", async () => {
    const calls: {
      call: HostCall;
      context: { arcRunId?: ArcRunId };
    }[] = [];
    const arcHost = await makeArcHost();
    await arcHost.registerHostModule(
      "gate",
      hostModule(
        moduleHubFor(arcHost),
        HOST_MODULE_DECLARATIONS.booleanMatchFromString,
        async (call, context) => {
          calls.push({ call, context });
          return true;
        },
      ),
    );
    await arcHost.registerArc(
      "host-trigger",
      parse(`
"arc";

import Gate from "host:gate";

function Main() {
  this.trigger = () => {
    return Gate.match("please start");
  };

  this.hostParams = {
    workerRole: "greeter",
  };

  $instruct(\`Activated by host call.\`);
}
`),
    );

    const begun = await beginActivatedView(arcHost, {
      cursor: { user: 1, self: 0 },
      lastTurns: [{ role: "user", message: "please start" }],
    });

    expect(begun.status).toBe("ready");
    expect(begun.tasks).toEqual([
      expect.objectContaining({
        kind: "instruction",
        texts: ["Activated by host call."],
      }),
    ]);
    expect(calls).toEqual([
      {
        call: expect.objectContaining({
          module: "gate",
          target: [],
          operation: "match",
          arguments: ["please start"],
        }),
        context: {},
      },
    ]);
  });

  it("host handlers receive unsigiled operations and admitted arguments", async () => {
    const calls: {
      call: HostCall;
      context: { arcRunId?: ArcRunId; arcRef?: string };
    }[] = [];
    const arcHost = await makeArcHost();
    await arcHost.registerHostModule(
      "rng",
      hostModule(
        moduleHubFor(arcHost),
        HOST_MODULE_DECLARATIONS.booleanRollFromNumber,
        async (call, context) => {
          calls.push({ call, context });
          return true;
        },
      ),
    );
    await arcHost.registerArc(
      "host-call",
      parse(`
"arc";

import Dice from "host:rng";

function Main() {
  this.trigger = () => {
    return true;
  };

  this.hostParams = {
    workerRole: "greeter",
  };

  let lucky = Bool();
  lucky.$set(Dice.roll(20));

  if (lucky) {
    $instruct(\`Rolled lucky.\`);
  }
}
`),
    );

    const begun = await beginActivatedView(arcHost, {
      cursor: { user: 0, self: 0 },
      lastTurns: [],
    });

    expect(begun.status).toBe("ready");
    expect(begun.tasks).toEqual([
      expect.objectContaining({
        kind: "instruction",
        texts: ["Rolled lucky."],
      }),
    ]);
    expect(calls).toEqual([
      {
        call: expect.objectContaining({
          module: "rng",
          target: [],
          operation: "roll",
          arguments: [20],
        }),
        context: {
          arcRunId: begun.arcRunId,
          arcRef: "arc:host-call:Main",
        },
      },
    ]);
  });

  it("invalid handler results are rejected before traversal progress", async () => {
    let calls = 0;
    const arcHost = await makeArcHost();
    await arcHost.registerHostModule(
      "rng",
      hostModule(
        moduleHubFor(arcHost),
        HOST_MODULE_DECLARATIONS.booleanRollFromNumber,
        async () => {
          calls += 1;
          return "not-a-boolean";
        },
      ),
    );
    await arcHost.registerArc(
      "invalid-host-result",
      parse(`
"arc";

import Dice from "host:rng";

function Main() {
  this.trigger = () => true;
  this.hostParams = { workerRole: "greeter" };

  let lucky = Bool();
  lucky.$set(Dice.roll(20));
  $instruct(\`This must not run.\`);
}
`),
    );

    const begun = await beginActivatedView(arcHost, {
      cursor: { user: 0, self: 0 },
      lastTurns: [],
    });

    expect(calls).toBe(1);
    expect(begun.status).toBe("blocked");
    expect(begun.tasks).toEqual([]);
    expect(begun.issues).toContainEqual(
      expect.objectContaining({ reasonCode: "host-call-result-type" }),
    );
  });

  it("runs host calls during settle before returning completion", async () => {
    const effects: {
      call: HostCall;
      context: { arcRunId?: ArcRunId; arcRef?: string };
    }[] = [];
    const arcHost = await makeArcHost();
    await arcHost.registerHostModule(
      "audit",
      hostModule(
        moduleHubFor(arcHost),
        HOST_MODULE_DECLARATIONS.stringAppendEffect,
        async (effect, context) => {
          effects.push({ call: effect, context });
        },
      ),
    );
    await arcHost.registerArc(
      "host-call",
      parse(`
"arc";

import Audit from "host:audit";

function Main() {
  this.trigger = () => {
    return true;
  };

  this.effects = () => {
    Audit.records.$append("covered");
  };
}
`),
    );

    const begun = await beginActivatedView(arcHost, {
      cursor: { user: 0, self: 0 },
      lastTurns: [],
    });

    expect(begun.status).toBe("completed");
    expect(effects).toEqual([
      {
        call: {
          hostCallId: expect.any(String),
          sourceRef: "node:host-call:Main",
          module: "audit",
          target: ["records"],
          operation: "append",
          arguments: ["covered"],
          hostParams: undefined,
        },
        context: {
          arcRunId: begun.arcRunId,
          arcRef: "arc:host-call:Main",
        },
      },
    ]);
  });

  it("confirms host calls before continuing to later nodes", async () => {
    const effects: HostCall[] = [];
    const arcHost = await makeArcHost();
    await arcHost.registerHostModule(
      "audit",
      hostModule(
        moduleHubFor(arcHost),
        HOST_MODULE_DECLARATIONS.stringAppendEffect,
        async (effect) => {
          effects.push(effect);
        },
      ),
    );
    await arcHost.registerArc(
      "host-call-order",
      parse(`
"arc";

import Audit from "host:audit";

function Main() {
  this.trigger = () => {
    return true;
  };

  this.hostParams = {
    workerRole: "greeter",
  };

  $enter(NonTail);
  $enter(Tail);

  function NonTail() {
    this.effects = () => {
      Audit.records.$append("covered");
    };
  }

  function Tail() {
    $instruct(\`Tail reached.\`);
  }
}
`),
    );

    const begun = await beginActivatedView(arcHost, {
      cursor: { user: 0, self: 0 },
      lastTurns: [],
    });

    expect(effects).toEqual([
      {
        hostCallId: expect.any(String),
        sourceRef: "node:host-call-order:Main.NonTail",
        module: "audit",
        target: ["records"],
        operation: "append",
        arguments: ["covered"],
        hostParams: undefined,
      },
    ]);
    expect(begun.status).toBe("ready");
    expect(begun.tasks).toEqual([
      expect.objectContaining({
        kind: "instruction",
        texts: ["Tail reached."],
      }),
    ]);
  });

  it("poisons action frontiers when a standalone host call fails", async () => {
    const arcHost = await makeArcHost();
    await arcHost.registerHostModule(
      "audit",
      hostModule(
        moduleHubFor(arcHost),
        HOST_MODULE_DECLARATIONS.stringAppendEffect,
        async () => {
          throw new Error("audit failed");
        },
      ),
    );
    await arcHost.registerArc(
      "host-call",
      parse(`
"arc";

import Audit from "host:audit";

function Main() {
  this.trigger = () => {
    return true;
  };

  this.effects = () => {
    Audit.records.$append("covered");
  };
}
`),
    );

    const begun = await beginActivatedView(arcHost, {
      cursor: { user: 0, self: 0 },
      lastTurns: [],
    });

    expect(begun.status).toBe("poisoned");
    expect(begun.tasks).toEqual([]);
    expect(begun.issues).toEqual([
      expect.objectContaining({
        kind: "poisoned-traversal",
        reasonCode: "host-call-failed",
        reason: "Host call audit.records.append failed: audit failed",
      }),
    ]);
  });

  it("commits observation reports into the next Arc frontier", async () => {
    const arcHost = await makeArcHostWithSource("observe", OBSERVE_SOURCE);
    const driver = await beginActivatedDriver(arcHost, {
      cursor: { user: 0, self: 0 },
      lastTurns: [],
    });
    const begun = driver.frontier;

    expect(begun.status).toBe("ready");
    expect(begun.briefs.observations).toEqual([
      expect.objectContaining({
        cell: "interest",
        mode: "observe",
      }),
    ]);
    expect(begun.tasks).toEqual([
      expect.objectContaining({
        kind: "semantic",
        role: "greeter",
      }),
    ]);

    const committed = await advanceView(driver, {
      instructionCoverage: {},
      reports: [
        {
          outcome: "completed",
          semantic: {
            observations: {
              [begun.briefs.observations[0]!.id]: {
                status: "resolved",
                value: "warm",
              },
            },
          },
        },
      ],
    });

    expect(committed.status).toBe("ready");
    expect(committed.tasks).toEqual([
      expect.objectContaining({
        role: "greeter",
        texts: ["Interest is warm."],
      }),
    ]);
  });

  it("commits grouped observation reports into the next Arc frontier", async () => {
    const arcHost = await makeArcHostWithSource(
      "grouped-observe",
      GROUPED_OBSERVE_SOURCE,
    );
    const driver = await beginActivatedDriver(arcHost, {
      cursor: { user: 0, self: 0 },
      lastTurns: [],
    });
    const begun = driver.frontier;

    expect(begun.status).toBe("ready");
    // A grouped `$observe({ interest, mood })` surfaces on the observations
    // channel as one group brief carrying a field per cell.
    expect(begun.briefs.observations).toEqual([
      expect.objectContaining({
        fields: [
          expect.objectContaining({ cell: "interest" }),
          expect.objectContaining({ cell: "mood" }),
        ],
      }),
    ]);
    expect(begun.tasks).toEqual([
      expect.objectContaining({
        kind: "semantic",
        role: "greeter",
      }),
    ]);

    const committed = await advanceView(driver, {
      instructionCoverage: {},
      reports: [
        {
          outcome: "completed",
          semantic: {
            observations: {
              [begun.briefs.observations[0]!.id]: {
                fields: {
                  interest: { status: "resolved", value: "warm" },
                  mood: { status: "resolved", value: "high" },
                },
              },
            },
          },
        },
      ],
    });

    // The whole group commits atomically, so both cells are readable in the
    // instruction the runtime reaches next.
    expect(committed.status).toBe("ready");
    expect(committed.tasks).toEqual([
      expect.objectContaining({
        role: "greeter",
        texts: ["Interest is warm, mood is high."],
      }),
    ]);
  });

  it("commits a Struct observation report into the next Arc frontier", async () => {
    const arcHost = await makeArcHostWithSource(
      "struct-observe",
      STRUCT_OBSERVE_SOURCE,
    );
    const driver = await beginActivatedDriver(arcHost, {
      cursor: { user: 0, self: 0 },
      lastTurns: [],
    });
    const begun = driver.frontier;

    expect(begun.status).toBe("ready");
    expect(begun.briefs.observations).toEqual([
      expect.objectContaining({
        cell: "trip",
        meta: expect.objectContaining({ type: "struct" }),
      }),
    ]);
    const task = begun.tasks[0];
    if (task?.kind !== "semantic") throw new Error("expected a semantic task");
    // The tool schema asks for a complete record, recursively, so a strict
    // tool call cannot omit a declared field.
    expect(
      (task.requests[0]?.tool.parameters.anyOf as unknown[])[0],
    ).toMatchObject({
      properties: {
        value: {
          type: "object",
          properties: {
            destination: { type: "string" },
            stops: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  city: { type: "string" },
                  nights: { type: "number" },
                },
                required: ["city", "nights"],
                additionalProperties: false,
              },
            },
          },
          required: ["destination", "stops"],
          additionalProperties: false,
        },
      },
    });

    const committed = await advanceView(driver, {
      instructionCoverage: {},
      reports: [
        {
          outcome: "completed",
          semantic: {
            observations: {
              [begun.briefs.observations[0]!.id]: {
                status: "resolved",
                value: {
                  destination: "Kyoto",
                  stops: [
                    { city: "Osaka", nights: 2 },
                    { city: "Nara", nights: 1 },
                  ],
                },
              },
            },
          },
        },
      ],
    });

    expect(committed.status).toBe("ready");
    expect(committed.tasks).toEqual([
      expect.objectContaining({
        role: "greeter",
        texts: ["Trip to Kyoto with 2 stops."],
      }),
    ]);
  });

  it("dispatches apply work alongside the correct postcheck owner", async () => {
    const host = await makeArcHostWithSource(
      "mixed",
      `"arc"; function Main() {
      this.trigger = () => true;
      $instructLoop("Review.", { resolveWhen: () => judge("Finished?") });
    }`,
    );
    const driver = await beginActivatedDriver(host, snapshotDialog);
    const initial = driver.frontier.tasks[0];
    if (initial?.kind !== "instruction")
      throw new Error("Expected an instruction.");
    const id = initial.briefIds[0];
    const progress = Runtime.prototype.progress;
    const boundary = vi
      .spyOn(Runtime.prototype, "progress")
      .mockImplementation(function (this: Runtime, ...args) {
        const next = progress.apply(this, args);
        const owner =
          next.canProgress &&
          next.instructions.find((item) => item.phase === "postcheck");
        if (owner) {
          next.instructions.push({
            ...owner,
            id: id + ":apply",
            phase: "apply",
            text: "New work.",
            postcheck: undefined,
          });
        }
        return next;
      });
    try {
      await host.recordMessage(driver.arcRunId, userMessage("updated"));
      const updated: Dialog = {
        cursor: { user: 2, self: 0 },
        lastTurns: [
          ...initial.dialog.lastTurns,
          { role: "user", message: "updated" },
        ],
      };
      const next = await advanceView(driver, {
        reports: [],
        instructionCoverage: { [id]: "applied" },
      });
      expect(next.tasks).toHaveLength(2);
      expect(next.tasks).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: "instruction",
            briefIds: [id + ":apply"],
            texts: ["New work."],
          }),
          expect.objectContaining({
            kind: "semantic",
            dialog: updated,
            activeInstruction: expect.objectContaining({
              phase: "postcheck",
              briefIds: [id],
              texts: ["Review."],
            }),
            requests: [
              expect.objectContaining({
                kind: "judgment",
                briefId: next.briefs.judgments[0]?.id,
              }),
            ],
          }),
        ]),
      );
    } finally {
      boundary.mockRestore();
      await host.stop();
    }
  });

  it("routes an instruction without worker-role metadata to the default worker", async () => {
    const arcHost = await makeArcHostWithSource(
      "no-worker-role",
      INVALID_INSTRUCTION_SOURCE,
    );

    const begun = await beginActivatedView(arcHost, {
      cursor: { user: 0, self: 0 },
      lastTurns: [],
    });

    expect(begun.status).toBe("ready");
    expect(begun.instructionIssues).toEqual([]);
    expect(begun.tasks).toEqual([
      expect.objectContaining({
        kind: "instruction",
        role: "$default-worker",
        texts: ["No worker-role metadata."],
      }),
    ]);
  });
});

describe("transitions and dialog projection", () => {
  const VIEW_SOURCE = `"arc";
function Main() {
  this.trigger = () => { return true; };
  $enter(Review);
  function Review() {
    this.hostParams = { workerRole: "reviewer" };
    this.guard = () => {
      if (!/approve/.test(Dialog.lastUserMessage)) {
        return State.SKIPPED;
      }
    };

    $instruct(\`review work\`);
    $instruct("follow up");
  }
}`;

  const DEFAULT_VIEW: Dialog = {
    cursor: { user: 1, self: 0 },
    lastTurns: [{ role: "user", message: "hello" }],
  };
  const reviewerMessage = {
    ...userMessage("approve"),
    to: { kind: "role", role: "reviewer" },
  } as const;
  const REVIEWER_VIEW: Dialog = {
    cursor: { user: 1, self: 0 },
    lastTurns: [{ role: "user", message: "approve" }],
    view: "reviewer",
  };

  function corridorSource(count: number): string {
    const enters = Array.from({ length: count }, (_, i) => `  $enter(N${i});`);
    const nodes = Array.from(
      { length: count },
      (_, i) =>
        `  function N${i}() {\n    const f${i} = Bool();\n    f${i}.$set(true);\n  }`,
    );
    return [
      '"arc";',
      "function Main() {",
      "  this.trigger = () => { return true; };",
      ...enters,
      "  $instruct(`done`);",
      ...nodes,
      "}",
    ].join("\n");
  }

  it("projects a role-scoped root before the first action walk", async () => {
    const arcHost = await makeArcHostWithSource(
      "root-view",
      `
"arc";

function Main() {
  this.trigger = () => { return true; };
  this.hostParams = { workerRole: "reviewer" };
  $instruct(\`root work\`);
}
`,
    );
    const steps = await arcHost.begin({
      principal: ALICE_OWNER,
      message: reviewerMessage,
    });

    const step = expectSoleDriver(steps);
    expect(step.frontier.tasks).toEqual([
      expect.objectContaining({
        kind: "instruction",
        role: "reviewer",
        dialog: REVIEWER_VIEW,
      }),
    ]);
  });

  it("projects the entered node's role for its guard and work", async () => {
    const arcHost = await makeArcHostWithSource("review", VIEW_SOURCE);
    const steps = await arcHost.begin({
      principal: ALICE_OWNER,
      message: reviewerMessage,
    });

    // The reviewer node's guard passes only under the reviewer projection —
    // the default view never contains "approve".
    const step = expectSoleDriver(steps);
    expect(
      step.frontier.tasks.some(
        (task) =>
          task.kind === "instruction" &&
          task.texts.some((text) => String(text).includes("review work")),
      ),
    ).toBe(true);
    expect(
      step.frontier.transitions.some(
        (transition) => transition.role === "reviewer",
      ),
    ).toBe(true);
  });

  it("refreshes the same role’s dialog on the next report", async () => {
    const arcHost = await makeArcHostWithSource("review", VIEW_SOURCE);
    const steps = await arcHost.begin({
      principal: ALICE_OWNER,
      message: reviewerMessage,
    });
    const step = expectSoleDriver(steps);

    const before = await arcHost.getRunView(step.arcRunId);
    await arcHost.recordMessage(step.arcRunId, {
      ...reviewerMessage,
      content: "approve again",
    });
    expect(await arcHost.getRunView(step.arcRunId)).toEqual(before);
    const next = await arcHost.advanceAction(
      step.arcRunId,
      step.frontier.frontierId,
      {
        reports: [],

        instructionCoverage: Object.fromEntries(
          step.frontier.briefs.instructions.map((item) => [
            item.id,
            "applied" as const,
          ]),
        ),
      },
    );
    expect(expectSoleDriver([next]).frontier.tasks[0]?.dialog).toEqual({
      ...REVIEWER_VIEW,
      cursor: { user: 2, self: 0 },
      lastTurns: [
        ...REVIEWER_VIEW.lastTurns,
        { role: "user", message: "approve again" },
      ],
    });
  });

  it("carries transition metadata from the run's immutable snapshot", async () => {
    const store = new InMemoryArcHostStore();
    const first = await createTestArcHost({ store });
    await first.registerArc(
      "snapshot-transition",
      parse(`
"arc";

function Main() {
  this.trigger = () => { return true; };
  $instruct(\`gate\`);
  $enter(Child);
  function Child() {
    this.description = "Old child description.";
    $instruct(\`child work\`);
  }
}
`),
    );
    const begun = expectSoleDriver(
      await first.begin({
        principal: ALICE_OWNER,
        message: userMessage(DEFAULT_VIEW),
      }),
    );
    const second = await createTestArcHost({ store });
    await second.registerArc(
      "snapshot-transition",
      parse(`
"arc";

function Main() {
  this.trigger = () => { return true; };
  $instruct(\`gate\`);
  $enter(Child);
  function Child() {
    this.description = "Replacement child description.";
    $instruct(\`child work\`);
  }
}
`),
    );
    await expect(
      second.nodeInfoForRef(
        toNodeRef("snapshot-transition", ["Main", "Child"]),
        begun.arcRunId,
      ),
    ).resolves.toEqual({
      name: "Child",
      description: "Old child description.",
    });
    const ref = toNodeRef("snapshot-transition", ["Main", "Child"]);
    await expect(second.nodeInfoForRef(ref)).resolves.toEqual({
      name: "Child",
      description: "Replacement child description.",
    });
    for (const unknownId of ["unknown-run", ""]) {
      await expect(second.nodeInfoForRef(ref, unknownId)).rejects.toThrow(
        `Unknown Arc run ${unknownId}.`,
      );
    }
  });

  it("settles corridors far past MAX_SETTLE_STEPS: transitions are exempt", async () => {
    const arcHost = await makeArcHostWithSource("corridor", corridorSource(20));
    const dialog = DEFAULT_VIEW;
    const steps = await arcHost.begin({
      principal: ALICE_OWNER,
      message: userMessage(dialog),
    });
    const step = expectSoleDriver(steps);
    // 20 guard-less children: one entry and one exit transition each.
    expect(step.frontier.transitions).toHaveLength(40);
    expect(step.frontier.status).toBe("ready");
    expect(
      step.frontier.tasks.some(
        (task) =>
          task.kind === "instruction" &&
          task.texts.some((text) => String(text).includes("done")),
      ),
    ).toBe(true);
  });

  it("poisons a settle that exceeds the transition backstop", async () => {
    const arcHost = await makeArcHostWithSource("runaway", corridorSource(130));
    const dialog = DEFAULT_VIEW;
    const steps = await arcHost.begin({
      principal: ALICE_OWNER,
      message: userMessage(dialog),
    });
    const step = expectSoleDriver(steps);
    expect(step.frontier.status).toBe("poisoned");
    expect(
      step.frontier.issues.some(
        (issue) =>
          issue.kind === "poisoned-traversal" &&
          issue.reasonCode === "transition-limit-exceeded",
      ),
    ).toBe(true);
  });

  it("rejects activation when the host cannot read history", async () => {
    const arcHost = await makeArcHostWithSource("review", VIEW_SOURCE);
    vi.spyOn(historyFor(arcHost), "endCursor").mockRejectedValueOnce(
      new Error("history store unavailable"),
    );
    await expect(
      arcHost.begin({ principal: ALICE_OWNER, message: reviewerMessage }),
    ).rejects.toThrow("history store unavailable");
    expect(await arcHost.listRunViews()).toEqual([]);
  });
});

it("commits schema-validated Union answers through the Arcade adapter into Arc", async () => {
  const host = await makeArcHostWithSource(
    "union-observe",
    `
    "arc"; function Preferences() {
      this.trigger = () => true;
      let choice = Union([Enum(["none"]), Num()]);
      let record = Struct({ hours: Array(Union([Num(), Enum(["none"])])) });
      $observeOrAsk({ choice, record });
      if (choice == "none") { $instruct(\`Choice \${choice}; hours \${record.hours}\`); }
    }
  `,
  );
  const dialog = { cursor: { user: 0, self: 0 }, lastTurns: [] };
  let driver = await beginActivatedDriver(host, dialog);
  let view = driver.frontier;
  let task = view.tasks[0];
  if (task?.kind !== "semantic") throw new Error("Expected semantic task");
  const id = view.briefs.observations[0]!.id;
  const pending = modelReportContract(task, true).parse({
    report: {
      outcome: "completed",
      semantic: {
        observations: {
          [id]: {
            fields: {
              choice: { status: "unknown" },
              record: { status: "resolved", value: { hours: [9, "none"] } },
            },
          },
        },
      },
    },
  });
  driver = (
    await driver.advance({
      input: { instructionCoverage: {}, reports: [pending] },
    })
  ).driver;
  view = driver.frontier;
  task = view.tasks[0];
  if (task?.kind !== "semantic")
    throw new Error("Expected unresolved semantic task");
  const report = modelReportContract(task, true).parse({
    report: {
      outcome: "completed",
      semantic: {
        observations: {
          [view.briefs.observations[0]!.id]: {
            fields: {
              choice: { status: "resolved", value: "none" },
              record: { status: "resolved", value: { hours: [9, "none"] } },
            },
          },
        },
      },
    },
  });
  const committed = await advanceView(driver, {
    instructionCoverage: {},
    reports: [report],
  });
  expect(committed.tasks).toContainEqual(
    expect.objectContaining({
      kind: "instruction",
      texts: ["Choice none; hours 9,none"],
    }),
  );
});

it("commits a schema-validated workspace Artifact through the Arcade adapter", async () => {
  const host = await makeArcHostWithSource(
    "observed-path",
    `
    "arc"; function Main() {
      this.trigger = () => true;
      let directory = Artifact({observing: "Which directory?"});
      $observe(directory);
      $instruct(\`List \${directory}\`);
    }
  `,
  );
  const dialog = { cursor: { user: 0, self: 0 }, lastTurns: [] };
  const driver = await beginActivatedDriver(host, dialog);
  const task = driver.frontier.tasks[0];
  if (task?.kind !== "semantic") throw new Error("Expected semantic task");
  const id = driver.frontier.briefs.observations[0]!.id;
  const contract = modelReportContract(task, true);
  const result = (value: unknown) => ({
    report: {
      outcome: "completed",
      semantic: { observations: { [id]: { status: "resolved", value } } },
    },
  });
  for (const value of [".", {}, { $path: ".", extra: true }])
    expect(() => contract.parse(result(value))).toThrow();
  const view = await advanceView(driver, {
    instructionCoverage: {},
    reports: [contract.parse(result({ $path: "." }))],
  });
  expect(view.tasks[0]).toMatchObject({
    kind: "instruction",
    texts: [
      [
        { kind: "text", value: "List " },
        { kind: "artifact", path: "." },
      ],
    ],
  });
});
