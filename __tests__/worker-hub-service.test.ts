import { parse } from "@elem-app/arc/parser";
import { toArcRef } from "@elem-app/arc/runtime";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import type { Backend, RoutineInput, RoutineReport } from "../src/index.js";
import {
  FileRoutineDiagnosticsStore,
  probeRetention,
  WorkerHubService,
  type ArcHostService,
} from "../src/testing.js";
import {
  ALICE_OWNER,
  collectAsync,
  deferred,
  makeArcHost,
  makeArcHostWithSource,
  makeWorkerHub,
  observeHubProgress,
  WATCH_SOURCE,
} from "./helpers.js";
import { CallLog, untilOwnership } from "./signals.js";
import {
  executionControlFor,
  uponPublication,
  workEventsFor,
} from "./work-event-fixtures.js";
import {
  observeCommits,
  settleFirstRoutine,
  submitActivation,
} from "./worker-hub-helpers.js";

describe("Worker hub worker selection", () => {
  it("routes an explicit role slot before an in-process registration", async () => {
    const arcHost = await makeArcHostWithSource("watch", WATCH_SOURCE);
    const configured = vi.fn(async () => ({ outcome: "completed" }) as const);
    const embedded = vi.fn(
      async () => ({ outcome: "disposition", deflect: {} }) as const,
    );
    const workerHub = await createWorkerHub(arcHost);
    workerHub.addBackend(
      "configured-agent",
      workerBackend(["role"], configured),
    );
    workerHub.registerRoleWorker("researcher", embedded);
    await workerHub.start({
      workers: { roles: { researcher: { backend: "configured-agent" } } },
    });

    await settleFirstRoutine(workerHub, executionControlFor(arcHost));

    expect(configured).toHaveBeenCalledOnce();
    expect(embedded).not.toHaveBeenCalled();
  });

  it("routes an in-process registration before the default worker slot", async () => {
    const arcHost = await makeArcHostWithSource("watch", WATCH_SOURCE);
    const fallback = vi.fn(
      async () => ({ outcome: "disposition", deflect: {} }) as const,
    );
    const embedded = vi.fn(async () => ({ outcome: "completed" }) as const);
    const workerHub = await createWorkerHub(arcHost);
    workerHub.addBackend("default-agent", workerBackend(["default"], fallback));
    workerHub.registerRoleWorker("researcher", embedded);
    await workerHub.start({
      workers: { default: { backend: "default-agent" } },
    });

    await settleFirstRoutine(workerHub, executionControlFor(arcHost));

    expect(embedded).toHaveBeenCalledOnce();
    expect(fallback).not.toHaveBeenCalled();
  });

  it("routes an unbound role through the default worker slot", async () => {
    const arcHost = await makeArcHostWithSource("watch", WATCH_SOURCE);
    const fallback = vi.fn(async () => ({ outcome: "completed" }) as const);
    const workerHub = await createWorkerHub(arcHost);
    workerHub.addBackend("default-agent", workerBackend(["default"], fallback));
    await workerHub.start({
      workers: { default: { backend: "default-agent" } },
    });

    await settleFirstRoutine(workerHub, executionControlFor(arcHost));

    expect(fallback).toHaveBeenCalledOnce();
  });

  it("persists a terminal failed routine when no worker slot resolves", async () => {
    const arcHost = await makeArcHostWithSource("watch", WATCH_SOURCE);
    const routineStore = executionControlFor(arcHost);
    const workerHub = await createWorkerHub(arcHost, routineStore);
    await workerHub.start();

    const { arcRunId } = await settleFirstRoutine(workerHub, routineStore);

    const routines = await collectAsync(routineStore.listRoutines(arcRunId));
    expect(routines).toEqual([
      expect.objectContaining({
        backend: "fail",
        status: "finished",
        error: expect.objectContaining({ code: "role-not-delegated" }),
      }),
    ]);
    expect(await workerHub.listWorkEvents(arcRunId)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "routine:failed",
          error: expect.objectContaining({ code: "role-not-delegated" }),
        }),
      ]),
    );
  });

  it("persists the selected registry backend on the routine", async () => {
    const arcHost = await makeArcHostWithSource("watch", WATCH_SOURCE);
    const routineStore = executionControlFor(arcHost);
    const workerHub = await createWorkerHub(arcHost, routineStore);
    workerHub.addBackend(
      "selected-agent",
      workerBackend(["role"], async () => ({ outcome: "completed" })),
    );
    await workerHub.start({
      workers: { roles: { researcher: { backend: "selected-agent" } } },
    });

    const { routine } = await settleFirstRoutine(workerHub, routineStore);

    expect(routine.backend).toBe("selected-agent");
  });

  it("routes trigger-stage semantic work through the configured fast-trigger worker slot", async () => {
    const arcHost = await makeArcHostWithSource(
      "judged",
      JUDGED_TRIGGER_SOURCE,
    );
    // A declined trigger activates nothing, so only trigger work runs.
    const fast = vi.fn(async (input: RoutineInput) =>
      semanticAnswer(input, false),
    );
    const ordinary = vi.fn(async () => ({ outcome: "completed" }) as const);
    const workerHub = await makeConfiguredRoutingHub(arcHost, fast, ordinary);
    await workerHub.start({
      workers: {
        default: { backend: "ordinary-agent" },
        fastTrigger: { backend: "fast-agent" },
      },
    });

    await collectAsync(
      workerHub.submitInbound({
        content: "start",
        metadata: { principal: ALICE_OWNER },
      }),
    );

    expect(fast).toHaveBeenCalledOnce();
    expect(ordinary).not.toHaveBeenCalled();
  });

  it("routes action-stage semantic work through the role or default worker slot", async () => {
    const arcHost = await makeArcHostWithSource(
      "observed",
      `"arc";
function Watch() {
  this.trigger = () => true;
  let ready = Bool({ observing: "ready?" });
  $observe(ready);
}`,
    );
    const fast = vi.fn(async () => ({ outcome: "completed" }) as const);
    const ordinary = vi.fn(async (input: RoutineInput) =>
      semanticAnswer(input, true),
    );
    const workerHub = await makeConfiguredRoutingHub(arcHost, fast, ordinary);
    await workerHub.start({
      workers: {
        default: { backend: "ordinary-agent" },
        fastTrigger: { backend: "fast-agent" },
      },
    });

    await settleFirstRoutine(workerHub, executionControlFor(arcHost));

    expect(ordinary).toHaveBeenCalledOnce();
    expect(fast).not.toHaveBeenCalled();
  });

  it("routes instruction work through the role or default worker slot", async () => {
    const arcHost = await makeArcHostWithSource("watch", WATCH_SOURCE);
    const fast = vi.fn(async () => ({ outcome: "completed" }) as const);
    const ordinary = vi.fn(async () => ({ outcome: "completed" }) as const);
    const workerHub = await makeConfiguredRoutingHub(arcHost, fast, ordinary);
    await workerHub.start({
      workers: {
        default: { backend: "ordinary-agent" },
        fastTrigger: { backend: "fast-agent" },
      },
    });

    await settleFirstRoutine(workerHub, executionControlFor(arcHost));

    expect(ordinary).toHaveBeenCalledOnce();
    expect(fast).not.toHaveBeenCalled();
  });

  it("overlaps different roles and trigger action contexts on one shared default worker", async () => {
    const arcHost = await makeArcHost();
    await arcHost.registerArc("researcher", parse(roleSource("researcher")));
    await arcHost.registerArc("reviewer", parse(roleSource("reviewer")));
    const inputs = new CallLog<RoutineInput>();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const workerHub = await createWorkerHub(arcHost);
    let created = 0;
    workerHub.addBackend("shared", {
      supportedSlotKinds: new Set(["default"]),
      createWorker: () => {
        created++;
        return {
          disposeRoutine: async () => {},
          run: async (input) => {
            inputs.push(input);
            await gate;
            return input.routine.task.kind === "semantic"
              ? semanticAnswer(input, false)
              : { outcome: "completed" };
          },
        };
      },
    });
    await workerHub.start({
      workers: { default: { backend: "shared" }, fastTrigger: null },
    });
    // Two action runs, then a trigger probe from a second submission.
    const actions = collectAsync(
      workerHub.submitInbound({
        content: "start",
        metadata: { principal: ALICE_OWNER, activationPolicy: "all" },
      }),
    );
    await inputs.reached(2);
    await arcHost.registerArc("judged", parse(JUDGED_TRIGGER_SOURCE));
    const trigger = collectAsync(
      workerHub.submitInbound(
        { content: "start", metadata: { principal: ALICE_OWNER } },
        { arcRefs: [toArcRef("judged", "Judged")] },
      ),
    );
    try {
      await inputs.reached(3);
      expect(created).toBe(1);
      expect(
        new Set(inputs.map((input) => input.routine.contextKey)).size,
      ).toBe(3);
      expect(
        inputs
          .map((input) => {
            const task = input.routine.task;
            return task.kind === "semantic"
              ? `${task.kind}:${task.stage}`
              : `${task.kind}:${task.role}`;
          })
          .sort(),
      ).toEqual([
        "instruction:researcher",
        "instruction:reviewer",
        "semantic:trigger",
      ]);
    } finally {
      release();
      await Promise.allSettled([actions, trigger]);
      await workerHub.stop();
    }
  });

  it("allows same-role trigger and action work to overlap across selected backends", async () => {
    const arcHost = await makeArcHostWithSource("watch", WATCH_SOURCE);
    const activity = new CallLog<number>();
    let active = 0;
    let maximum = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const run = async (input: RoutineInput) => {
      active += 1;
      activity.push(active);
      maximum = Math.max(maximum, active);
      await gate;
      active -= 1;
      return input.routine.task.kind === "semantic"
        ? semanticAnswer(input, false)
        : ({ outcome: "completed" } as const);
    };
    const workerHub = await createWorkerHub(arcHost);
    workerHub.addBackend("ordinary-agent", workerBackend(["default"], run));
    workerHub.addBackend("fast-agent", workerBackend(["fast-trigger"], run));
    await workerHub.start({
      workers: {
        default: { backend: "ordinary-agent" },
        fastTrigger: { backend: "fast-agent" },
      },
    });

    // The researcher instruction runs first, then a researcher trigger probe.
    const ordinary = submitActivation(workerHub, "start");
    await activity.reached(1);
    expect(active).toBe(1);
    await arcHost.registerArc(
      "judged",
      parse(`"arc";
function Judged() {
  this.trigger = () => judge("should this start?");
  this.hostParams = { workerRole: "researcher" };
}`),
    );
    const fast = collectAsync(
      workerHub.submitInbound(
        { content: "start", metadata: { principal: ALICE_OWNER } },
        { arcRefs: [toArcRef("judged", "Judged")] },
      ),
    );
    try {
      await activity.reached(2);
      expect(active).toBe(2);
      expect(maximum).toBe(2);
    } finally {
      release();
      await Promise.allSettled([fast, ordinary]);
      await workerHub.stop();
    }
  });
});

const JUDGED_TRIGGER_SOURCE = `"arc";
function Judged() {
  this.trigger = () => judge("should this start?");
}`;

function roleSource(role: string): string {
  return `"arc";
function Work() {
  this.trigger = () => true;
  this.hostParams = { workerRole: "${role}" };
  $instruct(\`Do the ${role} work.\`);
}`;
}

/** Answer every semantic request of the routine's task with one value. */
function semanticAnswer(input: RoutineInput, value: boolean): RoutineReport {
  const task = input.routine.task;
  const requests = task.kind === "semantic" ? task.requests : [];
  return {
    outcome: "completed",
    semantic: {
      judgments: Object.fromEntries(
        requests
          .filter((request) => request.kind === "judgment")
          .map((request) => [request.briefId, value]),
      ),
      observations: Object.fromEntries(
        requests
          .filter((request) => request.kind === "observation")
          .map((request) => [request.briefId, { status: "resolved", value }]),
      ),
    },
  };
}

async function createWorkerHub(
  arcHost?: ArcHostService,
  routineStore?: ReturnType<typeof executionControlFor>,
): Promise<WorkerHubService> {
  arcHost ??= await makeArcHost();
  return new WorkerHubService({
    arcHost,
    routineStore: routineStore ?? executionControlFor(arcHost),
    workEvents: workEventsFor(arcHost),
    routineDiagnosticsStore: new FileRoutineDiagnosticsStore(
      join(tmpdir(), "arcade-worker-hub-selection-tests"),
    ),
    capacityRetry: { enabled: false },
  });
}

function workerBackend(
  kinds: readonly ("default" | "role" | "fast-trigger")[],
  run: (input: RoutineInput) => Promise<unknown>,
): Backend {
  return {
    supportedSlotKinds: new Set(kinds),
    createWorker: () => ({
      disposeRoutine: async () => {},
      run: run as never,
    }),
  };
}

async function makeConfiguredRoutingHub(
  arcHost: ArcHostService,
  fast: (input: RoutineInput) => Promise<unknown>,
  ordinary: (input: RoutineInput) => Promise<unknown>,
): Promise<WorkerHubService> {
  const workerHub = await createWorkerHub(arcHost);
  workerHub.addBackend("fast-agent", workerBackend(["fast-trigger"], fast));
  workerHub.addBackend("ordinary-agent", workerBackend(["default"], ordinary));
  return workerHub;
}

const batchSource = `"arc";function Main(){
 this.trigger=()=>true;
 batch($instruct("Outline",{hostParams:{workerRole:"writer"}}),
 $instruct("Research",{hostParams:{workerRole:"researcher"}}),
 $instruct("Draft",{hostParams:{workerRole:"writer"}}),
 $instruct("Edit",{hostParams:{workerRole:"writer",tools:["edit"]}}));
 $instruct("Publish");
}`;

it("dispatches batch contexts together and serializes distinct tool grants before one report", async () => {
  const host = await makeArcHostWithSource("batch", batchSource);
  const starts = new CallLog<string>();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const hub = await makeConfiguredRoutingHub(
    host,
    async () => {},
    async ({ routine }) => {
      if (routine.task.kind !== "instruction") throw Error();
      starts.push(routine.task.texts.join("+"));
      if (routine.role === "writer") await gate;
      return { outcome: "completed" };
    },
  );
  await hub.start({
    workers: { default: { backend: "ordinary-agent" }, fastTrigger: null },
  });
  const advance = vi.spyOn(host, "advanceAction");
  const stream = collectAsync(
    hub.submitInbound({
      content: "start",
      metadata: { principal: ALICE_OWNER },
    }),
  );
  try {
    await starts.reached(2);
    expect([...starts].sort()).toEqual(["Outline+Draft", "Research"]);
    expect(advance).not.toHaveBeenCalled();
    release();
    await starts.reached(4);
    expect(starts.slice(2)).toEqual(["Edit", "Publish"]);
    expect(
      Object.keys(
        (advance.mock.calls[0]![2] as { instructionCoverage: object })
          .instructionCoverage,
      ),
    ).toHaveLength(4);
  } finally {
    release();
    await stream;
    await hub.stop();
  }
});

const twoRoles = `"arc"; function Main() {
  this.trigger = () => true;
  batch(
    $instruct("Outline", { hostParams: { workerRole: "writer" } }),
    $instruct("Research", { hostParams: { workerRole: "researcher" } }),
  );
}`;

it.each([
  ["rate limit then hard limit", 10, "hard", undefined],
  ["hard limit then rate limit", "hard", 10, undefined],
  ["two rate limits", 10, 80, 80],
  ["rate limit and longer transport backoff", 10, "transport", 50],
  ["transport and longer rate limit", "transport", 80, 80],
] as const)(
  "parks every batch worker and respects the strictest retry policy for %s",
  async (_case, first, second, delay) => {
    const arcHost = await makeArcHostWithSource("batch", twoRoles);
    const enteredAdvance = deferred();
    const originalAdvance = arcHost.advanceAction.bind(arcHost);
    const advance = vi
      .spyOn(arcHost, "advanceAction")
      .mockImplementation((...args) => {
        enteredAdvance.resolve();
        return originalAdvance(...args);
      });
    const bothStarted = deferred();
    const starts = new CallLog<string>();
    const scheduled: { callback: () => void; delayMs: number }[] = [];
    const backend = workerBackend(["default"], async ({ routine }) => {
      starts.push(routine.id);
      if (starts.length > 2) return { outcome: "completed" };
      if (starts.length === 2) bothStarted.resolve();
      await bothStarted.promise;
      const limit = routine.role === "writer" ? first : second;
      if (limit === "transport")
        return {
          suspension: "transport-lost",
          reason: { reason: "network timeout", message: "timeout" },
        };
      return {
        suspension: "capacity-limited",
        reason: {
          reason: limit === "hard" ? "token usage limit" : "api rate limit",
          provider: "test",
          message: "limited",
          ...(typeof limit === "number" ? { retryAfterMs: limit } : {}),
        },
      };
    });
    const { workerHub, routineStore } = makeWorkerHub({
      arcHost,
      backends: { test: backend },
      workerSlots: { default: "test" },
      capacityRetry: {
        baseDelayMs: 50,
        schedule(callback, delayMs) {
          scheduled.push({ callback, delayMs });
          return () => {};
        },
      },
    });
    try {
      const id = await submitActivation(workerHub, "start");
      await uponPublication(
        workerHub,
        async () =>
          (await workerHub.listWorkEvents(id)).filter(
            (event) => event.kind === "control:parked",
          ).length === 1,
      );
      expect(advance).not.toHaveBeenCalled();
      const control = await workerHub.getExecutionControlView(id);
      if (delay === undefined) {
        expect(scheduled).toEqual([]);
        expect(control).toMatchObject({
          status: "capacity-limited",
          capacityReason: { reason: "token usage limit" },
        });
        expect(control).not.toHaveProperty("autoRetry");
      } else {
        expect(scheduled.map((entry) => entry.delayMs)).toEqual([delay]);
        expect(control).toMatchObject({
          autoRetry: { pending: true, attempt: 1 },
        });
      }
      const events = (await workerHub.listWorkEvents(id)).filter(
        (event) =>
          event.kind === "routine:capacity-limited" ||
          event.kind === "routine:transport-lost",
      );
      expect(events).toHaveLength(2);
      for (const routineId of starts) {
        const routine = await routineStore.getRoutine(routineId);
        expect(events).toContainEqual(
          expect.objectContaining({
            routineId,
            kind: `routine:${routine!.status}`,
          }),
        );
      }
      if (delay === undefined)
        expect((await workerHub.resume(id)).outcome).toBe("resumed");
      else scheduled[0]!.callback();
      await enteredAdvance.promise;
      expect(advance).toHaveBeenCalledOnce();
      expect(starts.slice(2).sort()).toEqual(starts.slice(0, 2).sort());
    } finally {
      bothStarted.resolve();
      await workerHub.stop();
    }
  },
);

it.each(["paused", "transport-lost"] as const)(
  "exec.resume preserves %s delivery across a second pause before worker entry",
  async (suspension) => {
    const arcHost = await makeArcHostWithSource("watch", WATCH_SOURCE);
    const starts = new CallLog<RoutineInput>();
    const backend = workerBackend(["default"], async (input) => {
      starts.push(input);
      if (starts.length > 1) return { outcome: "completed" };
      return suspension === "paused"
        ? { suspension }
        : {
            suspension,
            reason: { reason: "network timeout", message: "timeout" },
          };
    });
    const progress = observeHubProgress();
    const { workerHub, routineStore } = makeWorkerHub({
      logger: progress.logger,
      arcHost,
      backends: { test: backend },
      workerSlots: { default: "test" },
    });
    const running = deferred();
    const release = deferred();
    try {
      const id = await submitActivation(workerHub, "start");
      await progress.records.until(
        async () =>
          (await workerHub.getExecutionControlView(id)).status === suspension,
        "execution control view",
      );
      await untilOwnership(
        () => probeRetention(workerHub).transient.continuations,
        1,
        "park continuation",
      );
      const put = routineStore.putRoutine.bind(routineStore);
      vi.spyOn(routineStore, "putRoutine").mockImplementationOnce(
        async (routine) => {
          await put(routine);
          running.resolve();
          await release.promise;
        },
      );
      const resume = workerHub.resume(id);
      await running.promise;
      expect((await workerHub.requestPause(id)).outcome).toBe("requested");
      release.resolve();
      expect((await resume).outcome).toBe("resumed");
      await progress.records.until(
        async () =>
          (await workerHub.getExecutionControlView(id)).status === "paused",
        "execution control view",
      );
      expect(starts).toHaveLength(1);
      expect((await workerHub.resume(id)).outcome).toBe("resumed");
      await starts.reached(2);
      expect(starts[1]!.routine.id).toBe(starts[0]!.routine.id);
      expect(starts[1]!.context.routineResume?.delivery).toBe(
        suspension === "paused" ? "continue" : undefined,
      );
    } finally {
      release.resolve();
      await workerHub.stop();
    }
  },
);

it("continues a paused batch peer after a second transport loss during automatic retry", async () => {
  const arcHost = await makeArcHostWithSource("batch", twoRoles);
  const bothStarted = deferred();
  const releasePeer = deferred();
  const retries = new CallLog<() => void>();
  const peers: RoutineInput[] = [];
  let writerCalls = 0;
  const backend = workerBackend(["default"], async (input) => {
    const writer = input.routine.role === "writer";
    if (writer) writerCalls++;
    else peers.push(input);
    if (writerCalls && peers.length) bothStarted.resolve();
    await bothStarted.promise;
    if (!writer)
      return peers.length === 1
        ? { suspension: "paused" }
        : { outcome: "completed" };
    if (writerCalls > 2) return { outcome: "completed" };
    return {
      suspension: "transport-lost",
      reason: { reason: "network timeout", message: "timeout" },
    };
  });
  const progress = observeHubProgress();
  const { workerHub, routineStore } = makeWorkerHub({
    logger: progress.logger,
    arcHost,
    backends: { test: backend },
    workerSlots: { default: "test" },
    capacityRetry: {
      schedule(callback) {
        retries.push(callback);
        return () => {};
      },
    },
  });
  try {
    const id = await submitActivation(workerHub, "start");
    await retries.reached(1);
    const put = routineStore.putRoutine.bind(routineStore);
    vi.spyOn(routineStore, "putRoutine").mockImplementation(async (routine) => {
      if (routine.role === "researcher" && routine.status === "running")
        await releasePeer.promise;
      await put(routine);
      if (routine.role === "writer" && routine.status === "transport-lost")
        releasePeer.resolve();
    });
    retries[0]!();
    await retries.reached(2);
    expect(peers).toHaveLength(1);
    retries[1]!();
    await progress.records.until(
      async () =>
        (await workerHub.getExecutionControlView(id)).status === "inactive",
      "execution control view",
    );
    expect(writerCalls).toBe(3);
    expect(peers).toHaveLength(2);
    expect(peers[1]!.routine.id).toBe(peers[0]!.routine.id);
    expect(peers[1]!.context.routineResume).toEqual({ delivery: "continue" });
  } finally {
    bothStarted.resolve();
    releasePeer.resolve();
    await workerHub.stop();
  }
});

it.each(["pause first", "completion first", "provider park"] as const)(
  "resumes a batch immediately from its control event with %s",
  async (order) => {
    const arcHost = await makeArcHostWithSource("batch", twoRoles);
    const finish = deferred();
    const suspend = deferred();
    const starts = new CallLog<RoutineInput>();
    const backend = workerBackend(["default"], async (input) => {
      starts.push(input);
      if (input.routine.role === "writer") {
        await finish.promise;
        return { outcome: "completed" };
      }
      if (starts.length > 2) return { outcome: "completed" };
      await suspend.promise;
      return order === "provider park"
        ? {
            suspension: "transport-lost",
            reason: { reason: "network timeout", message: "timeout" },
          }
        : { suspension: "paused" };
    });
    const progress = observeHubProgress();
    const { workerHub, routineStore } = makeWorkerHub({
      logger: progress.logger,
      arcHost,
      backends: { test: backend },
      workerSlots: { default: "test" },
    });
    const commits = observeCommits(routineStore);
    const eventKind =
      order === "provider park" ? "control:parked" : "control:paused";
    const resumes = new CallLog<ReturnType<typeof workerHub.resume>>();
    workerHub.registerWorkEventHandler((event) => {
      if (event.kind === eventKind)
        resumes.push(workerHub.resume(event.arcRunId));
    });
    try {
      const id = await submitActivation(workerHub, "start");
      await starts.reached(2);
      const writer = starts.find((s) => s.routine.role === "writer")!;
      const researcher = starts.find((s) => s.routine.role === "researcher")!;
      if (order !== "provider park")
        expect((await workerHub.requestPause(id)).outcome).toBe("requested");
      if (order === "pause first") {
        suspend.resolve();
        await commits.until(
          async () =>
            (await routineStore.getRoutine(researcher.routine.id))?.status ===
            "paused",
          "routine write",
        );
        finish.resolve();
      } else {
        finish.resolve();
        await commits.until(
          async () =>
            (await routineStore.getRoutine(writer.routine.id))?.status ===
            "finished",
          "routine write",
        );
        suspend.resolve();
      }
      await resumes.reached(1);
      await expect(resumes[0]).resolves.toMatchObject({ outcome: "resumed" });
      await progress.records.until(
        async () =>
          (await workerHub.getExecutionControlView(id)).status === "inactive",
        "execution control view",
      );
      expect(resumes).toHaveLength(1);
      expect(starts).toHaveLength(3);
      expect(starts[2]!.routine.id).toBe(researcher.routine.id);
      expect(starts[2]!.context.routineResume?.delivery).toBe(
        order === "provider park" ? undefined : "continue",
      );
    } finally {
      finish.resolve();
      suspend.resolve();
      await workerHub.stop();
    }
  },
);

it.each(["paused", "capacity-limited"] as const)(
  "retires a %s batch peer when another worker interrupts",
  async (suspension) => {
    const arcHost = await makeArcHostWithSource("batch", twoRoles);
    const bothStarted = deferred();
    const interrupt = deferred();
    const releaseDisposal = deferred();
    const starts: RoutineInput[] = [];
    const disposeRoutine = vi.fn(async () => releaseDisposal.promise);
    const backend: Backend = {
      supportedSlotKinds: new Set(["default"]),
      createWorker: () => ({
        disposeRoutine,
        async run(input) {
          starts.push(input);
          if (starts.length === 2) bothStarted.resolve();
          await bothStarted.promise;
          if (input.routine.role === "writer") {
            await interrupt.promise;
            return { outcome: "disposition", interrupt: { id: "stop" } };
          }
          return suspension === "paused"
            ? { suspension }
            : {
                suspension,
                reason: {
                  reason: "api rate limit",
                  provider: "test",
                  message: "limited",
                },
              };
        },
      }),
    };
    const progress = observeHubProgress();
    const { workerHub, routineStore } = makeWorkerHub({
      logger: progress.logger,
      arcHost,
      backends: { test: backend },
      workerSlots: { default: "test" },
    });
    const commits = observeCommits(routineStore);
    try {
      const id = await submitActivation(workerHub, "start");
      await bothStarted.promise;
      const peer = starts.find((s) => s.routine.role === "researcher")!.routine;
      await commits.until(
        async () =>
          (await routineStore.getRoutine(peer.id))?.status === suspension,
        "routine write",
      );
      interrupt.resolve();
      await progress.records.until(
        async () =>
          (await workerHub.getExecutionControlView(id)).status ===
          "uncaught-interruption",
        "execution control view",
      );
      expect((await routineStore.getRoutine(peer.id))?.status).toBe("skipped");
      expect(disposeRoutine).toHaveBeenCalledWith({
        arcRunId: id,
        routineId: peer.id,
      });
      expect(disposeRoutine).toHaveBeenCalledTimes(2);
      await uponPublication(
        workerHub,
        async () =>
          (await workerHub.listWorkEvents(id)).filter(
            (e) => e.kind === "routine:skipped" && e.routineId === peer.id,
          ).length === 1,
      );
    } finally {
      bothStarted.resolve();
      interrupt.resolve();
      releaseDisposal.resolve();
      await workerHub.stop();
    }
  },
);

it("resumes parked batch slots without repeating a completed peer", async () => {
  const host = await makeArcHostWithSource("batch", batchSource);
  const starts = new CallLog<string>();
  let runId = "";
  const hub = await makeConfiguredRoutingHub(
    host,
    async () => {},
    async ({ routine }) => {
      if (routine.task.kind !== "instruction") throw Error();
      starts.push(routine.task.texts.join("+"));
      runId = routine.arcRunId;
      if (
        routine.role === "researcher" &&
        starts.filter((s) => s === "Research").length === 1
      ) {
        await starts.until(() => starts.includes("Edit"), "Edit");
        return { suspension: "paused" };
      }
      return { outcome: "completed" };
    },
  );
  await hub.start({
    workers: { default: { backend: "ordinary-agent" }, fastTrigger: null },
  });
  const stream = collectAsync(
    hub.submitInbound({
      content: "start",
      metadata: { principal: ALICE_OWNER },
    }),
  );
  try {
    await untilOwnership(
      () => probeRetention(hub).transient.continuations,
      1,
      "batch continuation",
    );
    expect(runId).toBeTruthy();
    expect((await hub.resume(runId)).outcome).toBe("resumed");
    await starts.until(() => starts.at(-1) === "Publish", "Publish");
    expect(starts.filter((s) => s === "Outline+Draft")).toHaveLength(1);
    expect(starts.filter((s) => s === "Research")).toHaveLength(2);
  } finally {
    await stream;
    await hub.stop();
  }
});

it("accepts one batch interruption while a peer still owns its assignment", async () => {
  const host = await makeArcHostWithSource("batch", batchSource);
  let started!: () => void, release!: () => void;
  const peerStarted = new Promise<void>((resolve) => {
    started = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let peer: RoutineInput | undefined;
  const hub = await makeConfiguredRoutingHub(
    host,
    async () => {},
    async (input) => {
      if (input.routine.role === "writer") {
        peer = input;
        started();
        await gate;
        return { outcome: "disposition", interrupt: { id: "late" } };
      }
      await peerStarted;
      return { outcome: "disposition", interrupt: { id: "first" } };
    },
  );
  await hub.start({
    workers: { default: { backend: "ordinary-agent" }, fastTrigger: null },
  });
  const enteredAdvance = deferred();
  const originalAdvance = host.advanceAction.bind(host);
  const advance = vi
    .spyOn(host, "advanceAction")
    .mockImplementation((...args) => {
      enteredAdvance.resolve();
      return originalAdvance(...args);
    });
  const stream = collectAsync(
    hub.submitInbound({ content: "go", metadata: { principal: ALICE_OWNER } }),
  );
  try {
    await enteredAdvance.promise;
    expect(advance).toHaveBeenCalledOnce();
    expect(await peer?.effects.checkSignal()).toEqual({ kind: "cancel" });
    expect(advance.mock.calls[0]![2]).toMatchObject({
      reports: [{ interrupt: { id: "first" } }],
    });
  } finally {
    release();
    await stream;
    await hub.stop();
  }
  expect(advance).toHaveBeenCalledOnce();
});

it.each(["interrupt", "deflect"] as const)(
  "cancels sibling work while a batch %s is awaiting Arc advancement",
  async (move) => {
    const host = await makeArcHostWithSource(
      "batch",
      `"arc";
      function Main() {
        this.trigger = () => true;
        let price = Num();
        let quantity = Num();
        batch(
          $observeOrAsk(price, "Price?", {hostParams:{workerRole:"seller"}}),
          $observeOrAsk(quantity, "Quantity?", {hostParams:{workerRole:"buyer"}}),
        );
      }`,
    );
    // Hold the current frontier open after selection, before Arc processes the move.
    const release = deferred();
    const advance = host.advanceAction.bind(host);
    const enteredAdvance = deferred();
    const writes = observeCommits(executionControlFor(host));
    const advancing = vi
      .spyOn(host, "advanceAction")
      .mockImplementation(async (...args) => {
        enteredAdvance.resolve();
        await release.promise;
        return advance(...args);
      });
    const waiting = deferred();
    const finish = deferred();
    let peer: RoutineInput | undefined;
    const disposition =
      move === "interrupt"
        ? { outcome: "disposition", interrupt: { id: "stop" } }
        : { outcome: "disposition", deflect: {} };
    const hub = await makeConfiguredRoutingHub(
      host,
      async () => {},
      async (input) => {
        if (input.routine.role === "seller") {
          await waiting.promise;
          return disposition;
        }
        peer = input;
        const question = input.effects
          .emit({ situation: { cause: "question" }, content: "Quantity?" })
          .catch(() => {});
        await finish.promise;
        await question;
        return { cancellation: "superseded" };
      },
    );
    await hub.start({
      workers: { default: { backend: "ordinary-agent" }, fastTrigger: null },
    });
    const messages: unknown[] = [];
    const filter = { role: "*", audience: "*", cause: "*" };
    hub.registerOutboundHandler(filter, (message) => {
      messages.push(message.content);
      waiting.resolve();
    });
    const stream = collectAsync(
      hub.submitInbound({
        content: "go",
        metadata: { principal: ALICE_OWNER },
      }),
    );
    try {
      await enteredAdvance.promise;
      expect(advancing).toHaveBeenCalledOnce();
      expect(advancing.mock.calls[0]![2]).toMatchObject({
        reports: [disposition],
      });
      const { effects, routine } = peer!;
      expect(routine.task.allowedDispositions).toContain(move);
      expect(await effects.checkSignal()).toEqual({ kind: "cancel" });
      expect(hub.listAsks(routine.arcRunId, filter)).toEqual([]);
      await expect(
        effects.emit({ situation: { cause: "reply" }, content: "Late" }),
      ).rejects.toThrow();
      await expect(
        effects.emit({ situation: { cause: "question" }, content: "More?" }),
      ).rejects.toThrow();
      await expect(
        effects.requestPermission({
          toolCallId: "late",
          toolName: "Write",
          input: {},
        }),
      ).rejects.toThrow();
      expect(messages).toEqual(["Quantity?"]);
      finish.resolve();
      await writes.after(
        0,
        (e) =>
          e.kind === "routine" && e.id === routine.id && e.status === "skipped",
        "skipped peer",
      );
      expect(
        (await executionControlFor(host).getRoutine(routine.id))?.status,
      ).toBe("skipped");
      await uponPublication(hub, async () =>
        (await hub.listWorkEvents(routine.arcRunId)).some(
          (e) => e.kind === "asks:invalidated",
        ),
      );
      const events = await hub.listWorkEvents(routine.arcRunId);
      expect(events.filter((e) => e.kind === "routine:failed")).toHaveLength(0);
      expect(events.filter((e) => e.kind === "asks:invalidated")).toHaveLength(
        1,
      );
    } finally {
      finish.resolve();
      waiting.resolve();
      release.resolve();
      await stream;
      await hub.stop();
    }
    expect(advancing).toHaveBeenCalledOnce();
  },
);
