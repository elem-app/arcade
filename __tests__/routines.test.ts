import { parse } from "@elem-app/arc/parser";
import { describe, expect, it, vi } from "vitest";

import {
  AgentRoutineReportSchema,
  validateRoutineReport,
  type RoutineReport,
} from "../src/index.js";
import {
  DEFAULT_WORKER_ROLE,
  InMemoryArcHostStore,
  arcRunKey,
  probeRetention,
  type ArcRunId,
  type OutboundMessage,
  type RoleWorker,
  type Task,
  type WorkEvent,
  type WorkerHubService,
} from "../src/testing.js";
import {
  ALICE_OWNER,
  GREET_SOURCE,
  WATCH_SOURCE,
  collectAsync,
  createCapturingLogger,
  makeArcHost,
  makeArcHostWithSource,
  makeWorkerHub,
} from "./helpers.js";
import { CallLog, trackCalls, untilOwnership } from "./signals.js";
import {
  createTestArcHost,
  executionControlFor,
  observeRuns,
} from "./work-event-fixtures.js";
import {
  observeCommits,
  recordAdvanceInputs,
  settleFirstRoutine,
  submitActivation,
} from "./worker-hub-helpers.js";

describe("Routines, dialog projection, and work events", () => {
  it("maps an escaping worker exception to backend-error", async () => {
    const arcHost = await makeArcHostWithSource("watch", WATCH_SOURCE);
    const routineStore = executionControlFor(arcHost);
    const { workerHub } = makeWorkerHub({
      arcHost,
      routineStore,
      workerSlots: { default: "openai-sdk" },
      openAiSdk: {
        apiKey: "sk-test",
        run: async () => {
          throw new Error("openai failed");
        },
      },
    });

    const { routine } = await settleFirstRoutine(workerHub, routineStore);
    expect(routine).toMatchObject({
      status: "finished",
      error: { code: "backend-error", message: "openai failed" },
    });
  });

  it("preserves the host dialog at dispatch and projects new messages on the next advance", async () => {
    const arcHost = await makeArcHostWithSource(
      "watch",
      `"arc";
function Watch() {
  this.trigger = () => true;
  this.hostParams = { workerRole: "researcher" };
  $instruct(\`Collect the replies.\`);
  $instruct(\`Watch for updates.\`);
}`,
    );
    const begin = arcHost.begin.bind(arcHost);
    vi.spyOn(arcHost, "begin").mockImplementationOnce(async (input) => {
      const steps = await begin(input);
      const step = steps[0];
      if (step?.kind !== "action") throw new Error("Expected an action task");
      // Both writes commit after the host creates the task, before the hub sees it.
      for (const [role, content] of [
        ["researcher", "approved"],
        ["other-role", "secret"],
      ] as const) {
        await arcHost.recordMessage(step.arcRunId, {
          from: { kind: "audience", name: "supervisor", ofRole: role },
          to: { kind: "role", role: role },
          content,
        });
      }
      return steps;
    });
    const received = new CallLog<Task>();
    const { workerHub } = makeWorkerHub({
      arcHost,
      workers: {
        researcher: async (task) => {
          received.push(task);
          return { outcome: "completed" };
        },
      },
    });

    await submitActivation(workerHub, "watch it");
    await received.reached(2);

    expect(received[0]?.dialog).toEqual({
      view: "researcher",
      cursor: { user: 1, self: 0 },
      lastTurns: [{ role: "user", message: "watch it" }],
    });
    expect(received[1]?.dialog.lastTurns).toEqual([
      { role: "user", message: "watch it" },
      { role: "self", message: "(forwarded from supervisor) approved" },
    ]);
  });

  it("runs registered role workers and marks routines completed", async () => {
    const arcHost = await makeArcHostWithSource("watch", WATCH_SOURCE);
    const routineStore = executionControlFor(arcHost);
    const advanceInputs = recordAdvanceInputs(arcHost);
    const worker = vi.fn(async () => ({ outcome: "completed" as const }));
    const { workerHub } = makeWorkerHub({
      arcHost,
      routineStore,
      workers: { researcher: worker },
    });

    const { arcRunId } = await settleFirstRoutine(workerHub, routineStore);

    await advanceInputs.reached(1);
    expect(advanceInputs[0]).toMatchObject({ reports: [] });
    expectAppliedCoverage(advanceInputs[0]);
    expect(worker).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "instruction",
        role: "researcher",
        arcRunId,
        dialog: expect.objectContaining({ view: "researcher" }),
      }),
      expect.objectContaining({
        workspacePath: expect.any(String),
        workspaceBundle: {},
      }),
      expect.objectContaining({
        emit: expect.any(Function),
        logToolEvent: expect.any(Function),
      }),
    );
    expect(await collectAsync(routineStore.listRoutines(arcRunId))).toEqual([
      expect.objectContaining({
        role: "researcher",
        status: "finished",
      }),
    ]);
  });

  it("normalizes handler reports and failures", async () => {
    const reportHost = await makeArcHostWithSource("watch", WATCH_SOURCE);
    const advanceInputs = recordAdvanceInputs(reportHost);
    const reportHandler = vi.fn(async () => ({
      outcome: "completed" as const,
    }));
    const { workerHub: reportWorkerHub, routineStore: reportStore } =
      makeWorkerHub({
        arcHost: reportHost,
        workers: { researcher: reportHandler },
      });

    const { routine: reported } = await settleFirstRoutine(
      reportWorkerHub,
      reportStore,
    );
    expect(reported).toMatchObject({ status: "finished" });
    expect(reported.error).toBeUndefined();
    await advanceInputs.reached(1);
    expectAppliedCoverage(advanceInputs[0]);

    const failingHost = await makeArcHostWithSource("watch", WATCH_SOURCE);
    const failingHandler = vi.fn(async () => {
      throw new Error("boom");
    });
    const { workerHub: failingWorkerHub, routineStore } = makeWorkerHub({
      arcHost: failingHost,
      workers: { researcher: failingHandler },
    });

    const { routine } = await settleFirstRoutine(
      failingWorkerHub,
      routineStore,
    );
    expect(routine).toEqual(
      expect.objectContaining({
        status: "finished",
        error: { code: "handler-error", message: "boom" },
      }),
    );
  });

  it("maps an in-process callback exception to handler-error", async () => {
    const arcHost = await makeArcHostWithSource("watch", WATCH_SOURCE);
    const { workerHub, routineStore } = makeWorkerHub({
      arcHost,
      workers: {
        researcher: async () => {
          throw new Error("callback failed");
        },
      },
    });

    const { routine } = await settleFirstRoutine(workerHub, routineStore);
    expect(routine).toMatchObject({
      status: "finished",
      error: { code: "handler-error", message: "callback failed" },
    });
  });

  it("applies every flat routine report variant exhaustively", async () => {
    const reports: RoutineReport[] = [
      { outcome: "completed" },
      { outcome: "disposition", deflect: {} },
      { outcome: "disposition", interrupt: { id: "external", reason: "ping" } },
      { error: "failed", code: "agent-failed", message: "failed" },
      {
        error: "unavailable",
        code: "temporarily-unavailable",
        message: "unavailable",
      },
      { suspension: "paused" },
      {
        suspension: "capacity-limited",
        reason: {
          reason: "provider overloaded",
          provider: "custom",
          message: "overloaded",
        },
      },
      {
        suspension: "transport-lost",
        reason: {
          reason: "network timeout",
          message: "timed out",
        },
      },
    ];

    for (const report of reports) {
      const arcHost = await makeArcHostWithSource("watch", WATCH_SOURCE);
      const advanceInputs = recordAdvanceInputs(arcHost);
      const { workerHub, routineStore } = makeWorkerHub({
        arcHost,
        workers: { researcher: async () => report },
      });
      const { routine } = await settleFirstRoutine(workerHub, routineStore);
      if (report.suspension !== undefined) {
        expect(routine.status).toBe(
          report.suspension === "paused" ? "paused" : report.suspension,
        );
      } else if (report.error === "unavailable") {
        expect(routine).toMatchObject({
          status: "skipped",
          error: { code: report.code, message: report.message },
        });
      } else {
        expect(routine.status).toBe("finished");
        await advanceInputs.reached(1);
        if (report.outcome === "completed")
          expectAppliedCoverage(advanceInputs[0]);
        else expect(advanceInputs[0]).toMatchObject({ reports: [report] });
      }
    }
  });

  it("accepts exactly one disposition payload and keeps dispositions out of agent reports", () => {
    for (const report of [
      { outcome: "disposition", deflect: {} },
      { outcome: "disposition", interrupt: { id: "external" } },
      { outcome: "disposition", interrupt: { id: "external", reason: "ping" } },
      { outcome: "disposition", deflect: {}, backendDetails: { step: 1 } },
    ]) {
      expect(validateRoutineReport(report)).toEqual(report);
      expect(AgentRoutineReportSchema.safeParse(report).success).toBe(false);
    }
    for (const report of [
      { outcome: "disposition" },
      { outcome: "disposition", deflect: {}, interrupt: { id: "external" } },
      { outcome: "disposition", deflect: true },
      { outcome: "disposition", deflect: { reason: "misplaced" } },
      { outcome: "disposition", interrupt: {} },
      { outcome: "disposition", interrupt: { id: "" } },
      {
        outcome: "disposition",
        interrupt: { id: "external", reason: undefined },
      },
      { outcome: "disposition", deflect: {}, semantic: {} },
      { outcome: "completed", deflect: {} },
      { outcome: "deflected" },
    ]) {
      expect(() => validateRoutineReport(report)).toThrow("failed validation");
    }
  });

  it("passes a disposition on a semantic task through without semantic results", async () => {
    const arcHost = await makeArcHostWithSource("judge", JUDGE_SOURCE);
    const advanceInputs = recordAdvanceInputs(arcHost);
    const report = {
      outcome: "disposition",
      interrupt: { id: "external" },
    } as const;
    const { workerHub, routineStore } = makeWorkerHub({
      arcHost,
      workers: { researcher: async () => report },
    });

    const { routine } = await settleFirstRoutine(workerHub, routineStore);
    expect(routine.task.kind).toBe("semantic");
    await advanceInputs.reached(1);
    expect(advanceInputs[0]).toMatchObject({ reports: [report] });
  });

  it("rejects malformed and multiply discriminated routine reports", async () => {
    expect(() => validateRoutineReport({})).toThrow("failed validation");
    expect(() =>
      validateRoutineReport({ outcome: "completed", unexpected: true }),
    ).toThrow("failed validation");
    expect(() =>
      validateRoutineReport({ outcome: "completed", suspension: "paused" }),
    ).toThrow("failed validation");

    const arcHost = await makeArcHostWithSource("watch", WATCH_SOURCE);
    const { workerHub, routineStore } = makeWorkerHub({
      arcHost,
      workers: {
        researcher: async () =>
          ({ outcome: "completed", semantic: "invalid" }) as never,
      },
    });
    const { routine } = await settleFirstRoutine(workerHub, routineStore);
    expect(routine).toMatchObject({
      status: "finished",
      error: { code: "backend-error" },
    });
  });

  it("validates observation outcomes structurally by status", () => {
    const report = (outcome: unknown) => ({
      outcome: "completed",
      semantic: { observations: { "observe:trip": outcome } },
    });
    for (const outcome of [
      { status: "resolved", value: "Kyoto" },
      { status: "resolved", value: ["a", "b"] },
      {
        status: "resolved",
        value: { destination: "Kyoto", stops: [{ city: "Nara", nights: 1 }] },
      },
      { status: "unknown" },
      { status: "needs-user" },
      { fields: { trip: { status: "resolved", value: { city: "Nara" } } } },
    ]) {
      expect(validateRoutineReport(report(outcome))).toEqual(report(outcome));
    }
    for (const outcome of [
      { status: "resolved" },
      { status: "unknown", value: "Kyoto" },
      { status: "needs-user", value: "Kyoto" },
      { status: "resolved", value: { destination: null } },
      { status: "resolved", value: [{ city: "Nara" }, "Osaka"] },
      { status: "fields", fields: {} },
    ]) {
      expect(() => validateRoutineReport(report(outcome))).toThrow(
        "failed validation",
      );
    }
  });

  it("persists backendDetails for every report variant with deterministic resume overwrite", async () => {
    const arcHost = await makeArcHostWithSource("watch", WATCH_SOURCE);
    const routineStore = executionControlFor(arcHost);
    const commits = observeCommits(routineStore);
    let invocation = 0;
    const { workerHub } = makeWorkerHub({
      arcHost,
      routineStore,
      workers: {
        researcher: async () => {
          invocation += 1;
          if (invocation === 1) {
            return {
              suspension: "paused",
              backendDetails: { step: 1 },
            } as const;
          }
          if (invocation === 2) {
            return {
              suspension: "paused",
              backendDetails: { step: 2 },
            } as const;
          }
          return { outcome: "completed", backendDetails: null } as const;
        },
      },
    });

    const { arcRunId, routine } = await settleFirstRoutine(
      workerHub,
      routineStore,
    );
    await expect(routineStore.getRoutine(routine.id)).resolves.toMatchObject({
      status: "paused",
      backendDetails: { step: 1 },
    });

    await untilOwnership(
      () => probeRetention(workerHub).transient.continuations,
      1,
      "workerHub.continuations",
    );
    await workerHub.resume(arcRunId);
    await commits.until(async () => {
      const current = await routineStore.getRoutine(routine.id);
      return (
        current?.status === "paused" &&
        current.backendDetails !== null &&
        typeof current.backendDetails === "object" &&
        !Array.isArray(current.backendDetails) &&
        (current.backendDetails as Record<string, unknown>)["step"] === 2
      );
    }, "routine write");
    await untilOwnership(
      () => probeRetention(workerHub).transient.continuations,
      1,
      "workerHub.continuations",
    );
    await workerHub.resume(arcRunId);
    await commits.until(
      async () =>
        (await routineStore.getRoutine(routine.id))?.status === "finished",
      "routine write",
    );
    const finished = await routineStore.getRoutine(routine.id);
    expect(finished).toMatchObject({ status: "finished" });
    expect(finished).not.toHaveProperty("backendDetails");
  });

  it("rejects a custom backend completed semantic report missing a requested id", async () => {
    const arcHost = await makeArcHostWithSource("judge", JUDGE_SOURCE);
    const { workerHub, routineStore } = makeWorkerHub({
      arcHost,
      workers: {
        researcher: async () => ({ outcome: "completed" }),
      },
    });

    const { routine } = await settleFirstRoutine(workerHub, routineStore);
    expect(routine).toMatchObject({
      status: "finished",
      error: {
        code: "backend-error",
        message: expect.stringContaining(
          "worker report.semantic is required for semantic work",
        ),
      },
    });
  });

  it("records custom backend semantic drift before applying the normalized report", async () => {
    const arcHost = await makeArcHostWithSource("judge", JUDGE_SOURCE);
    const advanceInputs = recordAdvanceInputs(arcHost);
    const { logger, records } = createCapturingLogger();
    const { workerHub, routineStore } = makeWorkerHub({
      arcHost,
      logger,
      workers: {
        researcher: async (task) => ({
          outcome: "completed",
          semantic: {
            judgments: {
              [judgmentId(task)]: false,
              "judge:extra": false,
            },
            observations: {
              "observe:extra": { status: "unknown" },
            },
          },
        }),
      },
    });

    const { routine } = await settleFirstRoutine(workerHub, routineStore);
    await advanceInputs.reached(1);
    expect(advanceInputs[0]).toMatchObject({
      reports: [
        {
          outcome: "completed",
          semantic: { judgments: { [judgmentId(routine.task)]: false } },
        },
      ],
    });
    expect(
      (advanceInputs[0] as { reports: RoutineReport[] }).reports[0],
    ).not.toHaveProperty(["semantic", "observations", "observe:extra"]);
    expect(records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event: "worker_hub.semantic_report_drift",
          unrequestedJudgments: ["judge:extra"],
          unrequestedObservations: ["observe:extra"],
        }),
      ]),
    );
  });

  it("keeps paused handler routines running", async () => {
    const arcHost = await makeArcHostWithSource("watch", WATCH_SOURCE);
    const { workerHub, routineStore } = makeWorkerHub({
      arcHost,
      workers: {
        researcher: async () => ({ suspension: "paused" }),
      },
    });

    const { arcRunId, routine } = await settleFirstRoutine(
      workerHub,
      routineStore,
    );

    expect(await collectAsync(routineStore.listRoutines(arcRunId))).toEqual([
      expect.objectContaining({ id: routine.id, status: "paused" }),
    ]);
  });

  it("emits ordered structured logs for inbound and outbound messages", async () => {
    const arcHost = await makeArcHostWithSource("watch", WATCH_SOURCE);
    const worker: RoleWorker = async (_task, _context, effects) => {
      await effects.emit({
        situation: { cause: "reply" },
        content: "Research update.",
      });
      return { outcome: "completed" };
    };
    const { logger, records } = createCapturingLogger();
    const { workerHub } = makeWorkerHub({
      arcHost,
      logger,
      workers: { researcher: worker },
    });
    const emitted = new CallLog<OutboundMessage>();
    workerHub.registerOutboundHandler(
      { role: "researcher", audience: "originator", cause: "reply" },
      (message) => {
        emitted.push(message);
      },
    );

    const arcRunId = await submitActivation(workerHub, "watch this");

    await emitted.reached(1);
    const entries = records.filter(
      (entry) =>
        entry.level === "info" &&
        ["worker_hub.inbound.accepted", "worker_hub.outbound.emitted"].includes(
          entry.event,
        ),
    );
    expect(entries.map((entry) => entry.event)).toEqual([
      "worker_hub.inbound.accepted",
      "worker_hub.outbound.emitted",
    ]);
    expect(entries).toMatchObject([
      {
        domain: "messaging",
        arcRunId,
        audience: { name: "originator" },
        metadata: { principal: ALICE_OWNER },
      },
      {
        domain: "messaging",
        arcRunId,
        situation: {
          role: "researcher",
          audience: "originator",
          cause: "reply",
        },
      },
    ]);
    expect(entries.every((entry) => !("content" in entry))).toBe(true);
    expect(
      records
        .filter(
          (entry) => entry.level === "debug" && entry.domain === "messaging",
        )
        .map((entry) => ({ event: entry.event, content: entry.content })),
    ).toEqual(
      expect.arrayContaining([
        {
          event: "worker_hub.inbound.content",
          content: "watch this",
        },
        {
          event: "worker_hub.outbound.content",
          content: "Research update.",
        },
      ]),
    );
  });

  it("poisons the run when handler work fails", async () => {
    const store = new InMemoryArcHostStore();
    const writes = observeRuns(store);
    const arcHost = await createTestArcHost({ store });
    await arcHost.registerArc("greet", parse(GREET_SOURCE));
    const advanceInputs = recordAdvanceInputs(arcHost);
    const worker = trackCalls(
      vi.fn<RoleWorker>(async () => {
        throw new Error("model timed out");
      }),
    );
    const { workerHub } = makeWorkerHub({
      arcHost,
      workers: { greeter: worker },
    });

    const arcRunId = await submitActivation(workerHub, "hi");
    await worker.reached(1);
    expect(worker).toHaveBeenCalledTimes(1);
    await advanceInputs.reached(1);
    expect(advanceInputs).toEqual([
      {
        reports: [
          {
            error: "failed",
            code: "handler-error",
            message: "model timed out",
          },
        ],
        instructionCoverage: {
          "instruction:[arc:greet:Greet]:[node:greet:Greet]:body/0": "failed",
        },
      },
    ]);
    await writes.until(
      async () =>
        (await store.getState(arcRunKey(arcRunId)))?.lifecycle === "poisoned",
      "poisoned run",
    );
    await expect(store.getState(arcRunKey(arcRunId))).resolves.toEqual(
      expect.objectContaining({ lifecycle: "poisoned" }),
    );
  });

  it("does not commit paused handler results as ignored coverage", async () => {
    const arcHost = await makeArcHostWithSource("greet", GREET_SOURCE);
    const advanceInputs = recordAdvanceInputs(arcHost);
    const worker = trackCalls(
      vi.fn<RoleWorker>(async () => ({
        suspension: "paused",
      })),
    );
    const { workerHub, routineStore } = makeWorkerHub({
      arcHost,
      workers: { greeter: worker },
    });

    const commits = observeCommits(routineStore);
    const id = await submitActivation(workerHub, "hi");

    await worker.reached(1);
    await commits.after(
      0,
      (entry) =>
        entry.kind === "routine" &&
        entry.arcRunId === id &&
        entry.status === "paused",
      "paused worker",
    );
    await commits.after(
      0,
      (entry) =>
        entry.kind === "control" &&
        entry.arcRunId === id &&
        entry.status === "paused",
      "paused control",
    );
    await untilOwnership(
      () => {
        const { taskInvocations, runDrains } =
          probeRetention(workerHub).transient;
        return taskInvocations + runDrains;
      },
      0,
      "pause processing",
    );
    expect(advanceInputs).toEqual([]);
  });
});

/** An action-stage researcher judgment, whose answer gates the instruction. */
const JUDGE_SOURCE = `"arc";
function Watch() {
  this.trigger = () => true;
  this.hostParams = { workerRole: "researcher" };
  if (judge(\`is the work ready\`)) {
    $instruct(\`Proceed.\`);
  }
}`;

/** Assert an advance input applied every instruction it covers. */
function expectAppliedCoverage(input: unknown): void {
  const coverage = (input as { instructionCoverage: Record<string, string> })
    .instructionCoverage;
  expect(Object.values(coverage)).not.toHaveLength(0);
  for (const value of Object.values(coverage)) expect(value).toBe("applied");
}

/** The id of the single judgment a semantic task requests. */
function judgmentId(task: Task): string {
  if (task.kind !== "semantic") throw new Error("expected semantic task");
  return task.requests[0]!.briefId;
}

describe("transition views and position events", () => {
  const STALE_SOURCE = `
"arc";

function Main() {
  this.trigger = () => { return true; };
  $enter(Empty);
  $enter(A);
  $enter(B);
  function Empty() {}
  function A() {
    this.hostParams = { workerRole: "researcher" };
    $instruct(\`emit token\`);
  }
  function B() {
    this.hostParams = { workerRole: "researcher" };
    this.guard = () => {
      if (Dialog.lastTurns(1) != [{ role: "self", message: "token-42" }]) {
        return State.SKIPPED;
      }
    };

    $instruct(\`b work\`);  }
}
`;

  async function runStaleFlow(): Promise<{
    workerHub: WorkerHubService;
    arcRunId: ArcRunId;
    texts: string[];
  }> {
    const arcHost = await makeArcHost();
    await arcHost.registerArc("stale", parse(STALE_SOURCE));
    const texts = new CallLog<string>();
    const worker: RoleWorker = async (task, _context, effects) => {
      if (task.kind === "instruction") {
        const text = String(task.texts[0]);
        texts.push(text);
        if (text.includes("emit token")) {
          await effects.emit({
            situation: { cause: "reply" },
            content: "token-42",
          });
        }
      }
      return { outcome: "completed" };
    };
    const { workerHub } = makeWorkerHub({
      arcHost,
      workers: { researcher: worker },
    });
    const arcRunId = await submitActivation(workerHub, "go");
    await texts.reached(2);
    return { workerHub, arcRunId, texts };
  }

  it("makes mid-lap history visible to the next node's view within one lap", async () => {
    // A's worker appends an outbound to history mid-lap; the transition into B
    // rotates the view, so B's guard sees it and B's work dispatches — the
    // original staleness defect, fixed.
    const { texts } = await runStaleFlow();
    expect(texts).toEqual(["emit token", "b work"]);
  });

  it("persists node entered/exited work events from acknowledged transitions", async () => {
    const { workerHub, arcRunId } = await runStaleFlow();
    const events = await workerHub.listWorkEvents(arcRunId);
    const nodeEvents = events
      .filter(
        (event): event is Extract<WorkEvent, { kind: `node:${string}` }> =>
          event.kind === "node:entered" || event.kind === "node:exited",
      )
      .map((event) => `${event.kind}:${event.nodeName}:${event.role}`);
    expect(nodeEvents).toContain("node:entered:A:researcher");
    // An exit's transition rotates to the position it returns to — Main here,
    // whose worker role is the default role.
    expect(nodeEvents).toContain(`node:exited:A:${DEFAULT_WORKER_ROLE}`);
    expect(nodeEvents).toContain("node:entered:B:researcher");
    const emptyEntered = nodeEvents.indexOf(
      `node:entered:Empty:${DEFAULT_WORKER_ROLE}`,
    );
    const emptyExited = nodeEvents.indexOf(
      `node:exited:Empty:${DEFAULT_WORKER_ROLE}`,
    );
    expect(emptyEntered).toBeGreaterThanOrEqual(0);
    expect(emptyExited).toBeGreaterThan(emptyEntered);
  });
});
