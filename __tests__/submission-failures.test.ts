import { parse } from "@elem-app/arc/parser";
import { describe, expect, it, vi } from "vitest";

import {
  DEFAULT_WORKER_ROLE,
  probeRetention,
  type RoleWorker,
  type RoutineReport,
  type Task,
} from "../src/testing.js";
import {
  ALICE_OWNER,
  collectAsync,
  createCapturingLogger,
  deferred,
  makeArcHostWithSource,
  makeWorkerHub,
} from "./helpers.js";
import { untilOwnership } from "./signals.js";
import { observeRuns, uponPublication } from "./work-event-fixtures.js";
import { observeCommits } from "./worker-hub-helpers.js";

const failure: RoutineReport = {
  error: "failed",
  code: "test-worker-failed",
  message: "Worker cannot continue.",
};
const park: RoutineReport = {
  suspension: "transport-lost",
  reason: { reason: "connection reset", message: "Lost connection." },
};
const capacity: RoutineReport = {
  suspension: "capacity-limited",
  reason: { reason: "api rate limit", provider: "test", message: "Try later." },
};
const inbound = {
  content: "start",
  metadata: { principal: ALICE_OWNER, activationPolicy: "all" },
};

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function completed(task: Task): RoutineReport {
  return task.kind === "semantic"
    ? {
        outcome: "completed",
        semantic: {
          judgments: Object.fromEntries(
            task.requests
              .filter((request) => request.kind === "judgment")
              .map((request) => [request.briefId, true]),
          ),
        },
      }
    : { outcome: "completed" };
}

async function fixture(
  stage: "trigger" | "action",
  run: RoleWorker,
  extra: Partial<Parameters<typeof makeWorkerHub>[0]> = {},
) {
  const arcHost = await makeArcHostWithSource(
    "failure-boundary",
    `"arc";
function Main() {
  this.trigger = () => ${stage === "trigger" ? 'judge("start")' : "true"};
  $instruct(\`Do the work.\`);
}`,
  );
  const hub = makeWorkerHub({
    arcHost,
    backends: {
      controlled: {
        supportedSlotKinds: new Set(["default"]),
        createWorker: () => ({
          disposeRoutine: async () => {},
          run: (input) => run(input.routine.task, input.context, input.effects),
        }),
      },
    },
    workerSlots: { default: "controlled" },
    ...extra,
  });
  return { arcHost, ...hub };
}

describe("Submission failure settlement and executor boundaries", () => {
  it("preserves a successor action lap while failed predecessor cleanup is held", async () => {
    const cleanup = barrier();
    const work = barrier();
    const started = deferred();
    const disposal = deferred();
    let disposing = false;
    const setup = await fixture("action", async (task) => completed(task), {
      backends: {
        controlled: {
          supportedSlotKinds: new Set(["default"]),
          createWorker: () => ({
            disposeRoutine: async () => {
              if (!disposing) {
                disposing = true;
                disposal.resolve();
                await cleanup.promise;
              }
            },
            run: async (input) => {
              started.resolve();
              await work.promise;
              return completed(input.routine.task);
            },
          }),
        },
      },
    });
    vi.spyOn(setup.routineStore, "putRoutine").mockRejectedValueOnce(
      new Error("First routine persistence failed."),
    );
    try {
      const events = await collectAsync(setup.workerHub.submitInbound(inbound));
      const activation = events.find((event) => event.kind === "activated");
      if (activation?.kind !== "activated")
        throw new Error("Expected activation.");
      await disposal.promise;
      await untilOwnership(
        () => probeRetention(setup.workerHub).transient.scopes,
        0,
        "scope release",
      );
      expect(probeRetention(setup.workerHub).transient.lapFailures).toBe(1);
      expect(probeRetention(setup.workerHub).transient.laps).toBe(0);
      await expect(
        setup.workerHub.resume(activation.arcRunId),
      ).resolves.toMatchObject({
        outcome: "resumed",
      });
      await started.promise;
      cleanup.resolve();
      await untilOwnership(
        () => probeRetention(setup.workerHub).transient.retiringRoutines,
        0,
        "setup.workerHub.retiringRoutines",
      );
      expect(probeRetention(setup.workerHub).transient).toMatchObject({
        laps: 1,
        lapFailures: 0,
        scopes: 1,
      });
      work.resolve();
      await untilOwnership(
        () => probeRetention(setup.workerHub).transient.scopes,
        0,
        "setup.workerHub.scopes",
      );
      expect(probeRetention(setup.workerHub).transient).toMatchObject({
        laps: 0,
        lapFailures: 0,
      });
    } finally {
      cleanup.resolve();
      work.resolve();
      await setup.workerHub.stop();
    }
  });

  it("retires lap and failure bookkeeping after repeated trigger persistence failures before stop", async () => {
    const setup = await fixture("trigger", async (task) => completed(task));
    const error = new Error("Trigger routine store unavailable.");
    vi.spyOn(setup.routineStore, "putRoutine").mockRejectedValue(error);
    try {
      for (let round = 0; round < 20; round++) {
        const submission = setup.workerHub.submitInbound(inbound);
        await expect(collectAsync(submission)).rejects.toBe(error);
        await untilOwnership(
          () => probeRetention(setup.workerHub).transient.taskInvocations,
          0,
          "setup.workerHub.taskInvocations",
        );
        expect(probeRetention(setup.workerHub).transient).toMatchObject({
          laps: 0,
          lapFailures: 0,
          submissions: 0,
          triggerProbes: 0,
          scopes: 0,
        });
      }
    } finally {
      await setup.workerHub.stop();
    }
  });

  it("propagates required executor storage errors without converting them to queue exhaustion", async () => {
    for (const stage of ["trigger", "action"] as const) {
      for (const boundary of [
        "setup",
        "initial-routine",
        "routine",
        "bookkeeping",
      ] as const) {
        const logging = createCapturingLogger();
        const setup = await fixture(stage, async () => failure, {
          logger: logging.logger,
        });
        const error = new Error(`${stage} ${boundary} unavailable`);
        const put = setup.routineStore.putRoutine.bind(setup.routineStore);
        let injected = false;
        if (boundary === "setup") {
          injected = true;
          vi.spyOn(
            setup.arcHost,
            "getRunWorkspaceContext",
          ).mockRejectedValueOnce(error);
        }
        if (boundary === "initial-routine") {
          injected = true;
          vi.spyOn(setup.routineStore, "putRoutine").mockRejectedValueOnce(
            error,
          );
        }
        if (boundary === "routine")
          vi.spyOn(setup.routineStore, "putRoutine").mockImplementation(
            async (routine) => {
              if (!injected && routine.status === "finished") {
                injected = true;
                throw error;
              }
              await put(routine);
            },
          );
        if (boundary === "bookkeeping") {
          const getControl = setup.routineStore.getExecutionControl.bind(
            setup.routineStore,
          );
          vi.spyOn(
            setup.routineStore,
            "getExecutionControl",
          ).mockImplementation(async (id) => {
            const routines = await collectAsync(
              setup.routineStore.listRoutines(id),
            );
            if (routines.some((routine) => routine.status === "finished")) {
              injected = true;
              throw error;
            }
            return getControl(id);
          });
        }
        try {
          // Trigger work fails its submission; action work fails its lap at
          // the background boundary.
          const submission = collectAsync(
            setup.workerHub.submitInbound(inbound),
          );
          if (stage === "trigger") await expect(submission).rejects.toBe(error);
          else {
            await submission;
            await logging.records.until(
              () =>
                logging.records.some(
                  (record) =>
                    record.event === "worker_hub.lap.failed" &&
                    record["message"] === String(error),
                ),
              "diagnostic",
            );
          }
          expect(injected).toBe(true);
          const routines = await collectAsync(
            setup.routineStore.listRoutines(),
          );
          expect(
            routines.some((routine) => routine.error?.code === "queue-full"),
          ).toBe(false);
          for (const routine of routines)
            expect(
              (await setup.workerHub.listWorkEvents(routine.arcRunId)).some(
                (event) => event.kind === "routine:skipped",
              ),
            ).toBe(false);
        } finally {
          await setup.workerHub.stop();
        }
      }
    }
  });

  it.each(["held", "rejected"] as const)(
    "preserves routine outcomes with %s WorkEvent storage",
    async (mode) => {
      for (const stage of ["trigger", "action"] as const) {
        for (const outcome of ["completed", "failed"] as const) {
          let calls = 0;
          const release = barrier();
          const setup = await fixture(stage, async (task) => {
            calls++;
            return outcome === "failed" ? failure : completed(task);
          });
          const commits = observeCommits(setup.routineStore);
          const runWrites = observeRuns(setup.arcHost);
          vi.spyOn(setup.workEventStore, "appendEvent").mockImplementation(
            async () => {
              if (mode === "held") await release.promise;
              throw new Error("optional storage unavailable");
            },
          );
          try {
            const receipts = await collectAsync(
              setup.workerHub.submitInbound(inbound),
            );
            await commits.until(async () => {
              const routines = await collectAsync(
                setup.routineStore.listRoutines(),
              );
              return (
                routines.length ===
                  (stage === "trigger" && outcome === "completed" ? 2 : 1) &&
                routines.every((routine) => routine.status === "finished")
              );
            }, "routine write");
            const routines = await collectAsync(
              setup.routineStore.listRoutines(),
            );
            expect(routines.length).toBeGreaterThan(0);
            if (outcome === "failed")
              expect(routines[0]?.error).toEqual({
                code: failure.code,
                message: failure.message,
              });
            else expect(routines.every((routine) => !routine.error)).toBe(true);
            if (stage === "trigger" && outcome === "failed")
              expect(receipts).toEqual([
                expect.objectContaining({
                  kind: "failed",
                  reason: failure.message,
                }),
              ]);
            else {
              expect(receipts).toEqual([
                expect.objectContaining({
                  kind: "activated",
                  reactivationCount: 0,
                }),
              ]);
              await runWrites.until(
                async () =>
                  (await setup.arcHost.listRunViews()).some(
                    (view) =>
                      view.stage === "actioning" &&
                      view.lifecycle ===
                        (outcome === "failed" ? "poisoned" : "completed"),
                  ),
                "run state",
              );
            }
            expect(calls).toBe(
              stage === "trigger" && outcome === "completed" ? 2 : 1,
            );
            await setup.workerHub.stop();
          } finally {
            release.resolve();
            await setup.workerHub.stop();
          }
        }
      }
    },
  );

  it("rejects trigger admission when failed-routine evidence cannot be stored", async () => {
    const setup = await fixture("trigger", async () => failure);
    const error = new Error("Cannot store failed routine.");
    let injected = false;
    const put = setup.routineStore.putRoutine.bind(setup.routineStore);
    vi.spyOn(setup.routineStore, "putRoutine").mockImplementation(
      async (routine) => {
        if (!injected && routine.status === "finished") {
          injected = true;
          throw error;
        }
        await put(routine);
      },
    );
    try {
      await expect(
        collectAsync(setup.workerHub.submitInbound(inbound)),
      ).rejects.toBe(error);
      const routines = await collectAsync(setup.routineStore.listRoutines());
      expect(routines).toHaveLength(1);
      expect(routines[0]!.status).not.toBe("skipped");
    } finally {
      await setup.workerHub.stop();
    }
  });

  it("preserves reported failures from concurrent independent contexts in both stages", async () => {
    for (const stage of ["trigger", "action"] as const) {
      const entered = barrier();
      const release = barrier();
      let calls = 0;
      const setup = await fixture(stage, async () => {
        if (++calls === 2) entered.resolve();
        await release.promise;
        return failure;
      });
      const commits = observeCommits(setup.routineStore);
      // Trigger probes of one submission share a batch, so independent trigger
      // work comes from a second submission. Independent action work comes
      // from a second matching arc activated by the same submission.
      if (stage === "action")
        await setup.arcHost.registerArc(
          "failure-boundary-independent",
          parse(`"arc";
function Independent() {
  this.trigger = () => true;
  $instruct(\`Do the independent work.\`);
}`),
        );
      const submission = Promise.all(
        Array.from({ length: stage === "trigger" ? 2 : 1 }, () =>
          collectAsync(setup.workerHub.submitInbound(inbound)),
        ),
      );
      try {
        await entered.promise;
        release.resolve();
        await submission;
        await commits.until(
          async () =>
            (await collectAsync(setup.routineStore.listRoutines())).filter(
              (routine) => routine.status === "finished",
            ).length === 2,
          "routine write",
        );
        const routines = await collectAsync(setup.routineStore.listRoutines());
        expect(routines).toHaveLength(2);
        for (const routine of routines)
          expect(routine).toMatchObject({
            status: "finished",
            error: {
              code: "test-worker-failed",
              message: "Worker cannot continue.",
            },
          });
        expect(calls).toBe(2);
      } finally {
        release.resolve();
        await submission.catch(() => undefined);
        await setup.workerHub.stop();
      }
    }
  });

  it("normalizes worker exceptions and invalid reports in both execution stages", async () => {
    for (const stage of ["trigger", "action"] as const) {
      for (const mode of ["throws", "invalid"] as const) {
        const setup = await fixture(stage, async () => {
          if (mode === "throws") throw new Error("Worker crashed.");
          return { outcome: "nonsense" } as unknown as RoutineReport;
        });
        const commits = observeCommits(setup.routineStore);
        try {
          const events = await collectAsync(
            setup.workerHub.submitInbound(inbound),
          );
          await commits.until(
            async () =>
              (await collectAsync(setup.routineStore.listRoutines())).some(
                (routine) => routine.status === "finished",
              ),
            "routine write",
          );
          const [routine] = await collectAsync(
            setup.routineStore.listRoutines(),
          );
          expect(routine?.error).toMatchObject({
            code: "backend-error",
            message: expect.any(String),
          });
          if (stage === "trigger")
            expect(events).toEqual([
              {
                kind: "failed",
                arcRunId: routine!.arcRunId,
                routineId: routine!.id,
                reason: routine!.error!.message,
              },
            ]);
          else {
            expect(events).toEqual([
              expect.objectContaining({ kind: "activated" }),
            ]);
            await uponPublication(setup.workerHub, async () =>
              (await setup.workerHub.listWorkEvents(routine!.arcRunId)).some(
                (event) => event.kind === "run:poisoned",
              ),
            );
          }
        } finally {
          await setup.workerHub.stop();
        }
      }
    }
  });

  it("settles a parked trigger's original channel when resumed work reports failure", async () => {
    for (const interrupt of [park, capacity]) {
      let calls = 0;
      const captured = createCapturingLogger();
      const setup = await fixture(
        "trigger",
        async () => (++calls === 1 ? interrupt : failure),
        { logger: captured.logger },
      );
      try {
        const iterator = setup.workerHub
          .submitInbound(inbound)
          [Symbol.asyncIterator]();
        const pending = iterator.next();
        await captured.records.until(
          () =>
            captured.records.some(
              (record) => record.event === "worker_hub.lap.finished",
            ),
          "diagnostic",
        );
        const [routine] = await collectAsync(setup.routineStore.listRoutines());
        await expect(
          setup.workerHub.resume(routine!.arcRunId),
        ).resolves.toMatchObject({ outcome: "resumed" });
        await expect(pending).resolves.toEqual({
          done: false,
          value: {
            kind: "failed",
            arcRunId: routine!.arcRunId,
            routineId: routine!.id,
            reason: failure.message,
          },
        });
        await expect(iterator.next()).resolves.toEqual({
          done: true,
          value: undefined,
        });
        expect(await setup.workerHub.listWorkEvents(routine!.arcRunId)).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              kind: "routine:failed",
              routineId: routine!.id,
              error: { code: "test-worker-failed", message: failure.message },
            }),
          ]),
        );
        await expect(
          setup.workerHub.resume(routine!.arcRunId),
        ).resolves.toMatchObject({ outcome: "missing" });
      } finally {
        await setup.workerHub.stop();
      }
    }
  });

  it("propagates resumed trigger and action operational errors to their owning boundaries", async () => {
    for (const stage of ["trigger", "action"] as const) {
      for (const boundary of ["setup", "routine"] as const) {
        let calls = 0;
        const captured = createCapturingLogger();
        const setup = await fixture(
          stage,
          async () => (++calls === 1 ? park : failure),
          { logger: captured.logger },
        );
        const commits = observeCommits(setup.routineStore);
        const error = new Error(`resumed ${stage} ${boundary} unavailable`);
        const pending = collectAsync(setup.workerHub.submitInbound(inbound));
        // Attach rejection handling before resumed work can fail.
        const settled = pending.then(
          (events) => ({ events }),
          (error: unknown) => ({ error }),
        );
        let probeId = "";
        await commits.until(async () => {
          const routines = await collectAsync(
            setup.routineStore.listRoutines(),
          );
          probeId = routines[0]?.arcRunId ?? "";
          return (
            routines[0]?.status === "transport-lost" &&
            (await setup.arcHost.getRunView(probeId)) !== undefined
          );
        }, "routine write");
        await captured.records.until(
          async () =>
            captured.records.some(
              (record) => record.event === "worker_hub.lap.finished",
            ),
          "diagnostic",
        );
        if (boundary === "setup")
          vi.spyOn(
            setup.arcHost,
            "getRunWorkspaceContext",
          ).mockRejectedValueOnce(error);
        if (boundary === "routine") {
          const put = setup.routineStore.putRoutine.bind(setup.routineStore);
          vi.spyOn(setup.routineStore, "putRoutine").mockImplementation(
            async (routine) => {
              if (routine.status === "finished") throw error;
              await put(routine);
            },
          );
        }
        try {
          if (boundary === "setup")
            await expect(setup.workerHub.resume(probeId)).rejects.toBe(error);
          else {
            await setup.workerHub.resume(probeId);
            await captured.records.until(
              () =>
                captured.records.some(
                  (record) =>
                    record.event === "worker_hub.routine.resume.failed",
                ),
              "diagnostic",
            );
          }
          if (stage === "trigger") {
            await expect(settled).resolves.toEqual({ error });
            await expect(
              setup.workerHub.resume(probeId),
            ).resolves.toMatchObject({ outcome: "missing" });
          } else {
            expect(await settled).toMatchObject({
              events: [expect.objectContaining({ kind: "activated" })],
            });
            expect((await setup.arcHost.getRunView(probeId))?.stage).toBe(
              "actioning",
            );
          }
          expect(
            (await collectAsync(setup.routineStore.listRoutines())).some(
              (routine) => routine.error?.code === "queue-full",
            ),
          ).toBe(false);
          expect(
            (await setup.workerHub.listWorkEvents(probeId)).some(
              (event) => event.kind === "run:poisoned",
            ),
          ).toBe(false);
        } finally {
          await setup.workerHub.stop();
        }
      }
    }
  });

  it("preserves parked siblings and their retries after another trigger probe fails", async () => {
    for (const interruption of [park, capacity]) {
      for (const timing of ["parked", "late-park"] as const) {
        const host = await makeArcHostWithSource(
          "sibling-failure",
          `"arc";
function Main() { this.trigger = () => judge("start"); $enter(Wait); function Wait() { this.guard = () => State.DEFLECTED; } }`,
        );
        const failGate = barrier();
        const parkGate = barrier();
        const callbacks: (() => void)[] = [];
        const cancel = vi.fn();
        const capture = createCapturingLogger();
        let seed = true;
        const both = deferred();
        let calls = 0;
        let siblingId = "";
        const setup = makeWorkerHub({
          arcHost: host,
          workers: {
            [DEFAULT_WORKER_ROLE]: async (task) => {
              if (seed) return completed(task);
              calls++;
              if (calls === 2) both.resolve();
              if (calls === 1) {
                await failGate.promise;
                return failure;
              }
              siblingId = task.arcRunId;
              if (calls === 2) {
                await parkGate.promise;
                return interruption;
              }
              return failure;
            },
          },

          logger: capture.logger,
          capacityRetry: {
            enabled: true,
            schedule: (callback) => {
              callbacks.push(callback);
              return cancel;
            },
          },
        });
        try {
          await collectAsync(setup.workerHub.submitInbound(inbound));
          seed = false;
          const iterator = setup.workerHub
            .submitInbound(inbound)
            [Symbol.asyncIterator]();
          const first = iterator.next();
          await both.promise;
          expect(calls).toBe(2);
          const parked = () =>
            capture.records.until(
              () =>
                capture.records.some(
                  (record) =>
                    record.event === "worker_hub.lap.finished" &&
                    record.arcRunId === siblingId,
                ),
              "diagnostic",
            );
          if (timing === "parked") {
            parkGate.resolve();
            await parked();
          }
          failGate.resolve();
          const failed = await first;
          expect(failed).toMatchObject({
            done: false,
            value: {
              kind: "failed",
              routineId: expect.any(String),
              reason: failure.message,
            },
          });
          parkGate.resolve();
          await parked();
          expect((await host.getRunView(siblingId))?.stage).toBe("triggering");
          expect(cancel).not.toHaveBeenCalled();
          const second = iterator.next();
          if (interruption === capacity) {
            expect(callbacks).toHaveLength(1);
            callbacks[0]!();
          } else
            await expect(
              setup.workerHub.resume(siblingId),
            ).resolves.toMatchObject({ outcome: "resumed" });
          const failedSibling = await second;
          expect(failedSibling).toMatchObject({
            done: false,
            value: {
              kind: "failed",
              arcRunId: siblingId,
              routineId: expect.any(String),
              reason: failure.message,
            },
          });
          expect(failedSibling.value).not.toEqual(failed.value);
          expect(await iterator.next()).toEqual({
            done: true,
            value: undefined,
          });
          expect(calls).toBe(3);
        } finally {
          failGate.resolve();
          parkGate.resolve();
          await setup.workerHub.stop();
        }
      }
    }
  });

  it("keeps sibling admission open when activated action infrastructure fails", async () => {
    const capture = createCapturingLogger();
    const setup = await fixture("action", async () => failure, {
      logger: capture.logger,
    });
    await setup.arcHost.registerArc(
      "scoped",
      parse(`"arc";
function Scoped() { this.trigger = () => true; $instruct("Work in the selected workspace."); }`),
      { workspaceScope: "arc", bundle: {}, contextIsolation: "role" },
    );
    const put = setup.routineStore.putRoutine.bind(setup.routineStore);
    let injected = false;
    vi.spyOn(setup.routineStore, "putRoutine").mockImplementation(
      async (routine) => {
        if (!injected && routine.status === "finished") {
          injected = true;
          throw new Error("Action routine store unavailable.");
        }
        await put(routine);
      },
    );
    try {
      const iterator = setup.workerHub
        .submitInbound(inbound)
        [Symbol.asyncIterator]();
      const events = [
        (await iterator.next()).value,
        (await iterator.next()).value,
      ];
      const gate = events.find((event) => event?.kind === "handshake-required");
      if (gate?.kind !== "handshake-required")
        throw new Error("Expected workspace handshake.");
      expect(events).toContainEqual(
        expect.objectContaining({ kind: "activated" }),
      );
      await capture.records.until(
        () =>
          capture.records.some(
            (record) => record.event === "worker_hub.lap.failed",
          ),
        "diagnostic",
      );
      await expect(
        setup.workerHub.handshake(gate.handshakeId, { workspace: "/tmp" }),
      ).resolves.toMatchObject({ status: "ok" });
      expect((await iterator.next()).value).toMatchObject({
        kind: "activated",
      });
      expect((await iterator.next()).value).toMatchObject({
        kind: "handshake-settled",
        outcome: "proceeded",
      });
      expect(await iterator.next()).toEqual({ done: true, value: undefined });
      expect(injected).toBe(true);
    } finally {
      await setup.workerHub.stop();
    }
  });

  it.each(["completed", "parked", "failed"] as const)(
    "discards late %s results without recreating retired probe bookkeeping",
    async (outcome) => {
      const host = await makeArcHostWithSource(
        "late-infrastructure-result",
        `"arc";
function Main() { this.trigger = () => judge("start"); $enter(Wait); function Wait() { this.guard = () => State.DEFLECTED; } }`,
      );
      let seed = true;
      const both = deferred();
      let calls = 0;
      let siblingId = "";
      const failGate = barrier();
      const parkGate = barrier();
      const cancel = vi.fn();
      const setup = makeWorkerHub({
        arcHost: host,

        workers: {
          [DEFAULT_WORKER_ROLE]: async (task) => {
            if (seed) return completed(task);
            calls++;
            if (calls === 2) both.resolve();
            if (calls === 1) {
              await failGate.promise;
              return failure;
            }
            siblingId = task.arcRunId;
            await parkGate.promise;
            return outcome === "parked"
              ? capacity
              : outcome === "failed"
                ? failure
                : completed(task);
          },
        },
        capacityRetry: { enabled: true, schedule: () => cancel },
      });
      try {
        await collectAsync(setup.workerHub.submitInbound(inbound));
        seed = false;
        const error = new Error("Routine store unavailable.");
        const put = setup.routineStore.putRoutine.bind(setup.routineStore);
        vi.spyOn(setup.routineStore, "putRoutine").mockImplementation(
          async (routine) => {
            if (routine.status === "finished" && routine.error) throw error;
            await put(routine);
          },
        );
        const pending = collectAsync(setup.workerHub.submitInbound(inbound));
        const rejected = expect(pending).rejects.toBe(error);
        await both.promise;
        expect(calls).toBe(2);
        let terminated = false;
        void pending.then(
          () => {
            terminated = true;
          },
          () => {
            terminated = true;
          },
        );
        failGate.resolve();
        await untilOwnership(
          () => probeRetention(setup.workerHub).transient.triggerProbes,
          0,
          "setup.workerHub.triggerProbes",
        );
        expect(terminated).toBe(false);
        parkGate.resolve();
        await rejected;
        // Stream failure joins the retired invocation; its late result cannot
        // publish a continuation or recreate probe bookkeeping.
        await untilOwnership(
          () => probeRetention(setup.workerHub).transient.taskInvocations,
          0,
          "setup.workerHub.taskInvocations",
        );
        if (outcome === "parked") {
          expect(cancel).not.toHaveBeenCalled();
          expect(
            (await collectAsync(setup.routineStore.listRoutines(siblingId)))[0]
              ?.status,
          ).toBe("skipped");
        }
        await expect(setup.workerHub.resume(siblingId)).resolves.toMatchObject({
          outcome: "missing",
        });
        expect(calls).toBe(2);
        await untilOwnership(
          () => probeRetention(setup.workerHub).transient.taskInvocations,
          0,
          "setup.workerHub.taskInvocations",
        );
        expect(probeRetention(setup.workerHub).transient).toMatchObject({
          laps: 0,
          lapFailures: 0,
          submissions: 0,
          triggerProbes: 0,
          scopes: 0,
        });
      } finally {
        failGate.resolve();
        parkGate.resolve();
        await setup.workerHub.stop();
      }
    },
  );

  it("dispatches successful sibling activation when the last probe fails", async () => {
    const host = await makeArcHostWithSource(
      "mixed-failure",
      `"arc";
function Main() { this.trigger = () => judge("start"); $enter(Wait); function Wait() { this.guard = () => State.DEFLECTED; } }`,
    );
    let seed = true;
    let calls = 0;
    const both = barrier();
    const failGate = barrier();
    const capture = createCapturingLogger();
    let successfulProbe = "";
    const setup = makeWorkerHub({
      arcHost: host,
      logger: capture.logger,

      workers: {
        [DEFAULT_WORKER_ROLE]: async (task) => {
          if (seed) return completed(task);
          calls += 1;
          if (calls === 2) both.resolve();
          if (task.arcRunId === successfulProbe) {
            return completed(task);
          }
          await failGate.promise;
          return failure;
        },
      },
    });
    try {
      const initial = await collectAsync(
        setup.workerHub.submitInbound(inbound),
      );
      seed = false;
      const begin = host.begin.bind(host);
      vi.spyOn(host, "begin").mockImplementationOnce(async (input) => {
        const steps = await begin(input);
        if (steps[0]?.kind !== "trigger")
          throw new Error("Expected fresh trigger probe.");
        successfulProbe = steps[0].arcRunId;
        return steps;
      });
      const pending = collectAsync(setup.workerHub.submitInbound(inbound));
      await both.promise;
      expect(calls).toBe(2);
      await capture.records.until(
        () =>
          capture.records.some(
            (record) =>
              record.event === "worker_hub.lap.finished" &&
              record.arcRunId === successfulProbe,
          ),
        "diagnostic",
      );
      failGate.resolve();
      const events = await pending;
      expect(events).toEqual([
        expect.objectContaining({
          kind: "failed",
          routineId: expect.any(String),
          reason: failure.message,
        }),
        expect.objectContaining({ kind: "activated" }),
      ]);
      expect(events[1]).not.toEqual(initial[0]);
    } finally {
      failGate.resolve();
      await setup.workerHub.stop();
    }
  });

  it("releases queued work belonging to the same failed probe", async () => {
    const host = await makeArcHostWithSource(
      "failed-queued",
      `"arc";
function One() { this.hostParams = { workerRole: "one" }; this.trigger = () => judge("one"); }
function Two() { this.hostParams = { workerRole: "two" }; this.trigger = () => judge("two"); }`,
    );
    const cancel = vi.fn();
    const setup = makeWorkerHub({
      arcHost: host,
      workers: { one: async () => failure, two: async () => capacity },
      capacityRetry: { enabled: true, schedule: () => cancel },
    });
    try {
      const events = await collectAsync(setup.workerHub.submitInbound(inbound));
      expect(events).toHaveLength(1);
      const event = events[0]!;
      if (event.kind !== "failed") throw new Error("Expected failure.");
      expect(cancel).toHaveBeenCalledOnce();
      await expect(
        setup.workerHub.resume(event.arcRunId),
      ).resolves.toMatchObject({ outcome: "missing" });
    } finally {
      await setup.workerHub.stop();
    }
  });

  it("surfaces every failed probe and every failed routine within a shared probe", async () => {
    for (const separateRoles of [false, true]) {
      const roots = separateRoles
        ? ["One", "Two"]
        : ["One", "Two", "Three", "Four"];
      const host = await makeArcHostWithSource(
        "many-failures",
        `"arc"; ${roots
          .map(
            (name) => `function ${name}() {
        ${separateRoles ? `this.hostParams = { workerRole: "${name}" };` : ""}
        this.trigger = () => judge("${name}"); $enter(Wait); function Wait() { this.guard = () => State.DEFLECTED; }
      }`,
          )
          .join("\n")}`,
      );
      let seed = !separateRoles;
      const worker: RoleWorker = async (task) =>
        seed ? completed(task) : failure;
      const setup = makeWorkerHub({
        arcHost: host,
        workers: separateRoles
          ? { One: worker, Two: worker }
          : { [DEFAULT_WORKER_ROLE]: worker },
      });
      try {
        if (seed) {
          expect(
            await collectAsync(setup.workerHub.submitInbound(inbound)),
          ).toHaveLength(4);
          seed = false;
        }
        const events = await collectAsync(
          setup.workerHub.submitInbound(inbound),
        );
        expect(events).toHaveLength(separateRoles ? 2 : 5);
        expect(
          new Set(events.map((event) => "arcRunId" in event && event.arcRunId))
            .size,
        ).toBe(separateRoles ? 1 : 5);
        const routineIds = new Set<string>();
        for (const event of events) {
          if (event.kind !== "failed")
            throw new Error("Expected a routine failure.");
          routineIds.add(event.routineId);
          expect(
            await setup.workerHub.listWorkEvents(event.arcRunId),
          ).toContainEqual(
            expect.objectContaining({
              kind: "routine:failed",
              routineId: event.routineId,
              error: { code: failure.code, message: event.reason },
            }),
          );
        }
        expect(routineIds.size).toBe(events.length);
      } finally {
        await setup.workerHub.stop();
      }
    }
  });
});
