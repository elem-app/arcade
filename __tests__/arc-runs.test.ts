import { hmd } from "@elem-app/arc/host-utils";
import { parse } from "@elem-app/arc/parser";
import { Runtime, toArcRef } from "@elem-app/arc/runtime";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { assert, describe, expect, it, vi } from "vitest";

import { renderAgentSemanticText } from "../src/service/semantic-text-renderer.js";
import {
  DEFAULT_WORKER_ROLE,
  InMemoryArcHostStore,
  InMemoryReplayStore,
  JsonFileArcHostStore,
  arcRunKey,
  probeRetention,
  taskId,
  type Dialog,
  type InstructionTask,
  type RoleWorker,
  type RoutineReport,
} from "../src/testing.js";
import { KeyedSerializer } from "../src/utils/keyed-serializer.js";
import {
  StepDriver,
  advanceView,
  beginActivatedDriver,
  beginActivatedView,
  beginActivation,
  beginDriver,
  beginView,
  collectArcRunStates,
  expectSoleDriver,
  expectSoleHandshake,
  expectSoleTrigger,
  type TriggerStep,
} from "./arc-host-helpers.js";
import { makeControlledTime } from "./controlled-time.js";
import {
  ALICE_OWNER,
  ARC_RUN_ID,
  DEFLECTABLE_SOURCE,
  GREET_SOURCE,
  createCapturingLogger,
  deferred,
  hostModule,
  makeArcHost,
  makeArcHostWithSource,
  makeWorkerHub,
} from "./helpers.js";
import { untilOwnership } from "./signals.js";
import { makeTestDirectory } from "./test-directory.js";
import {
  createTestArcHost,
  historyFor,
  moduleHubFor,
  observeRuns,
  uponPublication,
  userMessage,
  workEventsFor,
} from "./work-event-fixtures.js";
import {
  drainLifecycle,
  recordAdvanceInputs,
  submitActivation,
} from "./worker-hub-helpers.js";

describe("Committed root returns", () => {
  const dialog: Dialog = { cursor: { user: 0, self: 0 }, lastTurns: [] };

  it.each(["memory", "json"] as const)(
    "exposes independent root returns in single and listed run views without replay in %s storage",
    async (storage) => {
      const dir =
        storage === "json"
          ? await mkdtemp(join(tmpdir(), "arc-returns-"))
          : undefined;
      const store = dir
        ? new JsonFileArcHostStore({ dir })
        : new InMemoryArcHostStore();
      const host = await createTestArcHost({ store });
      try {
        await host.registerArc(
          "loop",
          parse(`"arc";
function Loop(returns = { isac: Artifact(), marker: Struct({}), count: Num(), note: Str() }) {
  this.trigger = () => true;
  let document = Artifact("isac.json");
  let marker = Struct({});
  marker.$set({});
  $instruct("Review the document.");
  this.effects = () => {
    returns.isac.$set(document);
    returns.marker.$set(marker);
    returns.count.$set(0);
  };
}`),
        );
        const driver = await beginActivatedDriver(host, dialog);
        const id = driver.arcRunId;
        const active = await host.getRunView(id);
        expect(active).toMatchObject({ lifecycle: "active" });
        expect(active).not.toHaveProperty("returns");
        expect(await host.listRunViews()).toStrictEqual([active]);
        await advanceView(driver, {
          reports: [],
          instructionCoverage: {
            [taskId(driver.frontier.tasks[0]!)]: "applied",
          },
        });
        const result = { isac: { $path: "isac.json" }, marker: {}, count: 0 };
        const view = await host.getRunView(id);
        assert(view?.stage === "actioning" && view.lifecycle === "completed");
        expect(view.returns).toStrictEqual(result);
        const [listed] = await host.listRunViews();
        expect(listed).toStrictEqual(view);
        assert(listed?.stage === "actioning");
        Object.assign(view.returns!.isac!, { $path: "changed.json" });
        expect(listed.returns).toStrictEqual(result);
        Object.assign(listed.returns!.isac!, { $path: "listed.json" });
        expect(await host.getRunView(id)).toMatchObject({ returns: result });
        const events = workEventsFor(host);
        await uponPublication(events, async () =>
          (await events.list(id)).some(
            (event) => event.kind === "run:completed",
          ),
        );
        for (const event of await events.list(id))
          expect(event).not.toHaveProperty("returns");
        await host.stop();
        const restored = await createTestArcHost({
          store: dir ? new JsonFileArcHostStore({ dir }) : store,
        });
        try {
          const saved = await restored.getRunView(id);
          expect(saved).toMatchObject({
            lifecycle: "completed",
            returns: result,
          });
          expect(await restored.listRunViews(ALICE_OWNER)).toStrictEqual([
            saved,
          ]);
        } finally {
          await restored.stop();
        }
      } finally {
        await host.stop();
        if (dir) await rm(dir, { recursive: true, force: true });
      }
    },
  );

  it.each(["unset", "undeclared"] as const)(
    "distinguishes %s root returns from child returns at activation",
    async (kind) => {
      const host = await makeArcHostWithSource(
        "immediate",
        `"arc";
function Main(${kind === "unset" ? "returns = { result: Struct({ x: Num() }) }" : ""}) {
  this.trigger = () => true;
  let value = Num();
  $enter(Child, { returns: { value } });
  function Child(returns = { value: Num() }) {
    this.effects = () => { returns.value.$set(42); };
  }
}`,
      );
      try {
        const { arcRunId } = await beginActivatedDriver(host, dialog);
        const view = await host.getRunView(arcRunId);
        assert(view?.stage === "actioning" && view.lifecycle === "completed");
        if (kind === "unset") expect(view.returns).toStrictEqual({});
        else expect(view).not.toHaveProperty("returns");
        expect(await host.listRunViews()).toStrictEqual([view]);
      } finally {
        await host.stop();
      }
    },
  );

  it.each(["deflected", "interrupted", "poisoned"] as const)(
    "omits declared root returns after a %s handback",
    async (outcome) => {
      const host = await makeArcHostWithSource(
        "handback",
        `"arc";
function Main(returns = { value: Num() }) {
  this.trigger = () => true;
  if (judge("Ready?")) $instruct("Work.");
  this.effects = () => { returns.value.$set(42); };
}`,
      );
      try {
        const driver = await beginActivatedDriver(host, dialog);
        const report: RoutineReport =
          outcome === "poisoned"
            ? { error: "failed", code: "failure", message: "Failed." }
            : outcome === "deflected"
              ? { outcome: "disposition", deflect: {} }
              : { outcome: "disposition", interrupt: { id: "external" } };
        const frontier = await advanceView(driver, {
          reports: [report],
          instructionCoverage: {},
        });
        expect(frontier.canProgress).toBe(false);
        const view = await host.getRunView(driver.arcRunId);
        expect(view).toMatchObject({
          lifecycle: outcome === "interrupted" ? "active" : outcome,
        });
        expect(view).not.toHaveProperty("returns");
        expect(await host.listRunViews()).toStrictEqual([view]);
      } finally {
        await host.stop();
      }
    },
  );
});

describe("Arc runs", () => {
  it.each(["memory", "json"] as const)(
    "follows captured activation receipts through reentry and restart without WorkEvents in %s storage",
    async (storage) => {
      const store =
        storage === "memory"
          ? new InMemoryArcHostStore()
          : new JsonFileArcHostStore({
              dir: await mkdtemp(join(tmpdir(), "activation-identity-")),
            });
      const host = await createTestArcHost({ store });
      const putState = vi.spyOn(store, "putState");
      const runWrites = observeRuns(host);
      workEventsFor(host).close();
      vi.spyOn(workEventsFor(host), "list").mockRejectedValue(
        new Error("WorkEvent reads unavailable"),
      );
      await host.registerArc(
        "identity",
        parse(
          '"arc"; function Main() { this.trigger = () => true; this.forgetfulEntry = true; $enter(Wait); function Wait() { this.guard = () => State.DEFLECTED; } }',
        ),
      );
      const { workerHub } = makeWorkerHub({ arcHost: host });
      try {
        const first = workerHub.submitInbound({
          content: "start",
          metadata: { principal: ALICE_OWNER },
        });
        let runId = "";
        await runWrites.until(async () => {
          const [view] = await host.listRunViews();
          if (view?.stage !== "actioning" || view.lifecycle !== "deflected")
            return false;
          runId = view.arcRunId;
          return true;
        }, "run state");
        for (const count of [1, 2, 3]) {
          const channel = workerHub
            .submitInbound({
              content: "again",
              metadata: { principal: ALICE_OWNER },
            })
            [Symbol.asyncIterator]();
          const gate = (await channel.next()).value;
          if (gate?.kind !== "handshake-required")
            throw new Error("Expected reentry choice");
          await expect(
            workerHub.handshake(gate.handshakeId, {
              runChoice: { action: "join", arcRunId: runId },
            }),
          ).resolves.toEqual({ status: "ok" });
          expect((await channel.next()).value).toEqual({
            kind: "activated",
            arcRunId: runId,
            reactivationCount: count,
          });
          expect((await channel.next()).value).toEqual({
            kind: "handshake-settled",
            handshakeId: gate.handshakeId,
            outcome: "proceeded",
          });
          expect((await channel.next()).done).toBe(true);
          expect(await host.getRunView(runId)).toMatchObject({
            stage: "actioning",
            lifecycle: "deflected",
            reactivationCount: count,
          });
        }
        // The initial channel was buffered while three later activations settled.
        expect(await drainLifecycle(first)).toEqual([
          { kind: "activated", arcRunId: runId, reactivationCount: 0 },
        ]);
        const deflectedWrites = putState.mock.calls
          .filter(
            ([, state]) =>
              state.arcRunId === runId && state.lifecycle === "deflected",
          )
          .map(([, state]) => state.reactivationCount);
        expect(deflectedWrites).toEqual([0, 1, 2, 3]);
        await workerHub.stop();
        await host.stop();
        const restored = await createTestArcHost({ store });
        workEventsFor(restored).close();
        try {
          expect(await restored.getRunView(runId)).toMatchObject({
            lifecycle: "deflected",
            reactivationCount: 3,
          });
          expect(await restored.listRunViews()).toEqual([
            await restored.getRunView(runId),
          ]);
          expect(await restored.getRunView("missing")).toBeUndefined();
          expect(
            await restored.begin({
              arcRunId: runId,
            }),
          ).toEqual([]);
        } finally {
          await restored.stop();
        }
      } finally {
        await workerHub.stop();
        await host.stop();
      }
    },
  );

  it.each(["completed", "poisoned"] as const)(
    "keeps buffered activation and join identities when a later activation becomes %s",
    async (terminal) => {
      const host = await createTestArcHost({
        store: new InMemoryArcHostStore(),
      });
      const runWrites = observeRuns(host);
      workEventsFor(host).close();
      await host.registerArc(
        "association",
        parse(
          '"arc"; function Main() { this.trigger = () => true; this.forgetfulEntry = true; $enter(Wait); function Wait() { this.guard = () => { if (!judge("proceed")) return State.DEFLECTED; }; $instruct("finish"); } }',
        ),
      );
      const release = deferred();
      let guards = 0;
      const working = deferred();
      const { workerHub } = makeWorkerHub({
        arcHost: host,
        workers: {
          [DEFAULT_WORKER_ROLE]: async (task) => {
            if (task.kind === "semantic") {
              const proceed = ++guards >= 3;
              return {
                outcome: "completed",
                semantic: {
                  judgments: Object.fromEntries(
                    task.requests
                      .filter((request) => request.kind === "judgment")
                      .map((request) => [request.briefId, proceed]),
                  ),
                },
              };
            }
            working.resolve();
            await release.promise;
            return terminal === "completed"
              ? { outcome: "completed" }
              : { error: "failed", code: "test", message: "failed" };
          },
        },
      });
      try {
        const original = workerHub.submitInbound({
          content: "start",
          metadata: { principal: ALICE_OWNER },
        });
        let runId = "";
        await runWrites.until(async () => {
          const [view] = await host.listRunViews();
          if (view?.stage !== "actioning" || view.lifecycle !== "deflected")
            return false;
          runId = view.arcRunId;
          return true;
        }, "run state");
        for (const count of [1, 2]) {
          const channel = workerHub
            .submitInbound({
              content: "retry",
              metadata: { principal: ALICE_OWNER },
            })
            [Symbol.asyncIterator]();
          const gate = (await channel.next()).value;
          if (gate?.kind !== "handshake-required")
            throw new Error("Expected choice");
          await workerHub.handshake(gate.handshakeId, {
            runChoice: { action: "join", arcRunId: runId },
          });
          expect((await channel.next()).value).toEqual({
            kind: "activated",
            arcRunId: runId,
            reactivationCount: count,
          });
          if (count === 2) await working.promise;
          else
            await runWrites.until(
              async () =>
                (await host.getRunView(runId))?.stage === "actioning" &&
                (await host.listRunViews()).some(
                  (view) =>
                    view.stage === "actioning" &&
                    view.lifecycle === "deflected",
                ),
              "deflected",
            );
        }
        const joinChannel = workerHub
          .submitInbound({
            content: "attach",
            metadata: { principal: ALICE_OWNER },
          })
          [Symbol.asyncIterator]();
        const gate = (await joinChannel.next()).value;
        if (gate?.kind !== "handshake-required")
          throw new Error("Expected active join choice");
        await workerHub.handshake(gate.handshakeId, {
          runChoice: { action: "join", arcRunId: runId },
        });
        release.resolve();
        await runWrites.until(
          async () =>
            (await host.listRunViews()).some(
              (view) =>
                view.stage === "actioning" && view.lifecycle === terminal,
            ),
          "run state",
        );
        expect(await drainLifecycle(original)).toEqual([
          { kind: "activated", arcRunId: runId, reactivationCount: 0 },
        ]);
        expect((await joinChannel.next()).value).toMatchObject({
          kind: "joined",
          arcRunId: runId,
          reactivationCount: 2,
        });
        expect(await host.getRunView(runId)).toMatchObject({
          lifecycle: terminal,
          reactivationCount: 2,
        });
      } finally {
        release.resolve();
        await workerHub.stop();
        await host.stop();
      }
    },
  );

  it.each(["completed", "deflected", "poisoned"] as const)(
    "run.control-inactive preserves %s execution on targeted entry and reconstruction",
    async (lifecycle) => {
      const store = new InMemoryArcHostStore();
      const replayStore = new InMemoryReplayStore();
      const host = await createTestArcHost({ store, replayStore });
      await host.registerArc(
        "inactive-entry",
        parse(
          lifecycle === "deflected"
            ? `"arc"; function Main() { this.trigger = () => true; this.forgetfulEntry = true; $enter(Wait); function Wait() { this.guard = () => State.DEFLECTED; } }`
            : `"arc"; function Main() { this.trigger = () => true; $instruct("final"); }`,
        ),
      );
      const dialog: Dialog = { cursor: { user: 0, self: 0 }, lastTurns: [] };
      const driver = await beginActivatedDriver(host, dialog);
      const terminal =
        lifecycle === "deflected"
          ? driver.frontier
          : await advanceView(
              driver,
              lifecycle === "completed"
                ? {
                    reports: [],
                    instructionCoverage: {
                      [taskId(driver.frontier.tasks[0]!)]: "applied",
                    },
                  }
                : {
                    instructionCoverage: {},
                    reports: [
                      {
                        error: "failed",
                        code: "test-failure",
                        message: "failed",
                      },
                    ],
                  },
            );
      const id = driver.arcRunId;
      const state = await store.getState(arcRunKey(id));
      expect(state?.lifecycle).toBe(lifecycle);
      const replay = await replayStore.listSteps(id);
      const checkpoints = await replayStore.listCheckpoints(id);
      const events = await workEventsFor(host).list(id);
      const write = vi.spyOn(store, "putState");
      const append = vi.spyOn(replayStore, "appendStep");
      const checkpoint = vi.spyOn(replayStore, "putCheckpoint");
      const restarted = await createTestArcHost({
        store,
        replayStore,
        workEvents: workEventsFor(host),
      });
      const readHistory = vi.spyOn(historyFor(host), "endCursor");
      try {
        for (const entry of [host, restarted]) {
          await expect(entry.begin({ arcRunId: id })).resolves.toEqual([]);
          await expect(
            entry.advanceTrigger(
              {
                kind: "trigger",
                arcRunId: id,
                frontier: terminal,
                signal: new AbortController().signal,
              }.arcRunId,
              { reports: [] },
            ),
          ).resolves.toEqual([]);
          expect(await store.getState(arcRunKey(id))).toEqual(state);
          expect(await replayStore.listSteps(id)).toEqual(replay);
          expect(await replayStore.listCheckpoints(id)).toEqual(checkpoints);
          expect(await workEventsFor(host).list(id)).toEqual(events);
        }
        expect(readHistory).not.toHaveBeenCalled();
        expect(write).not.toHaveBeenCalled();
        expect(append).not.toHaveBeenCalled();
        expect(checkpoint).not.toHaveBeenCalled();
        const next = await host.advanceAction(id, terminal.frontierId, {
          instructionCoverage: {},

          reports: [],
        });
        if (next.kind !== "action") throw new Error("Expected action");
        expect(next.frontier).toBe(terminal);
      } finally {
        write.mockRestore();
        append.mockRestore();
        checkpoint.mockRestore();
        host.stop();
        restarted.stop();
      }
    },
  );

  it("run.control-inactive rechecks lifecycle after targeted begin waits for final settlement", async () => {
    const store = new InMemoryArcHostStore();
    const replayStore = new InMemoryReplayStore();
    const time = makeControlledTime();
    const host = await createTestArcHost({ store, replayStore, ...time });
    await host.registerArc(
      "queued-entry",
      parse(
        `"arc"; import Time from "host:time"; function Main() { this.trigger = () => true; Time.$addTimeout(5000, "deadline"); $instruct("final"); }`,
      ),
    );
    const dialog: Dialog = { cursor: { user: 0, self: 0 }, lastTurns: [] };
    const driver = await beginActivatedDriver(host, dialog);
    const id = driver.arcRunId;
    const atCommit = deferred();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const putState = store.putState.bind(store);
    const write = vi
      .spyOn(store, "putState")
      .mockImplementation(async (key, state) => {
        if (state.lifecycle === "completed") {
          atCommit.resolve();
          await gate;
        }
        await putState(key, state);
      });
    let baseline!: {
      state: unknown;
      replay: unknown;
      checkpoints: unknown;
      events: unknown;
      deadlines: number;
    };
    const settlement = host
      .advanceAction(id, driver.frontier.frontierId, {
        reports: [],

        instructionCoverage: { [taskId(driver.frontier.tasks[0]!)]: "applied" },
      })
      .then(async (terminal) => {
        baseline = {
          state: await store.getState(arcRunKey(id)),
          replay: await replayStore.listSteps(id),
          checkpoints: await replayStore.listCheckpoints(id),
          events: await workEventsFor(host).list(id),
          deadlines: time.pendingCount,
        };
        return terminal;
      });
    await atCommit.promise;
    expect((await store.getState(arcRunKey(id)))?.lifecycle).toBe("active");
    const append = vi.spyOn(replayStore, "appendStep");
    const checkpoint = vi.spyOn(replayStore, "putCheckpoint");
    const serializing = deferred();
    const serialize = KeyedSerializer.prototype.run;
    const serialized = vi
      .spyOn(KeyedSerializer.prototype, "run")
      .mockImplementation(function (this: KeyedSerializer<string>, key, task) {
        if (key === id) serializing.resolve();
        return serialize.call(this, key, task);
      });
    const start = vi.spyOn(Runtime.prototype, "start");
    const readHistory = vi.spyOn(historyFor(host), "endCursor");
    let began = false;
    const queued = host.begin({ arcRunId: id }).then((steps) => {
      began = true;
      return steps;
    });
    try {
      await serializing.promise;
      expect(began).toBe(false);
      expect((await store.getState(arcRunKey(id)))?.lifecycle).toBe("active");
      release();
      const terminal = await settlement;
      await expect(queued).resolves.toEqual([]);
      expect(readHistory).not.toHaveBeenCalled();
      expect(start).not.toHaveBeenCalled();
      expect(write).toHaveBeenCalledTimes(1);
      expect(append).not.toHaveBeenCalled();
      expect(checkpoint).not.toHaveBeenCalled();
      expect(await store.getState(arcRunKey(id))).toEqual(baseline.state);
      expect(await replayStore.listSteps(id)).toEqual(baseline.replay);
      expect(await replayStore.listCheckpoints(id)).toEqual(
        baseline.checkpoints,
      );
      expect(await workEventsFor(host).list(id)).toEqual(baseline.events);
      expect(time.pendingCount).toBe(baseline.deadlines);
      if (terminal.kind !== "action") throw new Error("Expected action");
      expect(terminal.frontier.status).toBe("completed");
      const retained = await host.advanceAction(
        id,
        terminal.frontier.frontierId,
        {
          instructionCoverage: {},

          reports: [],
        },
      );
      if (retained.kind !== "action") throw new Error("Expected action");
      expect(retained.frontier).toBe(terminal.frontier);
    } finally {
      release();
      serialized.mockRestore();
      start.mockRestore();
      write.mockRestore();
      append.mockRestore();
      checkpoint.mockRestore();
      host.stop();
    }
  });

  it("run.control-inactive retires failed execution while preserving terminal commit", async () => {
    const store = new InMemoryArcHostStore();
    const host = await createTestArcHost({ store });
    await host.registerArc(
      "failed-commit",
      parse(
        `"arc"; function Main() { this.trigger = () => true; $instruct("final"); }`,
      ),
    );
    const dialog: Dialog = { cursor: { user: 0, self: 0 }, lastTurns: [] };
    const driver = await beginActivatedDriver(host, dialog);
    const failure = new Error("commit acknowledgement failed");
    const put = store.putState.bind(store);
    const write = vi
      .spyOn(store, "putState")
      .mockImplementation(async (key, state) => {
        await put(key, state);
        if (state.lifecycle === "completed") throw failure;
      });
    const readHistory = vi.spyOn(historyFor(host), "endCursor");
    try {
      await expect(
        host.advanceAction(driver.arcRunId, driver.frontier.frontierId, {
          reports: [],

          instructionCoverage: {
            [taskId(driver.frontier.tasks[0]!)]: "applied",
          },
        }),
      ).rejects.toBe(failure);
      const state = await store.getState(arcRunKey(driver.arcRunId));
      expect(state?.lifecycle).toBe("completed");
      const events = await workEventsFor(host).list(driver.arcRunId);
      write.mockClear();
      readHistory.mockClear();
      await expect(host.begin({ arcRunId: driver.arcRunId })).resolves.toEqual(
        [],
      );
      await expect(
        host.advanceAction(driver.arcRunId, driver.frontier.frontierId, {
          instructionCoverage: {},

          reports: [],
        }),
      ).rejects.toThrow(
        "Begin action execution before advancing its frontier.",
      );
      expect(await store.getState(arcRunKey(driver.arcRunId))).toEqual(state);
      expect(await workEventsFor(host).list(driver.arcRunId)).toEqual(events);
      expect(write).not.toHaveBeenCalled();
      expect(readHistory).not.toHaveBeenCalled();
    } finally {
      write.mockRestore();
      host.stop();
    }
  });

  it("lists live stages once with owner filtering and drops ephemeral views on restart without writes", async () => {
    const store = new InMemoryArcHostStore();
    const host = await createTestArcHost({ store });
    await host.registerArc(
      "live-views",
      parse(
        `"arc"; function Main() { this.trigger = () => judge(\`ready\`); $instruct("Work"); }`,
      ),
    );
    const dialog: Dialog = { cursor: { user: 0, self: 0 }, lastTurns: [] };
    const [step] = await host.begin({
      principal: ALICE_OWNER,
      message: userMessage(dialog),
    });
    if (step?.kind !== "trigger") throw new Error("Expected trigger");
    expect(await host.getRunView(step.arcRunId)).toMatchObject({
      stage: "triggering",
      ownerPrincipal: ALICE_OWNER,
    });
    expect(await host.listRunViews(ALICE_OWNER)).toHaveLength(1);
    expect(await host.listRunViews("other")).toEqual([]);
    expect(await store.getState(arcRunKey(step.arcRunId))).toBeUndefined();
    const restarted = await createTestArcHost({ store });
    expect(await restarted.listRunViews()).toEqual([]);
    expect(await restarted.getRunView(step.arcRunId)).toBeUndefined();
  });

  it("starts a scope:'arc' activation with a registered workspace path", async () => {
    const store = new InMemoryArcHostStore();
    const arcHost = await createTestArcHost({ store });
    const registeredWorkspacePath = "registered-stock-workspace";
    const expectedWorkspacePath = resolve(registeredWorkspacePath);
    await arcHost.registerArc(
      "stock-research",
      parse(GREET_SOURCE),
      { workspaceScope: "arc", bundle: {}, contextIsolation: "role" },
      { workspacePath: registeredWorkspacePath },
    );
    const dialog: Dialog = {
      cursor: { user: 1, self: 0 },
      lastTurns: [{ role: "user", message: "research FIX" }],
    };

    const begun = await beginActivation(arcHost, dialog, {
      clientId: "client-1",
      principal: ALICE_OWNER,
    });

    const driver = expectSoleDriver(begun);
    await expect(store.getState(arcRunKey(driver.arcRunId))).resolves.toEqual(
      expect.objectContaining({
        ownerPrincipal: ALICE_OWNER,
        workspacePath: expectedWorkspacePath,
      }),
    );
  });

  it("persists a resolved workspace path for run-scoped activations", async () => {
    const artifactRoot = await makeTestDirectory("arcade-run-root-");
    const store = new InMemoryArcHostStore();
    const arcHost = await createTestArcHost({ store, artifactRoot });
    await arcHost.registerArc(
      "stock-research",
      parse(GREET_SOURCE),
      { workspaceScope: "run", bundle: {}, contextIsolation: "role" },
      { workspacePath: "/tmp/ignored-run-scope-workspace" },
    );
    const dialog: Dialog = {
      cursor: { user: 1, self: 0 },
      lastTurns: [{ role: "user", message: "research FIX" }],
    };

    const begun = await beginActivation(arcHost, dialog, {
      clientId: "client-1",
      principal: ALICE_OWNER,
    });

    const driver = expectSoleDriver(begun);
    const expectedWorkspacePath = join(
      artifactRoot,
      driver.arcRunId.replaceAll(":", "-"),
    );
    await expect(store.getState(arcRunKey(driver.arcRunId))).resolves.toEqual(
      expect.objectContaining({
        workspacePath: expectedWorkspacePath,
      }),
    );
  });

  it("lists run views newest first, and across every owner when unfiltered", async () => {
    const store = new InMemoryArcHostStore();
    const arcHost = await createTestArcHost({ store });
    await arcHost.registerArc("stock-research", parse(GREET_SOURCE));
    const dialog: Dialog = {
      cursor: { user: 1, self: 0 },
      lastTurns: [{ role: "user", message: "research FIX" }],
    };
    const begun = await beginActivation(arcHost, dialog, {
      clientId: "client-1",
      principal: ALICE_OWNER,
    });
    const driver = expectSoleDriver(begun);
    const base = await store.getState(arcRunKey(driver.arcRunId));
    if (!base) throw new Error("expected persisted run state");

    // Clone the activated run into two more, with owners and update times
    // chosen so listing order cannot coincide with insertion order.
    await store.putState(arcRunKey("arc-run:bob-oldest"), {
      ...base,
      arcRunId: "arc-run:bob-oldest",
      ownerPrincipal: "bob",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    await store.putState(arcRunKey("arc-run:alice-newest"), {
      ...base,
      arcRunId: "arc-run:alice-newest",
      ownerPrincipal: ALICE_OWNER,
      updatedAt: "2026-06-01T00:00:00.000Z",
    });
    await store.putState(arcRunKey(driver.arcRunId), {
      ...base,
      updatedAt: "2026-03-01T00:00:00.000Z",
    });

    // No owner argument lists every principal's runs, newest updatedAt first.
    await expect(
      arcHost.listRunViews().then((views) => views.map((v) => v.arcRunId)),
    ).resolves.toEqual([
      "arc-run:alice-newest",
      driver.arcRunId,
      "arc-run:bob-oldest",
    ]);
    // An owner argument filters to that principal, keeping the same order.
    await expect(
      arcHost
        .listRunViews(ALICE_OWNER)
        .then((views) => views.map((v) => v.arcRunId)),
    ).resolves.toEqual(["arc-run:alice-newest", driver.arcRunId]);
    await expect(
      arcHost.listRunViews("bob").then((views) => views.map((v) => v.arcRunId)),
    ).resolves.toEqual(["arc-run:bob-oldest"]);
  });

  it("returns the workspace path and bundle for a run, live and from persisted state", async () => {
    const store = new InMemoryArcHostStore();
    const arcHost = await createTestArcHost({ store });
    const policy = {
      workspaceScope: "arc",
      bundle: { docs: "/srv/docs" },
      contextIsolation: "role",
    } as const;
    await arcHost.registerArc("stock-research", parse(GREET_SOURCE), policy, {
      workspacePath: "/tmp/alice-stock-workspace",
    });
    const dialog: Dialog = {
      cursor: { user: 1, self: 0 },
      lastTurns: [{ role: "user", message: "research FIX" }],
    };
    const begun = await beginActivation(arcHost, dialog, {
      clientId: "client-1",
      principal: ALICE_OWNER,
    });
    const { arcRunId } = expectSoleDriver(begun);

    // The live action session answers with the run's workspace and the arc's
    // bundle, resolved from the registered policy.
    await expect(arcHost.getRunWorkspaceContext(arcRunId)).resolves.toEqual({
      workspacePath: "/tmp/alice-stock-workspace",
      workspaceBundle: { docs: "/srv/docs" },
      reactivationCount: 0,
    });

    // A fresh service over the same store holds no live session, so the same
    // question is answered from persisted run state instead.
    const restarted = await createTestArcHost({ store });
    await restarted.registerArc("stock-research", parse(GREET_SOURCE), policy, {
      workspacePath: "/tmp/alice-stock-workspace",
    });
    await expect(restarted.getRunWorkspaceContext(arcRunId)).resolves.toEqual({
      workspacePath: "/tmp/alice-stock-workspace",
      workspaceBundle: { docs: "/srv/docs" },
      reactivationCount: 0,
    });
  });

  it("reads workspace context from the live trigger session before run state exists", async () => {
    const artifactRoot = await makeTestDirectory("arcade-probe-root-");
    const store = new InMemoryArcHostStore();
    const arcHost = await createTestArcHost({ store, artifactRoot });
    await arcHost.registerArc(
      "stock-research",
      parse(`
"arc";

function Stock() {
  this.trigger = () => {
    return judge(\`user wants stock research\`);
  };
  $instruct(\`Handle stock research.\`);
}
`),
      {
        workspaceScope: "arc",
        bundle: { docs: "/srv/docs" },
        contextIsolation: "role",
      },
      { workspacePath: "/tmp/registered-stock-workspace" },
    );
    const dialog: Dialog = {
      cursor: { user: 1, self: 0 },
      lastTurns: [{ role: "user", message: "start stock research" }],
    };
    const begun = await beginActivation(arcHost, dialog, {
      clientId: "client-1",
      principal: ALICE_OWNER,
    });
    const trig = expectSoleTrigger(begun);

    // The probe has not activated, so nothing is persisted under its id — the
    // live trigger session supplies the captured bundle. The host resolves the
    // process directory used by trigger work before a real run adopts its workspace.
    await expect(
      store.getState(arcRunKey(trig.arcRunId)),
    ).resolves.toBeUndefined();
    await expect(
      arcHost.getRunWorkspaceContext(trig.arcRunId),
    ).resolves.toEqual({
      workspacePath: process.cwd(),
      workspaceBundle: { docs: "/srv/docs" },
      reactivationCount: 0,
    });

    // Without that live session the persisted branch has nothing to read.
    const restarted = await createTestArcHost({ store });
    await expect(
      restarted.getRunWorkspaceContext(trig.arcRunId),
    ).rejects.toThrow(/no workspace context/);
  });

  it("prunes an abandoned run workspace and keeps the live one", async () => {
    const artifactRoot = await makeTestDirectory("arcade-prune-live-");
    const store = new InMemoryArcHostStore();
    const arcHost = await createTestArcHost({ store, artifactRoot });
    await arcHost.registerArc("stock-research", parse(GREET_SOURCE));
    const dialog: Dialog = {
      cursor: { user: 1, self: 0 },
      lastTurns: [{ role: "user", message: "research FIX" }],
    };
    const begun = await beginActivation(arcHost, dialog, {
      clientId: "client-1",
      principal: ALICE_OWNER,
    });
    const { arcRunId } = expectSoleDriver(begun);
    const liveDir = join(artifactRoot, arcRunId.replaceAll(":", "-"));
    await mkdir(liveDir, { recursive: true });
    // A leftover from a trigger probe: shaped like a run workspace, but no run
    // state ever claimed the id.
    const orphanDir = join(
      artifactRoot,
      "arc-run-4f1d2c3b-9a8e-47d6-8b5a-1e2f3a4b5c6d",
    );
    await mkdir(orphanDir, { recursive: true });

    await expect(arcHost.pruneOrphanedRunWorkspaces()).resolves.toBe(1);

    await expect(readdir(artifactRoot)).resolves.toEqual([
      arcRunId.replaceAll(":", "-"),
    ]);
  });

  it("keeps a workspace directory that fails any pruning guard", async () => {
    const artifactRoot = await makeTestDirectory("arcade-prune-guards-");
    const arcHost = await createTestArcHost({
      store: new InMemoryArcHostStore(),
      artifactRoot,
    });

    // Named as a run workspace and unclaimed, but holding content.
    const nonEmpty = join(
      artifactRoot,
      "arc-run-11111111-2222-3333-4444-555555555555",
    );
    await mkdir(nonEmpty, { recursive: true });
    await writeFile(join(nonEmpty, "report.md"), "findings");
    // Empty and unclaimed, but not named the way run workspaces are named —
    // an arc-scoped or discovered workspace parked under the artifact root.
    const foreign = join(artifactRoot, "alice-investments");
    await mkdir(foreign, { recursive: true });

    await expect(arcHost.pruneOrphanedRunWorkspaces()).resolves.toBe(0);

    await expect(
      readdir(artifactRoot).then((names) => names.sort()),
    ).resolves.toEqual([
      "alice-investments",
      "arc-run-11111111-2222-3333-4444-555555555555",
    ]);
    await expect(readFile(join(nonEmpty, "report.md"), "utf8")).resolves.toBe(
      "findings",
    );
  });

  it("reports nothing pruned when the artifact root does not exist", async () => {
    const root = await makeTestDirectory("arcade-prune-absent-");
    const arcHost = await createTestArcHost({
      store: new InMemoryArcHostStore(),
      artifactRoot: join(root, "never-created"),
    });

    await expect(arcHost.pruneOrphanedRunWorkspaces()).resolves.toBe(0);
  });

  it("returns idle when no registered Arc triggers for the dialog", async () => {
    const store = new InMemoryArcHostStore();
    const arcHost = await createTestArcHost({ store });
    await arcHost.registerArc(
      "greeting",
      parse(`"arc"; function Greet() {
      this.trigger = () => Dialog.lastUserMessage == "hello";
      $instruct("Reply.");
    }`),
    );
    await expect(
      arcHost.begin({
        principal: ALICE_OWNER,
        message: userMessage("goodbye"),
      }),
    ).resolves.toEqual([]);
    await expect(collectArcRunStates(store)).resolves.toEqual([]);
    const matched = expectSoleDriver(
      await arcHost.begin({
        principal: ALICE_OWNER,
        message: userMessage("hello"),
      }),
    );
    await expect(collectArcRunStates(store)).resolves.toEqual([
      matched.arcRunId,
    ]);
  });

  it("projects the activating message for an instruction and commits coverage", async () => {
    const arcHost = await makeArcHostWithSource("greet", GREET_SOURCE);
    const dialog = {
      cursor: { user: 0, self: 0 },
      lastTurns: [{ role: "user" as const, message: "hi" }],
    };

    const driver = await beginActivatedDriver(arcHost, dialog);
    const begun = driver.frontier;

    expect(begun.status).toBe("ready");
    expect(begun.tasks).toEqual([
      expect.objectContaining({
        role: "greeter",
        texts: ["Welcome the user warmly."],
        arcRunId: driver.arcRunId,
        dialog: { ...dialog, cursor: { user: 1, self: 0 }, view: "greeter" },
      }),
    ]);
    await arcHost.recordMessage(driver.arcRunId, {
      from: { kind: "role", role: "greeter" },
      to: { kind: "audience", name: "originator" },
      content: "Welcome.",
    });

    const committed = await advanceView(driver, {
      reports: [],
      instructionCoverage: {
        [taskId(begun.tasks[0]!)]: "applied",
      },
    });

    expect(committed.status).toBe("completed");
  });

  it("keeps explicit run lifecycles on the action driver path", async () => {
    const arcHost = await makeArcHostWithSource("greet", GREET_SOURCE);
    const dialog: Dialog = {
      cursor: { user: 0, self: 0 },
      lastTurns: [{ role: "user", message: "hi" }],
    };

    const driver = await beginActivatedDriver(arcHost, dialog);
    expect(driver.kind).toBe("action");
    if (driver.kind !== "action") return;

    const advanced = await driver.advance({
      input: {
        reports: [],
        instructionCoverage: {
          [taskId(driver.frontier.tasks[0]!)]: "applied",
        },
      },
    });
    expect(advanced.kind).toBe("action");
    expect(advanced.driver.frontier.status).toBe("completed");
  });

  it("poisons a run when worker feedback reports failure", async () => {
    const store = new InMemoryArcHostStore();
    const { logger, records } = createCapturingLogger("info");
    const arcHost = await createTestArcHost({ store, logger });
    await arcHost.registerArc("greet", parse(GREET_SOURCE));
    const dialog: Dialog = {
      cursor: { user: 0, self: 0 },
      lastTurns: [{ role: "user", message: "hi" }],
    };

    const begun = await beginActivation(arcHost, dialog, {
      principal: ALICE_OWNER,
    });
    const driver = new StepDriver(arcHost, expectSoleDriver(begun));

    const advanced = await driver.advance({
      input: {
        reports: [
          {
            error: "failed",
            code: "worker-timeout",
            message: "Worker timed out.",
          },
          {
            error: "failed",
            code: "provider-failed",
            message: "Provider refused work.",
          },
        ],
        instructionCoverage: {
          [taskId(driver.frontier.tasks[0]!)]: "failed",
        },
      },
    });

    expect(advanced.kind).toBe("action");
    expect(advanced.driver.frontier.status).toBe("poisoned");
    expect(advanced.driver.frontier.issues).toEqual([
      expect.objectContaining({
        kind: "poisoned-traversal",
        reasonCode: "worker-timeout",
        reason: "Worker timed out.",
      }),
    ]);
    // The poison reports the first failure; the log keeps the other.
    expect(
      records.filter(
        (record) => record.event === "arc_host.feedback.unacknowledged",
      ),
    ).toEqual([
      expect.objectContaining({
        move: "poison",
        briefIds: [],
        failures: [
          { code: "provider-failed", message: "Provider refused work." },
        ],
      }),
    ]);
    await expect(store.getState(arcRunKey(driver.arcRunId))).resolves.toEqual(
      expect.objectContaining({ lifecycle: "poisoned" }),
    );
  });

  it("keeps ready trigger work out of durable run state", async () => {
    const store = new InMemoryArcHostStore();
    const arcHost = await createTestArcHost({ store });
    await arcHost.registerArc(
      "ready",
      parse(`
"arc";

function CheckReady() {
  this.hostParams = {
    workerRole: "judge-runner",
  };
  this.trigger = () => {
    return judge(\`is the user ready\`);
  };
  $instruct(\`Welcome.\`);
}
`),
    );
    const dialog = {
      cursor: { user: 1, self: 0 },
      lastTurns: [{ role: "user" as const, message: "hi" }],
    };

    const begun = await beginActivation(arcHost, dialog, {
      principal: ALICE_OWNER,
    });

    const trig = expectSoleTrigger(begun);
    await expect(
      store.getState(arcRunKey(trig.arcRunId)),
    ).resolves.toBeUndefined();
  });

  it("persists trigger deps with activated run state and run views", async () => {
    const store = new InMemoryArcHostStore();
    const arcHost = await createTestArcHost({ store });
    await arcHost.registerArcs([
      {
        source: "main",
        document: parse(`
"arc";
import { Helper } from "helper";

function Main() {
  this.trigger = () => {
    return true;
  };
  $enter(Helper);
}
`),
      },
      {
        source: "helper",
        document: parse(`
"arc";

function Helper() {
  this.hostParams = {
    workerRole: "helper",
  };
  $instruct(\`Help.\`);
}
`),
      },
    ]);

    const driver = await beginActivatedDriver(arcHost, {
      cursor: { user: 0, self: 0 },
      lastTurns: [],
    });
    const begun = driver.frontier;

    expect(begun.deps).toEqual([
      toArcRef("main", "Main"),
      toArcRef("helper", "Helper"),
    ]);
    expect(begun.snapshotId).toMatch(/^arc-snapshot:/);
    await advanceView(driver, {
      reports: [],
      instructionCoverage: {
        [taskId(begun.tasks[0]!)]: "applied",
      },
    });
    const state = await store.getState(arcRunKey(driver.arcRunId));
    expect(state?.deps).toEqual(begun.deps);
    expect(state?.snapshotId).toBe(begun.snapshotId);
    const snapshot = await store.getArcDocumentSnapshot(state!.snapshotId);
    expect(snapshot?.documents).toHaveLength(2);
  });

  it("uses only the activating root manifest as the imported-node isolation floor", async () => {
    const mainSource = `
"arc";
import { Helper } from "helper";

function Main() {
  this.trigger = () => true;
  $enter(Helper);
}
`;
    const helperSource = `
"arc";

function Helper() {
  this.hostParams = {
    workerRole: "helper",
    contextIsolation: "role",
  };
  $instruct(\`Help.\`);
}
`;
    const nodeFloorStore = new InMemoryArcHostStore();
    const nodeFloorHost = await createTestArcHost({ store: nodeFloorStore });
    await nodeFloorHost.registerArcs([
      {
        source: "main",
        document: parse(mainSource),
        manifest: {
          workspaceScope: "run",
          bundle: {},
          contextIsolation: "node",
        },
      },
      {
        source: "helper",
        document: parse(helperSource),
        manifest: {
          workspaceScope: "run",
          bundle: {},
          contextIsolation: "role",
        },
      },
    ]);

    const nodeFloorRun = await beginActivatedDriver(nodeFloorHost, {
      cursor: { user: 0, self: 0 },
      lastTurns: [],
    });
    expect(nodeFloorRun.frontier.tasks[0]).toMatchObject({
      kind: "instruction",
      contextIsolation: "node",
      sourceRef: "node:helper:Helper",
    });
    await expect(
      nodeFloorStore.getState(arcRunKey(nodeFloorRun.arcRunId)),
    ).resolves.toEqual(expect.objectContaining({ contextIsolation: "node" }));

    const roleFloorStore = new InMemoryArcHostStore();
    const roleFloorHost = await createTestArcHost({ store: roleFloorStore });
    await roleFloorHost.registerArcs([
      {
        source: "main",
        document: parse(mainSource),
        manifest: {
          workspaceScope: "run",
          bundle: {},
          contextIsolation: "role",
        },
      },
      {
        source: "helper",
        document: parse(helperSource),
        manifest: {
          workspaceScope: "run",
          bundle: {},
          contextIsolation: "node",
        },
      },
    ]);

    const roleFloorRun = await beginActivatedDriver(roleFloorHost, {
      cursor: { user: 0, self: 0 },
      lastTurns: [],
    });
    expect(roleFloorRun.frontier.tasks[0]).toMatchObject({
      kind: "instruction",
      contextIsolation: "role",
      sourceRef: "node:helper:Helper",
    });
    await expect(
      roleFloorStore.getState(arcRunKey(roleFloorRun.arcRunId)),
    ).resolves.toEqual(expect.objectContaining({ contextIsolation: "role" }));
  });

  it("promotes a node host parameter and keeps its action semantic task node-local", async () => {
    const arcHost = await createTestArcHost({
      store: new InMemoryArcHostStore(),
    });
    await arcHost.registerArc(
      "node-opt-in",
      parse(`
"arc";

function Main() {
  this.trigger = () => true;
  this.hostParams = {
    workerRole: "researcher",
    contextIsolation: "node",
  };
  if (judge(\`is the request ready\`)) {
    $instruct(\`Proceed.\`);
  }
}
`),
      { workspaceScope: "run", bundle: {}, contextIsolation: "role" },
    );

    const frontier = (
      await beginActivatedDriver(arcHost, {
        cursor: { user: 0, self: 0 },
        lastTurns: [],
      })
    ).frontier;
    const task = frontier.tasks[0]!;
    expect(task).toMatchObject({
      kind: "semantic",
      stage: "action",
      contextIsolation: "node",
    });
    if (task.kind !== "semantic") return;
    expect(new Set(task.requests.map((request) => request.sourceRef))).toEqual(
      new Set(["node:node-opt-in:Main"]),
    );
  });

  it("applies replacement manifest isolation only to fresh runs", async () => {
    const source = `
"arc";

function Main() {
  this.trigger = () => true;
  $enter(First);
  $enter(Second);

  function First() {
    this.hostParams = { workerRole: "worker" };
    $instruct(\`First.\`);
  }

  function Second() {
    this.hostParams = { workerRole: "worker" };
    $instruct(\`Second.\`);
  }
}
`;
    const store = new InMemoryArcHostStore();
    const arcHost = await createTestArcHost({ store });
    await arcHost.registerArc("policy-replacement", parse(source), {
      workspaceScope: "run",
      bundle: {},
      contextIsolation: "role",
    });
    const dialog: Dialog = {
      cursor: { user: 1, self: 0 },
      lastTurns: [{ role: "user", message: "run" }],
    };
    const existing = await beginActivatedDriver(arcHost, dialog);
    const firstTask = existing.frontier.tasks[0]!;
    expect(firstTask).toMatchObject({ contextIsolation: "role" });

    await arcHost.registerArc(
      "policy-replacement",
      parse(source),
      { workspaceScope: "run", bundle: {}, contextIsolation: "node" },
      { replace: true },
    );
    const continued = await advanceView(existing, {
      reports: [],
      instructionCoverage: { [taskId(firstTask)]: "applied" },
    });
    expect(continued.tasks[0]).toMatchObject({
      contextIsolation: "role",
      sourceRef: "node:policy-replacement:Main.Second",
    });
    await expect(store.getState(arcRunKey(existing.arcRunId))).resolves.toEqual(
      expect.objectContaining({ contextIsolation: "role" }),
    );

    const fresh = await beginActivatedDriver(arcHost, dialog, {
      principal: "bob",
    });
    expect(fresh.frontier.tasks[0]).toMatchObject({
      contextIsolation: "node",
      sourceRef: "node:policy-replacement:Main.First",
    });
    await expect(store.getState(arcRunKey(fresh.arcRunId))).resolves.toEqual(
      expect.objectContaining({ contextIsolation: "node" }),
    );
  });

  it("surfaces artifact instruction text as structured SemanticText", async () => {
    const arcHost = await createTestArcHost({
      store: new InMemoryArcHostStore(),
    });
    await arcHost.registerArc(
      "artifact",
      parse(`
"arc";

function Main() {
  this.trigger = () => {
    return true;
  };
  this.hostParams = {
    workerRole: "writer",
  };
  let log = Artifact("research/log.md");
  $instruct(\`Write findings to \${log}.\`);
}
`),
    );

    const begun = await beginActivatedView(arcHost, {
      cursor: { user: 0, self: 0 },
      lastTurns: [],
    });
    expect(begun.tasks).toEqual([
      expect.objectContaining({
        role: "writer",
        texts: [
          [
            { kind: "text", value: "Write findings to " },
            { kind: "artifact", path: "research/log.md" },
            { kind: "text", value: "." },
          ],
        ],
      }),
    ]);
  });

  it("counts Artifact host arguments without mistaking path records for Artifacts", async () => {
    const arcHost = await createTestArcHost({
      store: new InMemoryArcHostStore(),
    });
    await arcHost.registerHostModule(
      "files",
      hostModule(
        moduleHubFor(arcHost),
        hmd.define({
          save: (
            file = hmd.Artifact(),
            related = hmd.Array(hmd.Artifact()),
            record = hmd.Struct({ path: hmd.Str() }),
          ) => {},
        }),
        async () => undefined,
      ),
    );
    await arcHost.registerArc(
      "artifact-host-arguments",
      parse(`
"arc";

import Files from "host:files";

function Main() {
  this.trigger = () => {
    return true;
  };
  this.hostParams = {
    workerRole: "writer",
  };

  Files.$save(
    Artifact("reports/direct.md"),
    [Artifact("reports/nested.md")],
    { path: "reports/plain.md" },
  );
  $instruct(\`Done.\`);
}
`),
    );

    const driver = await beginActivatedDriver(arcHost, {
      cursor: { user: 0, self: 0 },
      lastTurns: [],
    });

    await expect(arcHost.getRunView(driver.arcRunId)).resolves.toEqual(
      expect.objectContaining({ artifactCount: 2 }),
    );
  });

  it("counts unique artifact paths as action briefs emit them", async () => {
    const arcHost = await createTestArcHost({
      store: new InMemoryArcHostStore(),
    });
    await arcHost.registerArc(
      "artifact-count",
      parse(`
"arc";

function Main() {
  this.trigger = () => {
    return true;
  };
  this.hostParams = {
    workerRole: "writer",
  };

  let shared = Artifact("notes/shared.md");
  let summary = Artifact("reports/summary.md");

  $enter(WriteNote);
  $enter(ReadNote);

  function WriteNote() {
    let local = Artifact("scratch/local.md");
    $instruct(\`Write \${shared} and \${local}.\`);
  }

  function ReadNote() {
    $instruct(\`Read \${shared} and update \${summary}.\`);
  }
}
`),
    );
    const dialog = {
      cursor: { user: 0, self: 0 },
      lastTurns: [],
    };

    const driver = await beginActivatedDriver(arcHost, dialog);

    const first = await arcHost.getRunView(driver.arcRunId);
    if (first?.stage !== "actioning" || !first.generation)
      throw new Error("Expected a live generation");
    expect(first.artifactCount).toBe(2);

    await advanceView(driver, {
      reports: [],
      instructionCoverage: {
        [taskId(driver.frontier.tasks[0]!)]: "applied",
      },
    });

    const second = await arcHost.getRunView(driver.arcRunId);
    expect(second).toMatchObject({
      artifactCount: 3,
      generation: first.generation,
    });
    expect(await arcHost.listRunViews(ALICE_OWNER)).toEqual([second]);
  });

  it("keeps one artifact path reachable across writer and reader nodes", async () => {
    const workspacePath = await makeTestDirectory("arcade-artifacts-");
    const arcHost = await createTestArcHost({
      store: new InMemoryArcHostStore(),
    });
    await arcHost.registerArc(
      "artifact-flow",
      parse(`
"arc";

function Main() {
  this.trigger = () => {
    return true;
  };

  let note = Artifact("notes/shared.md");

  $enter(WriteNote);
  $enter(ReadNote);

  function WriteNote() {
    this.hostParams = {
      workerRole: "writer",
    };
    $instruct(\`Write the note into \${note}.\`);
  }

  function ReadNote() {
    this.hostParams = {
      workerRole: "reader",
    };
    $instruct(\`Read the note from \${note}.\`);
  }
}
`),
    );
    const dialog = {
      cursor: { user: 0, self: 0 },
      lastTurns: [],
    };
    const driver = await beginActivatedDriver(arcHost, dialog);
    const begun = driver.frontier;

    expect(begun.tasks).toEqual([
      expect.objectContaining({
        role: "writer",
        texts: [
          [
            { kind: "text", value: "Write the note into " },
            { kind: "artifact", path: "notes/shared.md" },
            { kind: "text", value: "." },
          ],
        ],
      }),
    ]);
    await mkdir(join(workspacePath, "notes"), { recursive: true });
    const notePath = join(workspacePath, "notes", "shared.md");
    await writeFile(notePath, "artifact text from writer", "utf8");

    const committed = await advanceView(driver, {
      reports: [],
      instructionCoverage: {
        [taskId(begun.tasks[0]!)]: "applied",
      },
    });

    expect(await readFile(notePath, "utf8")).toBe("artifact text from writer");
    expect(committed.tasks).toEqual([
      expect.objectContaining({
        role: "reader",
        texts: [
          [
            { kind: "text", value: "Read the note from " },
            { kind: "artifact", path: "notes/shared.md" },
            { kind: "text", value: "." },
          ],
        ],
      }),
    ]);
  });

  it("begins a run without requiring a live frontier", async () => {
    const arcHost = await makeArcHostWithSource("greet", GREET_SOURCE);

    const begun = await beginActivatedView(arcHost, {
      cursor: { user: 0, self: 0 },
      lastTurns: [],
    });

    expect(begun.status).toBe("ready");
    expect(begun.tasks[0]).toEqual(
      expect.objectContaining({ role: "greeter" }),
    );
  });

  it("returns idle for a missing targeted run even when a registered trigger matches", async () => {
    const arcHost = await makeArcHostWithSource("greeting", GREET_SOURCE);

    const begun = await arcHost.begin({
      arcRunId: ARC_RUN_ID,
    });

    expect(begun).toEqual([]);
  });

  it("re-yields unacknowledged instruction work from durable JSON state after restart", async () => {
    const dir = await mkdtemp(join(tmpdir(), "arcade-host-"));
    const store = new JsonFileArcHostStore({ dir });
    const first = await createTestArcHost({ store });
    await first.registerArc("greet", parse(GREET_SOURCE));
    const dialog: Dialog = {
      cursor: { user: 0, self: 0 },
      lastTurns: [],
    };
    const activated = await beginActivatedView(first, dialog);

    const second = await createTestArcHost({ store });
    const restored = await beginView(second, activated.arcRunId);

    expect(restored.status).toBe("ready");
    expect(restored.briefs.instructions).toEqual(activated.briefs.instructions);
    const instruction = restored.tasks.find(
      (task) => task.kind === "instruction",
    );
    expect(instruction).toEqual(
      expect.objectContaining({
        kind: "instruction",
        phase: "apply",
        texts: ["Welcome the user warmly."],
      }),
    );

    const completedStep = await second.advanceAction(
      activated.arcRunId,
      restored.frontierId,
      {
        reports: [],

        instructionCoverage: {
          [taskId(instruction!)]: "applied",
        },
      },
    );
    expect(completedStep.kind).toBe("action");
    if (completedStep.kind !== "action") throw new Error("expected action");
    const completed = completedStep.frontier;

    expect(completed.status).toBe("completed");
    expect(completed.tasks).toEqual([]);
  });

  it("restores a postcheck frontier without redispatching its instruction", async () => {
    const store = new InMemoryArcHostStore();
    const first = await createTestArcHost({ store });
    await first.registerArc(
      "persistent-restart",
      parse(`
"arc";

function Main() {
  this.trigger = () => { return true; };
  this.hostParams = { workerRole: "worker" };
  $instructLoop(\`Keep going.\`, {
    resolveWhen: \`the work is done\`,
  });
}
`),
    );
    const dialog: Dialog = { cursor: { user: 0, self: 0 }, lastTurns: [] };
    const activated = await beginActivatedView(first, dialog);
    const instruction = activated.tasks.find(
      (task) => task.kind === "instruction",
    );
    const postcheckStep = await first.advanceAction(
      activated.arcRunId,
      activated.frontierId,
      {
        reports: [],

        instructionCoverage: {
          [taskId(instruction!)]: "applied",
        },
      },
    );
    expect(postcheckStep.kind).toBe("action");
    if (postcheckStep.kind !== "action") throw new Error("expected action");
    const postcheck = postcheckStep.frontier;
    expect(postcheck.briefs.instructions).toMatchObject([
      { text: "Keep going.", phase: "postcheck" },
    ]);
    expect(postcheck.briefs.judgments).toHaveLength(1);

    const second = await createTestArcHost({ store });
    const restored = await beginView(second, activated.arcRunId);
    expect(restored.briefs.instructions).toEqual(postcheck.briefs.instructions);
    expect(restored.briefs.judgments).toEqual(postcheck.briefs.judgments);
    expect(restored.tasks.some((task) => task.kind === "instruction")).toBe(
      false,
    );

    const completedStep = await second.advanceAction(
      activated.arcRunId,
      restored.frontierId,
      {
        instructionCoverage: {},

        reports: [
          {
            outcome: "completed",
            semantic: {
              judgments: { [restored.briefs.judgments[0]!.id]: true },
            },
          },
        ],
      },
    );
    expect(completedStep.kind).toBe("action");
    if (completedStep.kind !== "action") throw new Error("expected action");
    const completed = completedStep.frontier;
    expect(completed.status).toBe("completed");
  });

  it("logs begun and committed lifecycle events for a run", async () => {
    const store = new InMemoryArcHostStore();
    const { logger, records } = createCapturingLogger("info");
    const arcHost = await createTestArcHost({ store, logger });
    await arcHost.registerArc("greet", parse(GREET_SOURCE));
    const driver = await beginActivatedDriver(arcHost, {
      cursor: { user: 0, self: 0 },
      lastTurns: [],
    });
    const begun = driver.frontier;
    await advanceView(driver, {
      reports: [],
      instructionCoverage: {
        [taskId(begun.tasks[0]!)]: "applied",
      },
    });

    expect(
      records
        .filter((record) => record.arcRunId === driver.arcRunId)
        .map((record) => record.event),
    ).toEqual(["arc_host.run.begun", "arc_host.run.committed"]);
  });

  it("does not choose a workspace handshake from ambiguous trigger deps", async () => {
    const store = new InMemoryArcHostStore();
    const arcHost = await createTestArcHost({ store });
    await arcHost.registerArc(
      "scratchpad",
      parse(`
"arc";

function Scratchpad() {
  this.trigger = () => {
    return judge(\`user wants scratchpad notes\`);
  };
  $instruct(\`Handle scratchpad notes.\`);
}
`),
      { workspaceScope: "arc", bundle: {}, contextIsolation: "role" },
    );
    await arcHost.registerArc(
      "stock-research",
      parse(`
"arc";

function Stock() {
  this.trigger = () => {
    return judge(\`user wants stock research\`);
  };
  $instruct(\`Handle stock research.\`);
}
`),
      { workspaceScope: "arc", bundle: {}, contextIsolation: "role" },
    );

    const dialog: Dialog = {
      cursor: { user: 1, self: 0 },
      lastTurns: [{ role: "user", message: "start stock research" }],
    };
    const begun = await beginActivation(arcHost, dialog, {
      clientId: "client-1",
      principal: ALICE_OWNER,
    });

    const trig = expectSoleTrigger(begun);
    expect(trig.frontier.status).toBe("ready");
    expect(trig.frontier.briefs.judgments).toHaveLength(2);
    await expect(store.getState(arcRunKey(trig.arcRunId))).resolves.toBe(
      undefined,
    );
  });

  it("carries activationPolicy through a semantic-trigger round-trip (fan-out honors the request)", async () => {
    // Guards the ActivationRequest-on-live-session lift: a semantic trigger that
    // round-trips (begin → trigger driver → advance) must fan out under the
    // caller's policy, not silently regress to "first". Two always-matching arcs
    // with registered workspaces activate directly under policy "all".
    const store = new InMemoryArcHostStore();
    const arcHost = await createTestArcHost({ store });
    await arcHost.registerArc(
      "alpha",
      parse(`
"arc";
function Alpha() {
  this.trigger = () => { return judge(\`match\`); };
  $instruct(\`Alpha.\`);
}
`),
      { workspaceScope: "arc", bundle: {}, contextIsolation: "role" },
      { workspacePath: "/tmp/alpha-ws" },
    );
    await arcHost.registerArc(
      "beta",
      parse(`
"arc";
function Beta() {
  this.trigger = () => { return judge(\`match\`); };
  $instruct(\`Beta.\`);
}
`),
      { workspaceScope: "arc", bundle: {}, contextIsolation: "role" },
      { workspacePath: "/tmp/beta-ws" },
    );

    const dialog: Dialog = {
      cursor: { user: 1, self: 0 },
      lastTurns: [{ role: "user", message: "go" }],
    };
    const begun = await arcHost.begin({
      principal: ALICE_OWNER,
      clientId: "client-1",
      activationPolicy: "all",
      message: userMessage(dialog),
    });
    const trig = expectSoleTrigger(begun);

    const advanced = await arcHost.advanceTrigger(trig.arcRunId, {
      reports: [
        {
          outcome: "completed",
          semantic: {
            judgments: Object.fromEntries(
              trig.frontier.briefs.judgments.map((judgment) => [
                judgment.id,
                true,
              ]),
            ),
          },
        },
      ],
    });

    // Policy "all" survived the round-trip on the live session: BOTH arcs
    // activate, not just the first.
    const actions = advanced.filter((step) => step.kind === "action");
    expect(actions).toHaveLength(2);
    expect(actions.map((step) => step.frontier.arcRef).sort()).toEqual(
      [toArcRef("alpha", "Alpha"), toArcRef("beta", "Beta")].sort(),
    );
    // One-identity invariant: the fan-out yields two steps with DISTINCT run
    // ids — plurality lives in the array, never inside a step.
    const runIds = actions.map((step) => step.arcRunId);
    expect(new Set(runIds).size).toBe(2);
  });

  it("carries distinct execution and preparation identities across a mixed fan-out", async () => {
    const store = new InMemoryArcHostStore();
    const arcHost = await createTestArcHost({ store });
    await arcHost.registerArc(
      "ready",
      parse(`
"arc";
function Ready() {
  this.trigger = () => { return true; };
  $instruct(\`Ready.\`);
}
`),
      { workspaceScope: "arc", bundle: {}, contextIsolation: "role" },
      { workspacePath: "/tmp/ready-ws" },
    );
    await arcHost.registerArc(
      "gated",
      parse(`
"arc";
function Gated() {
  this.trigger = () => { return true; };
  $instruct(\`Gated.\`);
}
`),
      { workspaceScope: "arc", bundle: {}, contextIsolation: "role" },
    );

    const dialog: Dialog = {
      cursor: { user: 1, self: 0 },
      lastTurns: [{ role: "user", message: "go" }],
    };
    const begun = await arcHost.begin({
      principal: ALICE_OWNER,
      activationPolicy: "all",
      message: userMessage(dialog),
    });

    const action = begun.find((step) => step.kind === "action");
    const handshake = begun.find((step) => step.kind === "handshake");
    expect(action?.kind).toBe("action");
    expect(handshake?.kind).toBe("handshake");
    if (action?.kind !== "action" || handshake?.kind !== "handshake") return;

    expect(typeof action.arcRunId).toBe("string");
    expect(typeof handshake.handshakeId).toBe("string");
    expect(handshake.arcRef).toBe(toArcRef("gated", "Gated"));
    expect(handshake.arcRunId).not.toBe(action.arcRunId);
    expect(await arcHost.getRunView(handshake.arcRunId)).toMatchObject({
      stage: "handshaking",
      handshakeId: handshake.handshakeId,
    });
  });

  it("uses registered workspace for a trigger-stage fresh activation", async () => {
    const store = new InMemoryArcHostStore();
    const arcHost = await createTestArcHost({ store });
    await arcHost.registerArc(
      "scratchpad",
      parse(`
"arc";

function Scratchpad() {
  this.trigger = () => {
    return judge(\`user wants scratchpad notes\`);
  };
  $instruct(\`Handle scratchpad notes.\`);
}
`),
      { workspaceScope: "arc", bundle: {}, contextIsolation: "role" },
    );
    await arcHost.registerArc(
      "stock-research",
      parse(`
"arc";

function Stock() {
  this.trigger = () => {
    return judge(\`user wants stock research\`);
  };
  $instruct(\`Handle stock research.\`);
}
`),
      { workspaceScope: "arc", bundle: {}, contextIsolation: "role" },
      { workspacePath: "/tmp/registered-stock-workspace" },
    );

    const dialog: Dialog = {
      cursor: { user: 1, self: 0 },
      lastTurns: [{ role: "user", message: "start stock research" }],
    };
    const begun = await beginActivation(arcHost, dialog, {
      clientId: "client-1",
      principal: ALICE_OWNER,
    });
    const trig = expectSoleTrigger(begun);
    const advanced = await arcHost.advanceTrigger(trig.arcRunId, {
      reports: [
        {
          outcome: "completed",
          semantic: {
            judgments: Object.fromEntries(
              trig.frontier.briefs.judgments.map((judgment) => [
                judgment.id,
                judgment.sourceRef.includes("stock-research"),
              ]),
            ),
          },
        },
      ],
    });

    const advancedDriver = expectSoleDriver(advanced);
    await expect(
      store.getState(arcRunKey(advancedDriver.arcRunId)),
    ).resolves.toEqual(
      expect.objectContaining({
        ownerPrincipal: ALICE_OWNER,
        workspacePath: "/tmp/registered-stock-workspace",
      }),
    );

    const again = await beginActivation(arcHost, dialog, {
      clientId: "client-1",
      principal: ALICE_OWNER,
    });
    const againTrig = expectSoleTrigger(again);
    const repeated = await arcHost.advanceTrigger(againTrig.arcRunId, {
      reports: [
        {
          outcome: "completed",
          semantic: {
            judgments: Object.fromEntries(
              againTrig.frontier.briefs.judgments.map((judgment) => [
                judgment.id,
                judgment.sourceRef.includes("stock-research"),
              ]),
            ),
          },
        },
      ],
    });
    expect(expectSoleHandshake(repeated).requirement).toEqual(
      expect.objectContaining({ kind: "run-choice" }),
    );
  });

  it("closes unresolved trigger activation when semantic trigger work fails", async () => {
    const store = new InMemoryArcHostStore();
    const arcHost = await createTestArcHost({ store });
    await arcHost.registerArc(
      "scratchpad",
      parse(`
"arc";

function Scratchpad() {
  this.trigger = () => {
    return judge(\`user wants scratchpad notes\`);
  };
  $instruct(\`Handle scratchpad notes.\`);
}
`),
      { workspaceScope: "arc", bundle: {}, contextIsolation: "role" },
    );
    await arcHost.registerArc(
      "stock-research",
      parse(`
"arc";

function Stock() {
  this.trigger = () => {
    return judge(\`user wants stock research\`);
  };
  $instruct(\`Handle stock research.\`);
}
`),
      { workspaceScope: "arc", bundle: {}, contextIsolation: "role" },
    );

    const dialog: Dialog = {
      cursor: { user: 1, self: 0 },
      lastTurns: [{ role: "user", message: "start stock research" }],
    };
    const begun = await beginActivation(arcHost, dialog, {
      clientId: "client-1",
      principal: ALICE_OWNER,
    });
    const trig = expectSoleTrigger(begun);

    await expect(
      arcHost.advanceTrigger(trig.arcRunId, {
        reports: trig.frontier.briefs.judgments.map((judgment) => ({
          error: "failed" as const,
          code: "semantic-failed",
          message: `Could not resolve ${judgment.id}.`,
        })),
      }),
    ).resolves.toEqual([]);
    await expect(arcHost.listRunViews()).resolves.toEqual([]);
    await expect(store.getState(arcRunKey(trig.arcRunId))).resolves.toBe(
      undefined,
    );
  });

  it("reconstructs and re-enters a run from immutable host module state", async () => {
    const store = new InMemoryArcHostStore();
    const read = store.getState.bind(store);
    store.getState = async (key) => {
      const state = await read(key);
      if (state) {
        state.hostModules.calls.forEach(Object.freeze);
        Object.freeze(state.hostModules.calls);
        Object.freeze(state.hostModules);
      }
      return state;
    };
    const host = await createTestArcHost({ store });
    try {
      await host.registerHostModule(
        "gate",
        hostModule(
          moduleHubFor(host),
          hmd.define({ match: (message = hmd.Str()) => hmd.Bool() }),
          () => true,
        ),
      );
      await host.registerArc(
        "resume",
        parse(`"arc";
import Gate from "host:gate";
function Main() {
  this.trigger = () => Gate.match(Dialog.lastUserMessage);
  this.forgetfulEntry = true;
  $instruct("Work.");
  $enter(Wait);
  function Wait() { this.guard = () => State.DEFLECTED; }
}`),
      );
      const message = (text: string): Dialog => ({
        cursor: { user: 1, self: 0 },
        lastTurns: [{ role: "user", message: text }],
      });
      const first = await beginActivatedDriver(host, message("first"));
      const id = first.arcRunId;
      await host.releaseAction(id, first.frontier.frontierId);
      const restored = await beginDriver(host, id);
      await advanceView(restored, {
        reports: [],
        instructionCoverage: {
          [taskId(restored.frontier.tasks[0]!)]: "applied",
        },
      });
      expect(await host.getRunView(id)).toMatchObject({
        lifecycle: "deflected",
      });
      const gate = expectSoleHandshake(
        await beginActivation(host, message("second"), {
          principal: ALICE_OWNER,
        }),
      );
      const result = await host.resolveHandshake(gate.handshakeId, {
        runChoice: { action: "join", arcRunId: id },
      });
      expect(result).toMatchObject({
        status: "ok",
        step: { kind: "action", arcRunId: id },
      });
      const saved = await store.getState(arcRunKey(id));
      expect(
        saved?.hostModules.calls.map(({ call }) => call.arguments),
      ).toEqual([["first"], ["second"]]);
    } finally {
      await host.stop();
    }
  });

  it("trigger-plans and re-enters a deflected run under the same id", async () => {
    const store = new InMemoryArcHostStore();
    const replay = new InMemoryReplayStore();
    const arcHost = await createTestArcHost({ store, replayStore: replay });
    await arcHost.registerArc(
      "wait",
      parse(`"arc";

function Main() {
  this.trigger = () => true;
  this.forgetfulEntry = true;
  $enter(Wait);

  function Wait() {
    this.guard = () => State.DEFLECTED;
  }
}`),
    );
    const firstDialog: Dialog = {
      cursor: { user: 1, self: 0 },
      lastTurns: [{ role: "user", message: "first event" }],
    };
    const first = await beginActivatedDriver(arcHost, firstDialog);
    const root = first.frontier.traversals.find(
      (traversal) => traversal.ref === first.frontier.arcRef,
    );

    expect(root).toMatchObject({ phase: "suspended", state: "deflected" });

    const secondDialog: Dialog = {
      cursor: { user: 2, self: 0 },
      lastTurns: [{ role: "user", message: "second event" }],
    };
    const second = await beginActivation(arcHost, secondDialog, {
      principal: ALICE_OWNER,
    });
    const handshake = expectSoleHandshake(second);
    expect(handshake.requirement).toMatchObject({
      kind: "run-choice",
      freshAvailable: true,
      candidates: [
        expect.objectContaining({
          arcRunId: first.arcRunId,
          lifecycle: "deflected",
        }),
      ],
    });

    const resolved = await arcHost.resolveHandshake(handshake.handshakeId, {
      runChoice: { action: "join", arcRunId: first.arcRunId },
    });
    assert(
      resolved.status === "ok" && resolved.step.kind === "action",
      "Expected resolution to return an action step.",
    );
    expect(resolved.step.arcRunId).toBe(first.arcRunId);
    const reenteredFrontier = resolved.step.frontier;
    const restartedRoot = reenteredFrontier.traversals.find(
      (traversal) => traversal.ref === reenteredFrontier.arcRef,
    );
    expect(restartedRoot).toMatchObject({
      phase: "suspended",
      state: "deflected",
      enterCount: 2,
    });
    expect(
      new Set(
        (await replay.listCheckpoints(first.arcRunId)).map(
          (checkpoint) => checkpoint.position.reactivationCount,
        ),
      ),
    ).toEqual(new Set([0, 1]));
    const verified = await arcHost.verifyReplay(
      first.arcRunId,
      toArcRef("wait", "Main"),
    );
    expect(verified.status).toBe("compatible");
    if (verified.status !== "compatible") return;
    expect(
      verified.regenerated.checkpoints.some(
        (checkpoint) => checkpoint.position.reactivationCount === 1,
      ),
    ).toBe(true);
    const rewound = await arcHost.rewind(first.arcRunId, {
      stage: "action",
      index: 0,
      reactivationCount: 1,
    });
    expect(rewound.arcRunId).not.toBe(first.arcRunId);
  });

  it("ignores and replaces an uncommitted reactivation after re-entry fails", async () => {
    const store = new InMemoryArcHostStore();
    const replay = new InMemoryReplayStore();
    const arcHost = await createTestArcHost({ store, replayStore: replay });
    await arcHost.registerArc(
      "failed-reentry",
      parse(`"arc";
function Main() {
  this.trigger = () => true;
  $enter(Wait);
  function Wait() { this.guard = () => State.DEFLECTED; }
}`),
    );
    const dialog: Dialog = {
      cursor: { user: 1, self: 0 },
      lastTurns: [{ role: "user", message: "event" }],
    };
    const first = await beginActivatedDriver(arcHost, dialog);
    const failedChoice = expectSoleHandshake(
      await beginActivation(arcHost, dialog, {
        principal: ALICE_OWNER,
      }),
    );

    vi.spyOn(replay, "putCheckpoint").mockRejectedValueOnce(
      new Error("checkpoint failed"),
    );
    await expect(
      arcHost.resolveHandshake(failedChoice.handshakeId, {
        runChoice: { action: "join", arcRunId: first.arcRunId },
      }),
    ).rejects.toThrow("checkpoint failed");
    await expect(store.getState(arcRunKey(first.arcRunId))).resolves.toEqual(
      expect.objectContaining({ reactivationCount: 0 }),
    );
    expect(
      (await replay.listSteps(first.arcRunId)).some(
        (step) => step.position.reactivationCount === 1,
      ),
    ).toBe(true);
    await expect(
      arcHost.verifyReplay(first.arcRunId, toArcRef("failed-reentry", "Main"), {
        untilPosition: { stage: "action", index: 0, reactivationCount: 1 },
      }),
    ).rejects.toThrow("in the selected source prefix");

    const verified = await arcHost.verifyReplay(
      first.arcRunId,
      toArcRef("failed-reentry", "Main"),
    );
    expect(verified.status).toBe("compatible");
    if (verified.status !== "compatible") return;
    expect(
      verified.regenerated.triggerSteps.every(
        (step) => step.position.reactivationCount === 0,
      ),
    ).toBe(true);

    const retryChoice = expectSoleHandshake(
      await beginActivation(arcHost, dialog, {
        principal: ALICE_OWNER,
      }),
    );
    const retried = await arcHost.resolveHandshake(retryChoice.handshakeId, {
      runChoice: { action: "join", arcRunId: first.arcRunId },
    });
    expect(retried.status).toBe("ok");
    await expect(store.getState(arcRunKey(first.arcRunId))).resolves.toEqual(
      expect.objectContaining({ reactivationCount: 1 }),
    );
    expect(
      new Set(
        (await replay.listCheckpoints(first.arcRunId)).map(
          (checkpoint) => checkpoint.position.reactivationCount,
        ),
      ),
    ).toEqual(new Set([0, 1]));
  });

  it("serializes concurrent re-entry of the same deflected run", async () => {
    const store = new InMemoryArcHostStore();
    const replay = new InMemoryReplayStore();
    const arcHost = await createTestArcHost({ store, replayStore: replay });
    await arcHost.registerArc(
      "concurrent-reentry",
      parse(`"arc";
function Main() {
  this.trigger = () => true;
  $enter(Wait);
  function Wait() { this.guard = () => State.DEFLECTED; }
}`),
    );
    const dialog: Dialog = {
      cursor: { user: 1, self: 0 },
      lastTurns: [{ role: "user", message: "event" }],
    };
    const first = await beginActivatedDriver(arcHost, dialog);
    const handshakes = await Promise.all(
      [0, 1].map(async () =>
        expectSoleHandshake(
          await beginActivation(arcHost, dialog, {
            principal: ALICE_OWNER,
          }),
        ),
      ),
    );

    const results = await Promise.all(
      handshakes.map((handshake) =>
        arcHost.resolveHandshake(handshake.handshakeId, {
          runChoice: { action: "join", arcRunId: first.arcRunId },
        }),
      ),
    );
    expect(results.filter((result) => result.status === "ok")).toHaveLength(1);
    expect(
      results.filter((result) => result.status === "invalid"),
    ).toHaveLength(1);
    await expect(store.getState(arcRunKey(first.arcRunId))).resolves.toEqual(
      expect.objectContaining({ reactivationCount: 1 }),
    );
    expect(
      new Set(
        (await replay.listCheckpoints(first.arcRunId)).map(
          (checkpoint) => checkpoint.position.reactivationCount,
        ),
      ),
    ).toEqual(new Set([0, 1]));
  });

  it("offers a pinned deflected run when the latest Arc trigger no longer matches", async () => {
    const source = (word: string) => `"arc";
function Main() {
  this.description = "Watch for ${word}.";
  this.trigger = () => /${word}/.test(Dialog.lastUserMessage);
  $enter(Wait);
  function Wait() { this.guard = () => State.DEFLECTED; }
}`;
    const store = new InMemoryArcHostStore();
    const arcHost = await createTestArcHost({ store });
    await arcHost.registerArc("watch", parse(source("old")));
    const oldDialog: Dialog = {
      cursor: { user: 1, self: 0 },
      lastTurns: [{ role: "user", message: "old event" }],
    };
    const first = await beginActivatedDriver(arcHost, oldDialog);

    await arcHost.registerArc(
      "watch",
      parse(source("new")),
      { workspaceScope: "run", bundle: {}, contextIsolation: "role" },
      { replace: true },
    );

    const choice = expectSoleHandshake(
      await arcHost.begin({
        principal: ALICE_OWNER,
        activationPolicy: "choose",
        message: userMessage(oldDialog),
      }),
    );
    expect(choice).toMatchObject({
      arcDescription: "Watch for old.",
      requirement: { kind: "arc-choice" },
    });
    const selected = await arcHost.resolveHandshake(choice.handshakeId, {
      arcChoice: { activate: true },
    });
    assert(
      selected.status === "ok" && selected.step.kind === "handshake",
      "Expected run choice.",
    );
    const handshake = selected.step;
    expect(handshake.arcDescription).toBe("Watch for old.");
    expect(handshake.requirement).toMatchObject({
      kind: "run-choice",
      freshAvailable: false,
      candidates: [expect.objectContaining({ arcRunId: first.arcRunId })],
    });
    await expect(
      arcHost.resolveHandshake(handshake.handshakeId, {
        runChoice: { action: "fresh" },
      }),
    ).resolves.toMatchObject({ status: "invalid" });

    const reentered = await arcHost.resolveHandshake(handshake.handshakeId, {
      runChoice: { action: "join", arcRunId: first.arcRunId },
    });
    assert(
      reentered.status === "ok" && reentered.step.kind === "action",
      "Expected resolution to return an action step.",
    );
    expect(reentered.step.arcRunId).toBe(first.arcRunId);
    await expect(store.getState(arcRunKey(first.arcRunId))).resolves.toEqual(
      expect.objectContaining({ snapshotId: first.frontier.snapshotId }),
    );
  });

  it.each([
    { policy: "all", description: "revision two" },
    { policy: "choose", description: undefined },
  ] as const)(
    "offers fresh and pinned re-entry after a replacement when both triggers match under $policy",
    async ({ policy, description }) => {
      const source = (revision?: string) => `"arc";
function Main() {
  ${revision === undefined ? "" : `this.description = ${JSON.stringify(revision)};`}
  this.trigger = () => /event/.test(Dialog.lastUserMessage);
  $enter(Wait);
  function Wait() { this.guard = () => State.DEFLECTED; }
}`;
      const store = new InMemoryArcHostStore();
      const arcHost = await createTestArcHost({ store });
      await arcHost.registerArc("both-match", parse(source("revision one")));
      const dialog: Dialog = {
        cursor: { user: 1, self: 0 },
        lastTurns: [{ role: "user", message: "event" }],
      };
      const existing = await beginActivatedDriver(arcHost, dialog);
      const originalSnapshot = existing.frontier.snapshotId;
      await arcHost.registerArc(
        "both-match",
        parse(source(description)),
        { workspaceScope: "run", bundle: {}, contextIsolation: "role" },
        { replace: true },
      );

      let handshake = expectSoleHandshake(
        await arcHost.begin({
          principal: ALICE_OWNER,
          activationPolicy: policy,
          message: userMessage(dialog),
        }),
      );
      if (policy === "choose") {
        expect(handshake.requirement.kind).toBe("arc-choice");
        expect(handshake).not.toHaveProperty("arcDescription");
        const accepted = await arcHost.resolveHandshake(handshake.handshakeId, {
          arcChoice: { activate: true },
        });
        assert(accepted.status === "ok" && accepted.step.kind === "handshake");
        handshake = accepted.step;
        expect(handshake).not.toHaveProperty("arcDescription");
      } else {
        expect(handshake.arcDescription).toBe(description);
      }
      expect(handshake.requirement).toMatchObject({
        kind: "run-choice",
        freshAvailable: true,
        candidates: [expect.objectContaining({ arcRunId: existing.arcRunId })],
      });
      const reentered = await arcHost.resolveHandshake(handshake.handshakeId, {
        runChoice: { action: "join", arcRunId: existing.arcRunId },
      });
      assert(
        reentered.status === "ok" && reentered.step.kind === "action",
        "Expected resolution to return an action step.",
      );
      expect(reentered.step.arcRunId).toBe(existing.arcRunId);
      expect(reentered.step.frontier.snapshotId).toBe(originalSnapshot);
    },
  );

  it("starts fresh from the replacement when its trigger matches and the pinned trigger does not", async () => {
    const source = (word: string) => `"arc";
function Main() {
  this.trigger = () => /${word}/.test(Dialog.lastUserMessage);
  $enter(Wait);
  function Wait() { this.guard = () => State.DEFLECTED; }
}`;
    const store = new InMemoryArcHostStore();
    const arcHost = await createTestArcHost({ store });
    await arcHost.registerArc("replacement-only", parse(source("old")));
    const oldDialog: Dialog = {
      cursor: { user: 1, self: 0 },
      lastTurns: [{ role: "user", message: "old" }],
    };
    const existing = await beginActivatedDriver(arcHost, oldDialog);
    await arcHost.registerArc(
      "replacement-only",
      parse(source("new")),
      { workspaceScope: "run", bundle: {}, contextIsolation: "role" },
      { replace: true },
    );
    const newDialog: Dialog = {
      cursor: { user: 2, self: 0 },
      lastTurns: [{ role: "user", message: "new" }],
    };

    const fresh = expectSoleDriver(
      await beginActivation(arcHost, newDialog, {
        principal: ALICE_OWNER,
      }),
    );
    expect(fresh.arcRunId).not.toBe(existing.arcRunId);
    expect(fresh.frontier.snapshotId).not.toBe(existing.frontier.snapshotId);
    await expect(store.getState(arcRunKey(existing.arcRunId))).resolves.toEqual(
      expect.objectContaining({ lifecycle: "deflected" }),
    );
  });

  it("applies first policy by probe order rather than match settlement order", async () => {
    const deflectedSource = (matches: boolean) => `"arc";
function Pinned() {
  this.trigger = () => ${matches};
  $enter(Wait);
  function Wait() { this.guard = () => State.DEFLECTED; }
}`;
    const store = new InMemoryArcHostStore();
    const arcHost = await createTestArcHost({ store });
    await arcHost.registerArc("pinned-order", parse(deflectedSource(true)));
    const dialog: Dialog = {
      cursor: { user: 1, self: 0 },
      lastTurns: [{ role: "user", message: "event" }],
    };
    await beginActivatedDriver(arcHost, dialog);
    await arcHost.registerArc(
      "pinned-order",
      parse(deflectedSource(false)),
      { workspaceScope: "run", bundle: {}, contextIsolation: "role" },
      { replace: true },
    );
    await arcHost.registerArc(
      "fresh-order",
      parse(`"arc";
function Fresh() {
  this.trigger = () => judge("fresh match");
  $instruct("Fresh wins first policy.");
}`),
    );
    const probe = expectSoleTrigger(
      await arcHost.begin({
        principal: ALICE_OWNER,
        activationPolicy: "first",
        message: userMessage(dialog),
      }),
    );

    const settled = expectSoleDriver(
      await arcHost.advanceTrigger(probe.arcRunId, {
        reports: [
          {
            outcome: "completed",
            semantic: {
              judgments: {
                [probe.frontier.briefs.judgments[0]!.id]: true,
              },
            },
          },
        ],
      }),
    );
    expect(settled.frontier.arcRef).toBe(toArcRef("fresh-order", "Fresh"));
  });

  it("finalizes a concurrently settled activation batch only once", async () => {
    const store = new InMemoryArcHostStore();
    const arcHost = await createTestArcHost({ store });
    await arcHost.registerArc(
      "semantic-race",
      parse(`"arc";
function Main() {
  this.trigger = () => judge("event matches");
  $enter(Wait);
  function Wait() { this.guard = () => State.DEFLECTED; }
}`),
    );
    const dialog: Dialog = {
      cursor: { user: 1, self: 0 },
      lastTurns: [{ role: "user", message: "event" }],
    };
    const firstProbe = expectSoleTrigger(
      await beginActivation(arcHost, dialog, {
        principal: ALICE_OWNER,
      }),
    );
    const first = expectSoleDriver(
      await arcHost.advanceTrigger(firstProbe.arcRunId, {
        reports: [
          {
            outcome: "completed",
            semantic: {
              judgments: {
                [firstProbe.frontier.briefs.judgments[0]!.id]: true,
              },
            },
          },
        ],
      }),
    );
    const probes = (await beginActivation(arcHost, dialog, {
      principal: ALICE_OWNER,
    })) as TriggerStep[];
    expect(probes).toHaveLength(2);

    const results = await Promise.all(
      probes.map((probe) =>
        arcHost.advanceTrigger(probe.arcRunId, {
          reports: [
            {
              outcome: "completed",
              semantic: {
                judgments: {
                  [probe.frontier.briefs.judgments[0]!.id]: true,
                },
              },
            },
          ],
        }),
      ),
    );
    const steps = results.flat();
    expect(steps).toHaveLength(1);
    expect(expectSoleHandshake(steps).requirement).toMatchObject({
      kind: "run-choice",
      candidates: [expect.objectContaining({ arcRunId: first.arcRunId })],
    });
  });

  it("retires only a failed or disposition trigger probe and finalizes successful sibling matches", async () => {
    const retiringReports: RoutineReport[] = [
      {
        error: "failed",
        code: "provider-failed",
        message: "Provider refused work.",
      },
      { outcome: "disposition", interrupt: { id: "external" } },
    ];
    for (const retiringReport of retiringReports)
      for (const retiringFirst of [true, false]) {
        const store = new InMemoryArcHostStore();
        const arcHost = await createTestArcHost({ store });
        await arcHost.registerArc(
          "failed-batch",
          parse(`"arc";
function Main() {
  this.trigger = () => judge("event matches");
  $enter(Wait);
  function Wait() { this.guard = () => State.DEFLECTED; }
}`),
        );
        const dialog: Dialog = {
          cursor: { user: 1, self: 0 },
          lastTurns: [{ role: "user", message: "event" }],
        };
        const begin = () =>
          beginActivation(arcHost, dialog, {
            principal: ALICE_OWNER,
          });
        const match = (probe: TriggerStep) =>
          arcHost.advanceTrigger(probe.arcRunId, {
            reports: [
              {
                outcome: "completed",
                semantic: {
                  judgments: { [probe.frontier.briefs.judgments[0]!.id]: true },
                },
              },
            ],
          });
        const initial = expectSoleTrigger(await begin());
        const deflected = expectSoleDriver(await match(initial));
        const prior = await store.getState(arcRunKey(deflected.arcRunId));
        expect(prior?.lifecycle).toBe("deflected");

        const probes = (await begin()) as TriggerStep[];
        expect(probes).toHaveLength(2);
        if (!retiringFirst)
          await expect(match(probes[1]!)).resolves.toEqual([]);
        const retiredSteps = await arcHost.advanceTrigger(probes[0]!.arcRunId, {
          reports: [retiringReport],
        });
        if (retiringFirst) expect(retiredSteps).toEqual([]);
        const settled = retiringFirst ? await match(probes[1]!) : retiredSteps;
        expect(expectSoleHandshake(settled).requirement).toMatchObject({
          kind: "run-choice",
          candidates: [
            expect.objectContaining({ arcRunId: deflected.arcRunId }),
          ],
        });
        await expect(arcHost.listRunViews()).resolves.toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              arcRunId: deflected.arcRunId,
              lifecycle: "deflected",
            }),
          ]),
        );
        await expect(
          store.getState(arcRunKey(deflected.arcRunId)),
        ).resolves.toEqual(prior);
      }
  });

  it("pins a fresh semantic probe to the documents current when probing began", async () => {
    const source = (label: string) => `"arc";
function Main() {
  this.trigger = () => judge("event matches");
  $instruct("${label}");
}`;
    const store = new InMemoryArcHostStore();
    const arcHost = await createTestArcHost({ store });
    const v1 = parse(source("revision one"));
    await arcHost.registerArc("snapshot-race", v1);
    const dialog: Dialog = {
      cursor: { user: 1, self: 0 },
      lastTurns: [{ role: "user", message: "event" }],
    };
    const probe = expectSoleTrigger(
      await beginActivation(arcHost, dialog, {
        principal: ALICE_OWNER,
      }),
    );
    await arcHost.registerArc(
      "snapshot-race",
      parse(source("revision two")),
      { workspaceScope: "run", bundle: {}, contextIsolation: "role" },
      { replace: true },
    );

    const activated = expectSoleDriver(
      await arcHost.advanceTrigger(probe.arcRunId, {
        reports: [
          {
            outcome: "completed",
            semantic: {
              judgments: {
                [probe.frontier.briefs.judgments[0]!.id]: true,
              },
            },
          },
        ],
      }),
    );
    const state = await store.getState(arcRunKey(activated.arcRunId));
    const snapshot = await store.getArcDocumentSnapshot(state!.snapshotId);
    const record = await store.getArcDocumentRecord(snapshot!.documents[0]!);
    expect(record?.document).toEqual(v1);
    expect(activated.frontier.tasks[0]).toMatchObject({
      texts: ["revision one"],
    });
  });

  it("keeps a deleted fresh probe unavailable after source re-registration", async () => {
    const host = await createTestArcHost({ store: new InMemoryArcHostStore() });
    const document = parse(
      '"arc"; function Main() { this.trigger = () => judge("Start?"); $instruct("Work"); }',
    );
    await host.registerArc("deleted-probe", document);
    const dialog: Dialog = {
      cursor: { user: 1, self: 0 },
      lastTurns: [{ role: "user", message: "start" }],
    };
    const probe = expectSoleTrigger(
      await beginActivation(host, dialog, {
        principal: ALICE_OWNER,
      }),
    );
    await host.registerArcs([{ source: "deleted-probe", delete: true }]);
    await host.registerArc("deleted-probe", document);
    const steps = await host.advanceTrigger(probe.arcRunId, {
      reports: [
        {
          outcome: "completed",
          semantic: {
            judgments: { [probe.frontier.briefs.judgments[0]!.id]: true },
          },
        },
      ],
    });
    expect(steps).toEqual([
      {
        kind: "rejected",
        arcRef: "arc:deleted-probe:Main",
        reason: expect.stringContaining("unavailable"),
      },
    ]);
    expect(await host.listRunViews()).toEqual([]);
    await host.stop();
  });

  it("abandons unresolved activation probes without later activating them", async () => {
    const arcHost = await createTestArcHost({
      store: new InMemoryArcHostStore(),
    });
    await arcHost.registerArc(
      "expiring-probe",
      parse(`"arc";
function Main() { this.trigger = () => judge("event matches"); }
`),
    );
    const dialog: Dialog = {
      cursor: { user: 1, self: 0 },
      lastTurns: [{ role: "user", message: "event" }],
    };
    const probe = expectSoleTrigger(
      await beginActivation(arcHost, dialog, {
        principal: ALICE_OWNER,
      }),
    );
    await arcHost.releaseTrigger(probe.arcRunId);

    await expect(
      arcHost.advanceTrigger(probe.arcRunId, {
        reports: [
          {
            outcome: "completed",
            semantic: {
              judgments: {
                [probe.frontier.briefs.judgments[0]!.id]: true,
              },
            },
          },
        ],
      }),
    ).resolves.toEqual([]);
  });

  it("commits a deflect move when a report deflects on a judgment-only brief", async () => {
    const arcHost = await makeArcHostWithSource("ready", DEFLECTABLE_SOURCE);
    const dialog: Dialog = {
      cursor: { user: 0, self: 0 },
      lastTurns: [{ role: "user", message: "hi" }],
    };
    const driver = await beginActivatedDriver(arcHost, dialog);
    const begun = driver.frontier;

    expect(begun.status).toBe("ready");
    expect(begun.allowedMoves).toContain("deflect");
    expect(begun.briefs.judgments).toHaveLength(1);
    expect(begun.tasks).toEqual([
      expect.objectContaining({
        kind: "semantic",
        role: "judge-runner",
      }),
    ]);

    const committed = await advanceView(driver, {
      instructionCoverage: {},
      reports: [{ outcome: "disposition", deflect: {} }],
    });

    expect(committed.canProgress).toBe(false);
    const root = committed.traversals.find(
      (traversal) => traversal.ref === begun.arcRef,
    );
    expect(root).toMatchObject({
      phase: "suspended",
      state: "deflected",
    });
  });
});

describe("worker dispositions", () => {
  const dialog: Dialog = {
    cursor: { user: 0, self: 0 },
    lastTurns: [{ role: "user", message: "hi" }],
  };
  const interrupt = (id: string, reason?: string) =>
    ({
      outcome: "disposition",
      interrupt: { id, ...(reason !== undefined ? { reason } : {}) },
    }) as const;

  async function activate(source: string) {
    const store = new InMemoryArcHostStore();
    const { logger, records } = createCapturingLogger("info");
    const arcHost = await createTestArcHost({ store, logger });
    await arcHost.registerArc("dispositions", parse(source));
    const driver = await beginActivatedDriver(arcHost, dialog);
    return { arcHost, store, records, driver };
  }

  it("lists the frontier's allowed dispositions on action tasks and none on trigger tasks", async () => {
    const judging = await activate(DEFLECTABLE_SOURCE);
    expect(judging.driver.frontier.tasks).toEqual([
      expect.objectContaining({
        kind: "semantic",
        allowedDispositions: ["deflect", "interrupt"],
      }),
    ]);

    const instructing = await activate(GREET_SOURCE);
    expect(instructing.driver.frontier.tasks).toEqual([
      expect.objectContaining({
        kind: "instruction",
        allowedDispositions: ["interrupt"],
      }),
    ]);

    const closing = await activate(`"arc";
function Main() {
  this.trigger = () => true;
  let closed = Bool();
  this.effects = () => { if (judge(\`close?\`)) closed.$set(true); };
  $instruct(\`Work.\`);
}`);
    const effects = await advanceView(closing.driver, {
      reports: [],
      instructionCoverage: {
        [taskId(closing.driver.frontier.tasks[0]!)]: "applied",
      },
    });
    expect(effects.allowedMoves).not.toContain("interrupt");
    expect(effects.tasks).toEqual([
      expect.objectContaining({
        kind: "semantic",
        allowedDispositions: ["deflect"],
      }),
    ]);

    const arcHost = await makeArcHost();
    await arcHost.registerArc(
      "trigger",
      parse(`"arc";
function Main() {
  this.trigger = () => judge("event matches");
  $instruct("Work.");
}`),
    );
    const probe = expectSoleTrigger(
      await beginActivation(arcHost, dialog, {
        principal: ALICE_OWNER,
      }),
    );
    expect(probe.frontier.tasks).toEqual([
      expect.objectContaining({ kind: "semantic", allowedDispositions: [] }),
    ]);
  });

  it("catches a worker interrupt disposition with its id and reason", async () => {
    const { driver } = await activate(`"arc";
function Main() {
  this.trigger = () => true;
  let rerouted = Bool();
  rerouted.$set(false);
  this.catchInterruption = () => {
    if (this.interruption.id == "external" && this.interruption.reason == "ping") {
      rerouted.$set(true);
      return true;
    }
    return false;
  };
  if (rerouted) {
    $instruct(\`Handle the event.\`);
  } else {
    $instruct(\`Do the work.\`);
  }
}`);
    const caught = await advanceView(driver, {
      reports: [interrupt("external", "ping")],
      instructionCoverage: { [taskId(driver.frontier.tasks[0]!)]: "ignored" },
    });

    expect(caught.canProgress).toBe(true);
    expect(JSON.stringify(caught.tasks)).toContain("Handle the event.");
  });

  it("leaves the run active after an uncaught worker interrupt disposition", async () => {
    const { driver, store } = await activate(GREET_SOURCE);
    const interrupted = await advanceView(driver, {
      reports: [interrupt("external")],
      instructionCoverage: { [taskId(driver.frontier.tasks[0]!)]: "ignored" },
    });

    expect(interrupted.canProgress).toBe(false);
    expect(interrupted.tasks).toEqual([]);
    expect(interrupted.status).not.toBe("poisoned");
    await expect(
      store.getState(arcRunKey(driver.arcRunId)),
    ).resolves.toMatchObject({ lifecycle: "active" });
  });

  it("poisons a worker disposition the frontier does not accept", async () => {
    const instructing = await activate(GREET_SOURCE);
    const deflected = await advanceView(instructing.driver, {
      reports: [
        { error: "failed", code: "worker-timeout", message: "Timed out." },
        { outcome: "disposition", deflect: {} },
      ],
      instructionCoverage: {
        [taskId(instructing.driver.frontier.tasks[0]!)]: "deflected",
      },
    });
    expect(deflected.status).toBe("poisoned");
    expect(deflected.issues).toEqual([
      expect.objectContaining({ reasonCode: "worker-deflect-unavailable" }),
    ]);
    expect(instructing.records).toContainEqual(
      expect.objectContaining({
        event: "arc_host.feedback.unacknowledged",
        move: "poison",
        failures: [{ code: "worker-timeout", message: "Timed out." }],
      }),
    );

    const closing = await activate(`"arc";
function Main() {
  this.trigger = () => true;
  let closed = Bool();
  this.effects = () => { if (judge(\`close?\`)) closed.$set(true); };
  $instruct(\`Work.\`);
}`);
    const effects = (
      await closing.driver.advance({
        input: {
          reports: [],
          instructionCoverage: {
            [taskId(closing.driver.frontier.tasks[0]!)]: "applied",
          },
        },
      })
    ).driver;
    const interrupted = await advanceView(effects, {
      reports: [interrupt("external")],
      instructionCoverage: {},
    });
    expect(effects.frontier.allowedMoves).not.toContain("interrupt");
    expect(interrupted.status).toBe("poisoned");
    expect(interrupted.issues).toEqual([
      expect.objectContaining({ reasonCode: "worker-interrupt-unavailable" }),
    ]);
  });

  it("lets a disposition override completed and failed feedback in its batch", async () => {
    const { driver, store, records } = await activate(DEFLECTABLE_SOURCE);
    const judgmentId = driver.frontier.briefs.judgments[0]!.id;
    const interrupted = await advanceView(driver, {
      reports: [
        {
          outcome: "completed",
          semantic: { judgments: { [judgmentId]: true } },
        },
        { error: "failed", code: "worker-timeout", message: "Timed out." },
        interrupt("external"),
      ],
      instructionCoverage: {},
    });

    expect(interrupted.status).not.toBe("poisoned");
    expect(interrupted.canProgress).toBe(false);
    await expect(
      store.getState(arcRunKey(driver.arcRunId)),
    ).resolves.toMatchObject({ lifecycle: "active" });
    expect(records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event: "arc_host.feedback.unacknowledged",
          arcRunId: driver.arcRunId,
          move: "interrupt",
          briefIds: [judgmentId],
          failures: [{ code: "worker-timeout", message: "Timed out." }],
        }),
      ]),
    );
  });

  it("redispatches the instruction an uncaught interrupt disposition left unapplied", async () => {
    const { arcHost, driver } = await activate(GREET_SOURCE);
    await advanceView(driver, {
      reports: [interrupt("external")],
      instructionCoverage: { [taskId(driver.frontier.tasks[0]!)]: "ignored" },
    });
    await arcHost.releaseAction(driver.arcRunId, driver.frontier.frontierId);

    const continued = await beginView(arcHost, driver.arcRunId);
    expect(continued.tasks).toEqual([
      expect.objectContaining({
        kind: "instruction",
        briefIds:
          driver.frontier.tasks[0]!.kind === "instruction"
            ? driver.frontier.tasks[0]!.briefIds
            : [],
      }),
    ]);
  });

  /** Present the activation frontier's instruction as a two-task batch. */
  async function twoTaskActivation() {
    const arcHost = await makeArcHostWithSource("greet", GREET_SOURCE);
    const begin = arcHost.begin.bind(arcHost);
    vi.spyOn(arcHost, "begin").mockImplementation(async (input) =>
      (await begin(input)).map((step) => {
        const first =
          step.kind === "action" ? step.frontier.tasks[0] : undefined;
        if (step.kind !== "action" || first?.kind !== "instruction")
          return step;
        return {
          ...step,
          frontier: {
            ...step.frontier,
            tasks: [
              first,
              { ...first, briefIds: ["second-instruction"] as const },
            ],
            taskContextKeys: {
              ...step.frontier.taskContextKeys,
              "second-instruction":
                step.frontier.taskContextKeys[taskId(first)]!,
            },
          },
        };
      }),
    );
    const advanceInputs = recordAdvanceInputs(arcHost);
    return { arcHost, advanceInputs };
  }

  it("stops a task batch at a disposition and forwards it as the batch's feedback", async () => {
    const { arcHost, advanceInputs } = await twoTaskActivation();
    const worker = vi.fn<RoleWorker>(async () => interrupt("external"));
    const { workerHub } = makeWorkerHub({
      arcHost,
      workers: { greeter: worker },
    });

    const arcRunId = await submitActivation(workerHub, "hi");
    await advanceInputs.reached(1);

    expect(worker).toHaveBeenCalledTimes(1);
    const first = worker.mock.calls[0]![0] as InstructionTask;
    expect(first.briefIds).not.toEqual(["second-instruction"]);
    expect(advanceInputs).toEqual([
      {
        reports: [interrupt("external")],
        instructionCoverage: { [first.briefIds.join("+")]: "ignored" },
      },
    ]);
    await uponPublication(workerHub, async () =>
      (await workerHub.listWorkEvents(arcRunId)).some(
        (event) => event.kind === "routine:finished",
      ),
    );
    expect(await workerHub.listWorkEvents(arcRunId)).toContainEqual(
      expect.objectContaining({
        kind: "routine:finished",
        outcome: "disposition",
        disposition: "interrupt",
      }),
    );
  });

  it("fails the submission's trigger probe on a worker disposition", async () => {
    const arcHost = await makeArcHostWithSource(
      "trigger",
      `"arc";
function Main() {
  this.trigger = () => judge("event matches");
  $instruct("Work.");
}`,
    );
    const { logger, records } = createCapturingLogger("info");
    const { workerHub } = makeWorkerHub({
      arcHost,
      logger,
      workers: { [DEFAULT_WORKER_ROLE]: async () => interrupt("external") },
    });

    const events = await drainLifecycle(
      workerHub.submitInbound({
        content: "event",
        metadata: { principal: ALICE_OWNER },
      }),
    );

    expect(events).toEqual([
      {
        kind: "failed",
        arcRunId: expect.any(String),
        routineId: expect.any(String),
        reason:
          'Worker reported disposition "interrupt" on a trigger task, which accepts none.',
      },
    ]);
    const [failed] = events;
    expect(records).toContainEqual(
      expect.objectContaining({
        event: "worker_hub.lap.finished",
        arcRunId: failed?.kind === "failed" ? failed.arcRunId : undefined,
        arcStatus: "failed",
      }),
    );
  });

  it("stops a resumed task batch at a disposition", async () => {
    const { arcHost, advanceInputs } = await twoTaskActivation();
    const worker = vi
      .fn<RoleWorker>()
      .mockResolvedValueOnce({ suspension: "paused" })
      .mockResolvedValue(interrupt("external"));
    const { workerHub } = makeWorkerHub({
      arcHost,
      workers: { greeter: worker },
    });

    const arcRunId = await submitActivation(workerHub, "hi");
    await untilOwnership(
      () => probeRetention(workerHub).transient.continuations,
      1,
      "park continuation",
    );
    expect(worker).toHaveBeenCalledTimes(1);
    await workerHub.resume(arcRunId);
    await advanceInputs.reached(1);

    expect(worker).toHaveBeenCalledTimes(2);
    for (const [task] of worker.mock.calls)
      expect((task as InstructionTask).briefIds).not.toEqual([
        "second-instruction",
      ]);
    expect(advanceInputs).toEqual([
      expect.objectContaining({ reports: [interrupt("external")] }),
    ]);
  });
});

describe("pinned source manifests", () => {
  const dialog: Dialog = {
    cursor: { user: 1, self: 0 },
    lastTurns: [{ role: "user", message: "start" }],
  };
  const policy = (path: string) => ({
    workspaceScope: "run" as const,
    contextIsolation: "role" as const,
    bundle: { "guide/": path },
  });

  it("retains root bundle rendering through replacement deletion and reconstruction", async () => {
    const dir = await mkdtemp(join(tmpdir(), "arcade-pinned-manifest-"));
    const store = new JsonFileArcHostStore({ dir });
    const host = await createTestArcHost({ store });
    const root = parse(
      '"arc"; import { Work } from "imported"; function Main() { this.trigger = () => true; $enter(Work); }',
    );
    const imported = parse(
      '"arc"; function Work() { let guide = Artifact("guide/readme.md"); $instruct("First"); $enter(Next); function Next() { $instruct(`Read ${guide}.`); } }',
    );
    await host.registerArcs([
      {
        source: "root",
        document: root,
        manifest: policy("/tmp/original-bundle"),
      },
      {
        source: "imported",
        document: imported,
        manifest: policy("/tmp/imported-bundle"),
      },
    ]);
    const driver = await beginActivatedDriver(host, dialog);
    const original = await host.getRunWorkspaceContext(driver.arcRunId);
    await host.registerArc("root", root, policy("/tmp/replacement-bundle"), {
      replace: true,
    });
    expect(await host.getRunWorkspaceContext(driver.arcRunId)).toEqual(
      original,
    );
    await host.registerArcs([
      { source: "root", delete: true },
      { source: "imported", delete: true },
    ]);
    expect(await host.getRunWorkspaceContext(driver.arcRunId)).toEqual(
      original,
    );
    const next = (
      await driver.advance({
        input: {
          instructionCoverage: Object.fromEntries(
            driver.frontier.briefs.instructions.map((item) => [
              item.id,
              "applied" as const,
            ]),
          ),
          reports: [],
        },
      })
    ).driver;
    const task = next.frontier.tasks[0]!;
    if (task.kind !== "instruction")
      throw new Error("Expected imported instruction");
    expect(
      renderAgentSemanticText(
        task.texts[0]!,
        await host.getRunWorkspaceContext(driver.arcRunId),
        { kind: "host" },
      ).text,
    ).toContain("/tmp/original-bundle/readme.md");
    await host.registerArcs([
      { source: "root", document: root, manifest: policy("/tmp/new-bundle") },
      {
        source: "imported",
        document: imported,
        manifest: policy("/tmp/imported-new"),
      },
    ]);
    const fresh = expectSoleDriver(
      await host.begin({
        principal: "another-owner",
        message: userMessage(dialog),
      }),
    );
    expect(
      (await host.getRunWorkspaceContext(fresh.arcRunId)).workspaceBundle,
    ).toEqual(policy("/tmp/new-bundle").bundle);
    expect(await host.getRunWorkspaceContext(driver.arcRunId)).toEqual(
      original,
    );
    await host.stop();
    const restarted = await createTestArcHost({
      store: new JsonFileArcHostStore({ dir }),
    });
    const resumed = await beginView(restarted, driver.arcRunId);
    const resumedTask = resumed.tasks[0]!;
    if (resumedTask.kind !== "instruction")
      throw new Error("Expected resumed instruction");
    expect(
      renderAgentSemanticText(
        resumedTask.texts[0]!,
        await restarted.getRunWorkspaceContext(driver.arcRunId),
        { kind: "host" },
      ).text,
    ).toContain("/tmp/original-bundle/readme.md");
    await restarted.stop();
  });

  it.each(["trigger", "workspace"] as const)(
    "pins document and manifest together across a pending %s replacement",
    async (pending) => {
      const store = new InMemoryArcHostStore();
      const host = await createTestArcHost({ store });
      const document = parse(
        `"arc"; function Main() { this.trigger = () => ${pending === "trigger" ? 'judge("Start?")' : "true"}; $instruct("Original document"); }`,
      );
      await host.registerArc("source", document, {
        workspaceScope: pending === "workspace" ? "arc" : "run",
        contextIsolation: "node",
        bundle: { "guide/": "/tmp/original-manifest" },
      });
      const [gate] = await host.begin({
        principal: ALICE_OWNER,
        message: userMessage(dialog),
      });
      await host.registerArc(
        "source",
        parse(
          '"arc"; function Main() { this.trigger = () => true; $instruct("Replacement document"); }',
        ),
        {
          workspaceScope: "run",
          contextIsolation: "role",
          bundle: { "guide/": "/tmp/replacement-manifest" },
        },
        { replace: true },
      );
      let activated;
      if (gate?.kind === "trigger") {
        expect(
          (await host.getRunWorkspaceContext(gate.arcRunId)).workspaceBundle,
        ).toEqual({ "guide/": "/tmp/original-manifest" });
        activated = expectSoleDriver(
          await host.advanceTrigger(gate.arcRunId, {
            reports: [
              {
                outcome: "completed",
                semantic: {
                  judgments: { [gate.frontier.briefs.judgments[0]!.id]: true },
                },
              },
            ],
          }),
        );
      } else if (gate?.kind === "handshake") {
        const result = await host.resolveHandshake(gate.handshakeId, {
          workspace: "/tmp/original-workspace",
        });
        if (result.status !== "ok" || result.step.kind !== "action")
          throw new Error("Expected activated handshake");
        activated = result.step;
      } else throw new Error("Expected pending activation");
      expect(activated.frontier.tasks[0]).toMatchObject({
        texts: ["Original document"],
        contextIsolation: "node",
      });
      const workspace = await host.getRunWorkspaceContext(activated.arcRunId);
      expect(workspace.workspaceBundle).toEqual({
        "guide/": "/tmp/original-manifest",
      });
      if (pending === "workspace")
        expect(workspace.workspacePath).toBe("/tmp/original-workspace");
      await host.stop();
    },
  );
});
