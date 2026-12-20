import { parse } from "@elem-app/arc/parser";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import {
  ArcHostService,
  arcRunKey,
  DEFAULT_WORKER_ROLE,
  handoffCheckpoint,
  InMemoryArcHostStore,
  InMemoryHistoryStore,
  InMemoryReplayStore,
  JsonFileArcHostStore,
  JsonFileHistoryStore,
  JsonFileReplayStore,
  probeRetention,
  type ArcRef,
  type ArcRunId,
  type ReplayStep,
  type RoleWorker,
} from "../src/testing.js";
import type { RoutineDescriptor } from "../src/types/routine.js";
import {
  firstActivation,
  HOST_MODULE_DECLARATIONS,
  hostModule,
  makeWorkerHub,
} from "./helpers.js";
import {
  answeringWorker,
  makeReplayHost,
  REPLAY_OWNER,
  replayStores,
  TestingOperatorConnector,
} from "./replay-helpers.js";
import { untilOwnership } from "./signals.js";
import {
  createTestArcHost,
  moduleHubFor,
  observeRuns,
  userMessage,
  workEventsFor,
} from "./work-event-fixtures.js";

// v1: a judging arc that instructs once the user opts into onboarding.
const ONBOARD_V1 = `"arc";
function Onboard() {
  this.trigger = () => { return true; };
  this.hostParams = { workerRole: "concierge" };
  if (judge(\`does the user want onboarding\`)) {
    $instruct(\`Walk the user through setup.\`);
  }
}`;

// v2 (distinct source): the same prefix, with a step appended to the tail.
const ONBOARD_V2 = `"arc";
function Onboard() {
  this.trigger = () => { return true; };
  this.hostParams = { workerRole: "concierge" };
  if (judge(\`does the user want onboarding\`)) {
    $instruct(\`Walk the user through setup.\`);
    $instruct(\`Then confirm their goals.\`);
  }
}`;

// A candidate that changes the recorded judgment's question — the recorded
// item can no longer pair (a changed item, not an insertion), so replay is
// incompatible at that action brief.
const ONBOARD_CHANGED = `"arc";
function Onboard() {
  this.trigger = () => { return true; };
  this.hostParams = { workerRole: "concierge" };
  if (judge(\`is the user a returning customer\`)) {
    $instruct(\`Walk the user through setup.\`);
  }
}`;

const V1_ARC = "arc:onboard:Onboard" as ArcRef;
const V2_ARC = "arc:onboard2:Onboard" as ArcRef;

type RecordedRun = {
  host: ArcHostService;
  replay: InMemoryReplayStore;
  operator: TestingOperatorConnector;
  runId: ArcRunId;
};

/**
 * Drive a real activation through the worker hub with in-process workers,
 * recording a v1 run to completion, then run `body` against it. The hub and
 * operator connector lifecycles are started and stopped consistently, and
 * cleanup runs even when an assertion throws.
 */
async function withRecordedRun(
  body: (ctx: RecordedRun) => Promise<void>,
): Promise<void> {
  const { host, replay } = await makeReplayHost();
  const runWrites = observeRuns(host);
  await host.registerArc("onboard", parse(ONBOARD_V1));
  const { workerHub } = makeWorkerHub({
    arcHost: host,
    workers: {
      concierge: answeringWorker,
      [DEFAULT_WORKER_ROLE]: answeringWorker,
    },
  });
  const operator = new TestingOperatorConnector(host);
  await operator.start();
  try {
    const runId = await firstActivation(
      workerHub.submitInbound({
        content: "I'd like to get started.",
        metadata: { principal: REPLAY_OWNER },
      }),
    );
    await runWrites.until(
      async () =>
        (await host.listRunViews())
          .filter((view) => view.stage === "actioning")
          .find((view) => view.arcRunId === runId)?.lifecycle === "completed",
      "run state",
    );
    await untilOwnership(
      () => probeRetention(host).transient.actioning,
      0,
      "completed source released",
    );
    await body({ host, replay, operator, runId });
  } finally {
    await operator.stop();
    await workerHub.stop();
  }
}

function workerActionReports(
  steps: readonly ReplayStep[],
): Extract<ReplayStep, { kind: "action-report" }>[] {
  return steps.filter(
    (step): step is Extract<ReplayStep, { kind: "action-report" }> =>
      step.kind === "action-report" && step.origin === "worker",
  );
}

describe("replay end-to-end via the hub + a testing operator connector", () => {
  it("returns successor checkpoint identity at nonzero counts without WorkEvents", async () => {
    const { host, replay, store } = await makeReplayHost();
    workEventsFor(host).close();
    await host.registerArc(
      "successor-count",
      parse(
        '"arc"; function Main() { this.trigger = () => true; this.forgetfulEntry = true; $enter(Wait); function Wait() { this.guard = () => State.DEFLECTED; } }',
      ),
    );
    const dialog = { cursor: { user: 0, self: 0 }, lastTurns: [] };
    const input = {
      principal: REPLAY_OWNER,
      message: userMessage(dialog),
    };
    try {
      const first = (await host.begin(input))[0];
      if (first?.kind !== "action") throw new Error("Expected activation");
      const gate = (await host.begin(input))[0];
      if (gate?.kind !== "handshake")
        throw new Error("Expected reentry choice");
      const second = await host.resolveHandshake(gate.handshakeId, {
        runChoice: { action: "join", arcRunId: first.arcRunId },
      });
      expect(second).toMatchObject({
        status: "ok",
        step: { kind: "action", reactivationCount: 1 },
      });
      const original = await store.getState(arcRunKey(first.arcRunId));
      const checkpoints = (await replay.listCheckpoints(first.arcRunId)).filter(
        (checkpoint) => checkpoint.position.reactivationCount === 1,
      );
      expect(checkpoints.length).toBeGreaterThan(1);
      for (const checkpoint of [checkpoints[0]!, checkpoints.at(-1)!]) {
        const fork = await host.rewind(first.arcRunId, checkpoint.position);
        expect(fork.arcRunId).not.toBe(first.arcRunId);
        expect(await host.getRunView(fork.arcRunId)).toMatchObject({
          reactivationCount: checkpoint.position.reactivationCount,
        });
      }
      const jumped = await host.jump(
        first.arcRunId,
        "arc:successor-count:Main",
      );
      if (jumped.status !== "compatible")
        throw new Error("Expected compatible jump");
      expect(jumped.arcRunId).not.toBe(first.arcRunId);
      const installed = jumped.regenerated.checkpoints.at(-1)!;
      expect(installed.position.reactivationCount).toBe(1);
      expect(await host.getRunView(jumped.arcRunId)).toMatchObject({
        reactivationCount: installed.position.reactivationCount,
        lifecycle: "deflected",
      });
      expect(await store.getState(arcRunKey(first.arcRunId))).toEqual(original);
    } finally {
      await host.stop();
    }
  });

  it("records a trigger stream before the action stream, with a seed checkpoint", () =>
    withRecordedRun(async ({ replay, runId }) => {
      const steps = await replay.listSteps(runId);
      const triggerIdx = steps.flatMap((step, i) =>
        step.kind.startsWith("trigger") ? [i] : [],
      );
      const actionIdx = steps.flatMap((step, i) =>
        step.position.stage === "action" ? [i] : [],
      );
      expect(triggerIdx.length).toBeGreaterThan(0);
      expect(actionIdx.length).toBeGreaterThan(0);
      // Every trigger step precedes every action step.
      expect(Math.max(...triggerIdx)).toBeLessThan(Math.min(...actionIdx));

      // The action stream is seeded at checkpoint 0 (the activation seed).
      const checkpoints = await replay.listCheckpoints(runId);
      expect(checkpoints[0]?.position).toEqual({
        stage: "action",
        index: 0,
        reactivationCount: 0,
      });

      // The first worker-answered action report is the judgment at position 1.
      const reports = workerActionReports(steps);
      expect(reports.length).toBeGreaterThan(0);
      expect(reports[0]!.position).toEqual({
        stage: "action",
        index: 1,
        reactivationCount: 0,
      });
    }));

  it("jumps an in-flight run onto an appended candidate, leaving a replayable fork", () =>
    withRecordedRun(async ({ host, replay, operator, runId }) => {
      const candidate = await operator.registerCandidate(
        "onboard2",
        parse(ONBOARD_V2),
      );
      expect(candidate).toBe(V2_ARC);

      const before = await host.getRunView(runId);
      const jumped = await operator.jump(runId, candidate);
      if (jumped.status === "incompatible") {
        throw new Error("expected a fork from jump");
      }
      // The appended tail parts from the recorded run, so the fork diverges.
      expect(jumped.handoff).toBe("diverged");
      const forkPoint = handoffCheckpoint(jumped.regenerated).position;

      const fork = await host.getRunView(jumped.arcRunId);
      expect(fork?.arcRef).toBe(candidate);
      expect(jumped.arcRunId).not.toBe(runId);
      // The source run is untouched by the fork.
      expect(await host.getRunView(runId)).toEqual(before);

      // The fork is itself replayable: a full trigger stream, an action seed
      // checkpoint, and the pre-report boundary at the fork point (no report).
      const forkSteps = await replay.listSteps(jumped.arcRunId);
      expect(forkSteps.some((step) => step.kind === "trigger-brief")).toBe(
        true,
      );
      expect(
        await replay.getCheckpoint(jumped.arcRunId, {
          stage: "action",
          index: 0,
          reactivationCount: 0,
        }),
      ).toBeDefined();
      expect(
        forkSteps.some(
          (step) =>
            step.kind === "action-report" &&
            step.position.index === forkPoint.index,
        ),
      ).toBe(false);
    }));

  it("rewinds the original run to an earlier checkpoint as a new run", () =>
    withRecordedRun(async ({ host, replay, operator, runId }) => {
      const rewound = await operator.rewind(runId, {
        stage: "action",
        index: 1,
        reactivationCount: 0,
      });
      expect(rewound.arcRunId).not.toBe(runId);
      expect((await host.getRunView(rewound.arcRunId))?.arcRef).toBe(V1_ARC);

      const sourceCheckpoint = await replay.getCheckpoint(runId, {
        stage: "action",
        index: 1,
        reactivationCount: 0,
      });
      const rewoundCheckpoint = await replay.getCheckpoint(rewound.arcRunId, {
        stage: "action",
        index: 1,
        reactivationCount: 0,
      });
      expect(rewoundCheckpoint).toEqual(sourceCheckpoint);

      // The rewound run copies the source prefix with the pre-report boundary.
      const steps = await replay.listSteps(rewound.arcRunId);
      expect(
        steps.some(
          (step) => step.kind === "action-brief" && step.position.index === 1,
        ),
      ).toBe(true);
      expect(
        steps.some(
          (step) => step.kind === "action-report" && step.position.index === 1,
        ),
      ).toBe(false);
    }));

  it("hands off a changed-judgment candidate at the action position, forking a new run", () =>
    withRecordedRun(async ({ host, operator, runId }) => {
      const candidate = await operator.registerCandidate(
        "onboard2",
        parse(ONBOARD_CHANGED),
      );
      const sourceBefore = await host.getRunView(runId);

      // The changed judgment makes action brief 1 differ. Activation still
      // reproduces, so the candidate is committed to: the jump hands off
      // (diverged) and forks a new run at the activation handoff.
      const jumped = await operator.jump(runId, candidate);
      expect(jumped.status).toBe("compatible");
      if (jumped.status === "incompatible") return;
      expect(jumped.handoff).toBe("diverged");

      const fork = await host.getRunView(jumped.arcRunId);
      expect(fork?.arcRef).toBe(candidate);
      // The source run is untouched.
      expect(jumped.arcRunId).not.toBe(runId);
      expect(await host.getRunView(runId)).toEqual(sourceBefore);
    }));
});

describe("replay lifecycle publication", () => {
  it("publishes terminal successor starts before outcomes for rewind and jump without changing source history", async () => {
    await withRecordedRun(async ({ host, replay, runId }) => {
      const history = await workEventsFor(host).list(runId);
      const steps = await replay.listSteps(runId);
      const terminal = steps.find((step) => step.kind === "terminal-brief");
      if (!terminal) throw new Error("Expected terminal replay output");
      const observed: string[] = [];
      workEventsFor(host).registerWorkEventHandler(async (event) => {
        if (event.kind === "run:started") {
          expect(await host.getRunView(event.arcRunId)).toMatchObject({
            stage: "actioning",
          });
          observed.push(event.arcRunId);
        }
      });
      const rewind = await host.rewind(runId, terminal.position);
      expect(
        (await workEventsFor(host).list(rewind.arcRunId)).map(
          (event) => event.kind,
        ),
      ).toEqual(["run:started", "run:completed"]);
      const jump = await host.jump(runId, V1_ARC);
      if (jump.status === "incompatible")
        throw new Error("Expected compatible jump");
      expect((await workEventsFor(host).list(jump.arcRunId))[0]).toMatchObject({
        kind: "run:started",
        route: "jump",
      });
      expect(observed).toEqual([rewind.arcRunId, jump.arcRunId]);
      expect(await workEventsFor(host).list(runId)).toEqual(history);
    });
  });
});

it("replay.jump dispatches only changed work after a replayed instruction completion", async () => {
  const { host, replay } = await makeReplayHost();
  const runWrites = observeRuns(host);
  const source = (next: string) =>
    parse(`"arc";
    function Main() {
      this.trigger = () => true;
      $instruct("A");
      $instruct("${next}");
    }`);
  await host.registerArc("source", source("B"));
  const dispatched: { run: string; texts: unknown[] }[] = [];
  const { workerHub } = makeWorkerHub({
    arcHost: host,
    workers: {
      [DEFAULT_WORKER_ROLE]: async (task, ...rest) => {
        if (task.kind === "instruction")
          dispatched.push({ run: task.arcRunId, texts: [...task.texts] });
        return answeringWorker(task, ...rest);
      },
    },
  });
  try {
    const sourceRun = await firstActivation(
      workerHub.submitInbound({
        content: "start",
        metadata: { principal: REPLAY_OWNER },
      }),
    );
    await runWrites.until(async () => {
      const view = await host.getRunView(sourceRun);
      return view?.stage === "actioning" && view.lifecycle === "completed";
    }, "run state");
    await untilOwnership(
      () => probeRetention(host).transient.actioning,
      0,
      "completed source released",
    );
    const before = await host.getRunView(sourceRun);
    await host.registerArc("candidate", source("C"));
    const jumped = await host.jump(sourceRun, "arc:candidate:Main");
    if (jumped.status !== "compatible") throw new Error(jumped.reason);
    expect(jumped.handoff).toBe("diverged");
    const saved = await replay.listSteps(jumped.arcRunId);
    expect(saved.filter((step) => step.kind === "action-report")).toHaveLength(
      1,
    );
    await workerHub.requestPause(jumped.arcRunId);
    expect(await workerHub.resume(jumped.arcRunId)).toMatchObject({
      outcome: "resumed",
    });
    await runWrites.until(async () => {
      const view = await host.getRunView(jumped.arcRunId);
      return view?.stage === "actioning" && view.lifecycle === "completed";
    }, "run state");
    expect(
      dispatched
        .filter((item) => item.run === jumped.arcRunId)
        .flatMap((item) => item.texts),
    ).toEqual(["C"]);
    expect(
      dispatched
        .filter((item) => item.run === sourceRun)
        .flatMap((item) => item.texts),
    ).toEqual(["A", "B"]);
    expect(await host.getRunView(sourceRun)).toEqual(before);
  } finally {
    await workerHub.stop();
    await host.stop();
  }
});

it.each(["memory", "json"] as const)(
  "replay.jump dispatches private history across candidate role changes in %s storage",
  async (kind) => {
    const dir = await mkdtemp(join(tmpdir(), "jump-roles-"));
    const stores = replayStores(kind, dir);
    const runWrites = observeRuns(stores.store);
    const host = await createTestArcHost(stores);
    const worker = vi.fn<RoleWorker>(async (task) => {
      if (task.kind !== "instruction") throw new Error("Expected instruction");
      if (task.texts[0] === "Collect") {
        for (const role of ["search", "review"])
          await host.recordMessage(task.arcRunId, {
            from: { kind: "role", role },
            to: { kind: "audience", name: "originator" },
            content: role + " notes",
          });
      } else if (task.texts[0] === "Original") {
        await host.recordMessage(task.arcRunId, userMessage("source only"));
      }
      return { outcome: "completed" };
    });
    const { workerHub, historyStore } = makeWorkerHub({
      arcHost: host,
      workers: { search: worker, review: worker },
    });
    const script = (body: string) =>
      parse(`"arc";
      function Main() {
        this.trigger = () => true;
        this.hostParams = {workerRole:"search"};
        $instruct("Collect");
        ${body}
      }`);
    const completed = (id: ArcRunId) =>
      runWrites.until(
        async () =>
          (await stores.store.getState(arcRunKey(id)))?.lifecycle ===
          "completed",
        "run state",
      );
    try {
      await host.registerArc("source", script('$instruct("Original");'));
      const id = await firstActivation(
        workerHub.submitInbound({
          content: "shared",
          metadata: { principal: REPLAY_OWNER },
        }),
      );
      await completed(id);
      const original = await historyStore.listEntries(id);
      expect(original.map((entry) => entry.content)).toEqual([
        "shared",
        "search notes",
        "review notes",
        "source only",
      ]);
      await host.registerArc(
        "candidate",
        script(`
        $instruct("Revise");
        $enter(Review);
        $instruct("Finish");
        function Review() {
          this.hostParams = {workerRole:"review"};
          $instruct("Check");
        }
      `),
      );
      const jump = await host.jump(id, "arc:candidate:Main");
      if (jump.status !== "compatible") throw new Error(jump.reason);
      expect(jump.handoff).toBe("diverged");
      expect(await historyStore.listEntries(jump.arcRunId)).toEqual(
        original.slice(0, 3),
      );
      await workerHub.resume(jump.arcRunId);
      await completed(jump.arcRunId);
      const tasks = worker.mock.calls
        .map(([task]) => task)
        .filter((task) => task.arcRunId === jump.arcRunId);
      const expected = (role: string, text: string) => ({
        role,
        texts: [text],
        dialog: {
          view: role,
          cursor: { user: 1, self: 1 },
          lastTurns: [
            { role: "user", message: "shared" },
            { role: "self", message: role + " notes" },
          ],
        },
      });
      expect(tasks).toMatchObject([
        expected("search", "Revise"),
        expected("review", "Check"),
        expected("search", "Finish"),
      ]);
      expect(await historyStore.listEntries(id)).toEqual(original);
    } finally {
      await workerHub.stop();
      await host.stop();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

it("replay.jump never repeats a completed host operation when the following instruction changes", async () => {
  const { host } = await makeReplayHost();
  const runWrites = observeRuns(host);
  let executions = 0;
  const opaqueData = {
    ref: "node:source:Main",
    nested: ["arc:source:Main"],
  };
  const audit = hostModule(
    moduleHubFor(host),
    HOST_MODULE_DECLARATIONS.stringAppendEffect,
    () => {
      executions += 1;
    },
  );
  await host.registerHostModule("audit", {
    ...audit,
    submit: async (...args) =>
      (await audit.submit!(...args)).map((ack) => ({
        ...ack,
        moduleData: opaqueData,
      })),
  });
  const arc = (next: string) =>
    parse(
      `"arc"; import Audit from "host:audit"; function Main() { this.trigger = () => true; Audit.records.$append("A"); $instruct("${next}"); }`,
    );
  await host.registerArc("source", arc("B"));
  const dispatched: { run: string; texts: unknown[] }[] = [];
  const { workerHub } = makeWorkerHub({
    arcHost: host,
    workers: {
      [DEFAULT_WORKER_ROLE]: async (task, ...rest) => {
        if (task.kind === "instruction")
          dispatched.push({ run: task.arcRunId, texts: [...task.texts] });
        return answeringWorker(task, ...rest);
      },
    },
  });
  try {
    const run = await firstActivation(
      workerHub.submitInbound({
        content: "start",
        metadata: { principal: REPLAY_OWNER },
      }),
    );
    await runWrites.until(async () => {
      const view = await host.getRunView(run);
      return view?.stage === "actioning" && view.lifecycle === "completed";
    }, "run state");
    expect(executions).toBe(1);
    await host.registerArc("candidate", arc("C"));
    await host.verifyReplay(run, "arc:candidate:Main");
    const jumped = await host.jump(run, "arc:candidate:Main");
    if (jumped.status !== "compatible") throw new Error(jumped.reason);
    expect(
      handoffCheckpoint(jumped.regenerated).hostModules.calls,
    ).toHaveLength(1);
    expect(
      handoffCheckpoint(jumped.regenerated).hostModules.calls[0]!.effects,
    ).toHaveLength(1);
    expect(
      handoffCheckpoint(jumped.regenerated).hostModules.calls[0]!.call,
    ).toMatchObject({
      sourceRef: "node:candidate:Main",
      moduleData: opaqueData,
    });
    expect(executions).toBe(1);
    await workerHub.requestPause(jumped.arcRunId);
    await workerHub.resume(jumped.arcRunId);
    await runWrites.until(async () => {
      const view = await host.getRunView(jumped.arcRunId);
      return view?.stage === "actioning" && view.lifecycle === "completed";
    }, "run state");
    expect(
      dispatched
        .filter((item) => item.run === jumped.arcRunId)
        .flatMap((item) => item.texts),
    ).toEqual(["C"]);
    expect(executions).toBe(1);
  } finally {
    await workerHub.stop();
    await host.stop();
  }
});

it.each(["memory", "json"])(
  "restores the exact shared and private history across repeated rewinds with %s storage",
  async (storage) => {
    const root = await mkdtemp(join(tmpdir(), "rewind-history-"));
    const stores = () =>
      storage === "json"
        ? {
            historyStore: new JsonFileHistoryStore({
              dir: join(root, "history"),
            }),
            replayStore: new JsonFileReplayStore({ dir: join(root, "replay") }),
          }
        : {
            historyStore: new InMemoryHistoryStore(),
            replayStore: new InMemoryReplayStore(),
          };
    const { historyStore, replayStore } = stores();
    const store =
      storage === "json"
        ? new JsonFileArcHostStore({ dir: join(root, "host") })
        : new InMemoryArcHostStore();
    const runWrites = observeRuns(store);
    const host = await createTestArcHost({ store, replayStore, historyStore });
    const seen: unknown[] = [];
    const worker: RoleWorker = async (task) => {
      if (seen.length === 0) {
        for (const id of ["search", "review"])
          await host.recordMessage(task.arcRunId, {
            from: { kind: "role", role: id },
            to: { kind: "audience", name: "originator" },
            content: id,
          });
      } else if (seen.length === 1) {
        await host.recordMessage(task.arcRunId, {
          from: { kind: "role", role: "search" },
          to: { kind: "audience", name: "originator" },
          content: "abandoned",
        });
      }
      seen.push(task.dialog);
      return { outcome: "completed" };
    };
    const { workerHub } = makeWorkerHub({
      arcHost: host,
      workers: { search: worker, review: worker },
    });
    try {
      await host.registerArc(
        "project",
        parse(`"arc";
    function Project() {
      this.trigger = () => {return true;};
      this.hostParams = {workerRole:"search"};
      $instruct(\`First\`);
      $instruct(\`Second\`);
      $enter(Review);
      function Review() {
        this.hostParams = {workerRole:"review"};
        $instruct(\`Review\`);
      }
    }`),
      );
      const id = await firstActivation(
        workerHub.submitInbound({
          content: "shared",
          metadata: { principal: REPLAY_OWNER },
        }),
      );
      const completed = (run: ArcRunId) =>
        runWrites.until(
          async () =>
            (await store.getState(arcRunKey(run)))?.lifecycle === "completed",
          "run state",
        );
      await completed(id);
      await host.recordMessage(id, {
        from: { kind: "audience", name: "originator" },
        to: { kind: "arcade" },
        content: "later",
      });
      const source = await historyStore.listEntries(id);
      const checkpoints = await replayStore.listCheckpoints(id);
      expect(checkpoints.map((c) => c.historyLength)).toEqual([
        1, 1, 3, 4, 4, 4, 4,
      ]);
      const position = checkpoints[2]!.position;
      const { arcRunId: fork } = await host.rewind(id, position);
      expect(await historyStore.listEntries(fork)).toEqual(source.slice(0, 3));
      await workerHub.resume(fork);
      await completed(fork);
      for (const [i, view] of ["search", "review"].entries())
        expect(seen[3 + i]).toEqual({
          view,
          cursor: { user: 1, self: 1 },
          lastTurns: [
            { role: "user", message: "shared" },
            { role: "self", message: view },
          ],
        });
      const reopened =
        storage === "json" ? stores() : { historyStore, replayStore };
      const restarted = await createTestArcHost({ store, ...reopened });
      const again = await restarted.rewind(fork, checkpoints[0]!.position);
      expect(await reopened.historyStore.listEntries(again.arcRunId)).toEqual(
        source.slice(0, 1),
      );
      const before = await host.listRunViews();
      const append = historyStore.appendEntry.bind(historyStore);
      const write = vi
        .spyOn(historyStore, "appendEntry")
        .mockImplementationOnce(append)
        .mockRejectedValueOnce(new Error("copy failed"));
      await expect(host.rewind(id, position)).rejects.toThrow("copy failed");
      const failed = write.mock.calls[0]![0];
      expect(await historyStore.listEntries(failed)).toEqual([]);
      expect(await replayStore.listSteps(failed)).toEqual([]);
      expect(await historyStore.listEntries(id)).toEqual(source);
      for (const historyLength of [undefined, -1, 1.5]) {
        const invalid = structuredClone(checkpoints);
        Reflect.set(invalid[2]!, "historyLength", historyLength);
        vi.spyOn(replayStore, "listCheckpoints").mockResolvedValueOnce(invalid);
        await expect(host.rewind(id, position)).rejects.toThrow(/history/);
      }
      await historyStore.deleteRunData(id);
      await expect(
        host.verifyReplay(id, "arc:project:Project"),
      ).rejects.toThrow(/history/);
      await expect(host.rewind(id, position)).rejects.toThrow(/history/);
      expect(await host.listRunViews()).toEqual(before);
    } finally {
      await workerHub.stop();
      await rm(root, { recursive: true, force: true });
    }
  },
);

it.each(["role", "node"] as const)(
  "routes nested role overrides and replays private dialog reads under %s isolation",
  async (isolation) => {
    const { host, replay, store } = await makeReplayHost();
    const runWrites = observeRuns(store);
    const seen: RoutineDescriptor[] = [];
    const { workerHub } = makeWorkerHub({
      arcHost: host,
      workerSlots: { default: "shared" },
      fastTriggerBackend: null,
      backends: {
        shared: {
          supportedSlotKinds: new Set(["default"]),
          createWorker: () => ({
            disposeRoutine: async () => {},
            run: async ({ routine }) => {
              const { task, role, arcRunId } = routine;
              seen.push(routine);
              if (seen.length === 1) {
                for (const recipient of ["writer", "reviewer", "auditor"]) {
                  await host.recordMessage(arcRunId, {
                    ...userMessage(`${recipient} private`),
                    to: { kind: "role", role: recipient },
                  });
                }
              }
              if (task.kind === "instruction") {
                if (role === "reviewer") {
                  await host.recordMessage(arcRunId, {
                    from: { kind: "role", role },
                    to: { kind: "audience", name: "originator" },
                    content: "reviewer response",
                  });
                  await host.recordMessage(arcRunId, {
                    ...userMessage("audit update"),
                    to: { kind: "role", role: "auditor" },
                  });
                }
                return { outcome: "completed" };
              }
              const request = task.requests[0]!;
              return {
                outcome: "completed",
                semantic:
                  request.kind === "judgment"
                    ? { judgments: { [request.briefId]: true } }
                    : {
                        observations: {
                          [request.briefId]: {
                            status: "resolved",
                            value: true,
                          },
                        },
                      },
              };
            },
          }),
        },
      },
    });
    try {
      const script = `"arc"; function Main(){
        this.trigger=()=>true;
        this.hostParams={workerRole:"writer",contextIsolation:"${isolation}"};
        let mark=Dialog.Cursor();
        let approved=Bool();
        $instruct("Prepare");
        mark.$set(Dialog.cursor);
        $instructLoop(\`Review \${Dialog.lastUserMessage}\`,{
          hostParams:{workerRole:"reviewer"},
          resolveWhen:()=>{
            $observe(approved,\`Audit \${Dialog.lastUserMessage}\`,{hostParams:{workerRole:"auditor"}});
            return approved && judge(\`Done \${Dialog.lastUserMessage}?\`);
          }
        });
        if (Dialog.cursor.selfTurnsSince(mark)==0) $instruct(\`Publish \${Dialog.lastUserMessage}\`);
      }`;
      await host.registerArc("roles", parse(script));
      const id = await firstActivation(
        workerHub.submitInbound({
          content: "shared",
          metadata: { principal: REPLAY_OWNER },
        }),
      );
      await runWrites.until(
        async () =>
          (await store.getState(arcRunKey(id)))?.lifecycle === "completed",
        "run state",
      );
      expect(seen.map((item) => item.role)).toEqual([
        "writer",
        "reviewer",
        "auditor",
        "reviewer",
        "writer",
      ]);
      for (const { role, task } of seen) {
        expect(task.contextIsolation).toBe(isolation);
        expect(task.dialog.view).toBe(role);
        expect(task.role).toBe(role);
      }
      const keys = seen.map((item) => item.contextKey);
      expect(new Set(keys).size).toBe(3);
      expect(keys[4]).toBe(keys[0]);
      expect(keys[3]).toBe(keys[1]);
      expect(seen[1]!.task).toMatchObject({
        texts: ["Review reviewer private"],
      });
      const audit = seen[2]!.task;
      expect(audit).not.toHaveProperty("activeInstruction");
      expect(audit.dialog.lastTurns.map((t) => t.message)).toEqual([
        "shared",
        "auditor private",
        "audit update",
      ]);
      expect(audit).toMatchObject({
        requests: [{ question: "Audit auditor private" }],
      });
      expect(seen[3]!.task).toMatchObject({
        requests: [{ question: "Done reviewer private?" }],
        activeInstruction: {
          role: "reviewer",
          dialog: { cursor: { self: 1 } },
        },
      });
      expect(seen[4]!.task).toMatchObject({
        texts: ["Publish writer private"],
        dialog: { cursor: { user: 2, self: 0 } },
      });
      const steps = await replay.listSteps(id);
      for (const step of steps) expect(step).not.toHaveProperty("dialog");
      expect(
        (await replay.listCheckpoints(id)).map((cp) => cp.historyLength),
      ).toEqual([1, 1, 4, 6, 6, 6, 6]);
      await host.recordMessage(id, userMessage("later"));
      expect(await host.verifyReplay(id, "arc:roles:Main")).toMatchObject({
        status: "compatible",
        handoff: "reproduced",
      });
      await host.registerArc(
        "changed",
        parse(script.replace('workerRole:"auditor"', 'workerRole:"writer"')),
      );
      expect(await host.verifyReplay(id, "arc:changed:Main")).toMatchObject({
        status: "compatible",
        handoff: "diverged",
      });
    } finally {
      await workerHub.stop();
      await host.stop();
    }
  },
);
