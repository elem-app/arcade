import { parse } from "@elem-app/arc/parser";
import { Runtime, toNodeRef } from "@elem-app/arc/runtime";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import {
  arcRunKey,
  DEFAULT_WORKER_ROLE,
  handoffCheckpoint,
  type CompatibleReplay,
  type FailedReplay,
  type ReplayStep,
} from "../src/testing.js";
import {
  beginActivatedDriver,
  beginDriver,
  expectSoleHandshake,
  observeSnapshotReads,
  type StepDriver,
} from "./arc-host-helpers.js";
import {
  makeReplayHost,
  REPLAY_OWNER,
  replayStores,
  userDialog,
} from "./replay-helpers.js";
import {
  createTestArcHost,
  historyFor,
  userMessage,
} from "./work-event-fixtures.js";

const source = (body: string) =>
  parse(`"arc"; function Main() { this.trigger = () => true; ${body} }`);
const dialog = userDialog("first");
const position = (index: number, reactivationCount = 0) => ({
  stage: "action" as const,
  index,
  reactivationCount,
});
function compatible(result: CompatibleReplay | FailedReplay): CompatibleReplay {
  if (result.status !== "compatible") throw new Error(result.reason);
  return result;
}
async function complete(driver: StepDriver): Promise<StepDriver> {
  return (
    await driver.advance({
      input: {
        reports: [],
        instructionCoverage: Object.fromEntries(
          driver.frontier.briefs.instructions.map((item) => [
            item.id,
            "applied" as const,
          ]),
        ),
      },
    })
  ).driver;
}

it.each([
  { hostStore: "memory", replayStore: "json" },
  { hostStore: "json", replayStore: "memory" },
] as const)(
  "replay.verify reproduces a pending instruction with a $hostStore host store and a $replayStore replay store",
  async ({ hostStore, replayStore }) => {
    const dir = await mkdtemp(join(tmpdir(), "arc-replay-mixed-"));
    const host = await createTestArcHost({
      ...replayStores(hostStore, dir),
      replayStore: replayStores(replayStore, dir).replayStore,
    });
    try {
      await host.registerArc("source", source('$instruct("Done");'));
      const { arcRunId } = await beginActivatedDriver(host, dialog);
      const result = compatible(
        await host.verifyReplay(arcRunId, "arc:source:Main"),
      );
      expect(result.handoff).toBe("reproduced");
      expect(handoffCheckpoint(result.regenerated).position).toEqual(
        position(1),
      );
    } finally {
      await host.stop();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

it.each([
  { edit: "instruction", body: '$instruct("C");', kind: "action-brief" },
  { edit: "terminal", body: "", kind: "terminal-brief" },
])(
  "replay.verify retains completed A before a divergent $edit output",
  async ({ body, kind }) => {
    const { host, replay, store } = await makeReplayHost();
    try {
      await host.registerArc(
        "source",
        source('$instruct("A"); $instruct("B");'),
      );
      const pending = await complete(await beginActivatedDriver(host, dialog));
      const before = await store.getState(arcRunKey(pending.arcRunId));
      const beforeSteps = await replay.listSteps(pending.arcRunId);
      await host.registerArc("candidate", source(`$instruct("A"); ${body}`));
      const result = compatible(
        await host.verifyReplay(pending.arcRunId, "arc:candidate:Main"),
      );
      expect(result.handoff).toBe("diverged");
      expect(handoffCheckpoint(result.regenerated).position).toEqual(
        position(2),
      );
      expect(
        result.regenerated.actionSteps.map((step) => [
          step.kind,
          step.position.index,
        ]),
      ).toEqual([
        ["action-brief", 1],
        ["action-report", 1],
        [kind, 2],
      ]);
      expect(await store.getState(arcRunKey(pending.arcRunId))).toEqual(before);
      expect(await replay.listSteps(pending.arcRunId)).toEqual(beforeSteps);
    } finally {
      await host.stop();
    }
  },
);

it.each(["memory", "json"] as const)(
  "isolates a divergent jump and terminal rewind from caller mutations in %s storage",
  async (kind) => {
    const dir = await mkdtemp(join(tmpdir(), "arc-replay-returns-"));
    const host = await createTestArcHost(replayStores(kind, dir));
    const operation = (result: string) =>
      parse(`"arc";
function Main(returns = { result: Str() }) {
  this.trigger = () => true;
  $instruct("A");
  this.effects = () => { returns.result.$set("${result}"); };
}`);
    try {
      await host.registerArc("source", operation("original"));
      const original = await complete(await beginActivatedDriver(host, dialog));
      await host.registerArc("candidate", operation("changed"));
      const jumped = await host.jump(original.arcRunId, "arc:candidate:Main");
      if (jumped.status !== "compatible") throw new Error(jumped.reason);
      expect(jumped.handoff).toBe("diverged");
      const output = jumped.regenerated.actionSteps.at(-1);
      if (output?.kind !== "terminal-brief" || !output.brief.returns)
        throw new Error("Expected committed candidate returns");
      output.brief.returns.result = "caller edit";
      handoffCheckpoint(jumped.regenerated).traversals.length = 0;
      expect(await host.getRunView(jumped.arcRunId)).toMatchObject({
        lifecycle: "completed",
        returns: { result: "changed" },
      });
      expect(await host.getRunView(original.arcRunId)).toMatchObject({
        lifecycle: "completed",
        returns: { result: "original" },
      });
      const terminal = await host.rewind(jumped.arcRunId, position(2));
      expect(await host.getRunView(terminal.arcRunId)).toMatchObject({
        lifecycle: "completed",
        returns: { result: "changed" },
      });
      const earlier = await host.rewind(jumped.arcRunId, position(1));
      const view = await host.getRunView(earlier.arcRunId);
      expect(view).toMatchObject({ lifecycle: "active" });
      expect(view).not.toHaveProperty("returns");
    } finally {
      await host.stop();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

it.each(["memory", "json"] as const)(
  "replay.jump reconstructs and repeatedly replays its divergent continuation in %s storage",
  async (kind) => {
    const dir = await mkdtemp(join(tmpdir(), "arc-replay-continuation-"));
    const stores = replayStores(kind, dir);
    const replay = stores.replayStore;
    let host = await createTestArcHost(stores);
    try {
      await host.registerArc(
        "source",
        source('$instruct("A"); $instruct("B");'),
      );
      const first = await beginActivatedDriver(host, dialog);
      await host.recordMessage(first.arcRunId, userMessage("A is done"));
      const afterA: typeof dialog = {
        cursor: { user: 2, self: 0 },
        lastTurns: [
          ...dialog.lastTurns,
          { role: "user", message: "A is done" },
        ],
      };
      const pending = await complete(first);
      const history = historyFor(host);
      const prefix = await history.listEntries(first.arcRunId);
      await host.recordMessage(first.arcRunId, userMessage("only for B"));
      await host.registerArc(
        "candidate",
        source('$instruct("A"); $instruct("C");'),
      );
      const jumped = await host.jump(pending.arcRunId, "arc:candidate:Main");
      if (jumped.status !== "compatible") throw new Error(jumped.reason);
      const finalOutput = jumped.regenerated.actionSteps.at(-1)!;
      expect(finalOutput).not.toHaveProperty("dialog");
      expect(
        jumped.regenerated.checkpoints.map((c) => c.historyLength),
      ).toEqual([1, 1, 2]);
      expect(await history.listEntries(jumped.arcRunId)).toEqual(prefix);
      expect(await replay.listCheckpoints(jumped.arcRunId)).toEqual(
        jumped.regenerated.checkpoints,
      );
      expect(
        compatible(
          await host.verifyReplay(jumped.arcRunId, "arc:candidate:Main"),
        ).handoff,
      ).toBe("reproduced");
      const again = await host.jump(jumped.arcRunId, "arc:candidate:Main");
      if (again.status !== "compatible") throw new Error(again.reason);
      expect(handoffCheckpoint(again.regenerated).position).toEqual(
        position(2),
      );
      expect(await history.listEntries(again.arcRunId)).toEqual(prefix);
      const earlier = await host.rewind(again.arcRunId, position(1));
      expect(await history.listEntries(earlier.arcRunId)).toEqual(
        prefix.slice(0, 1),
      );
      const rewound = await host.rewind(jumped.arcRunId, position(2));
      const rewindReplay = compatible(
        await host.verifyReplay(rewound.arcRunId, "arc:candidate:Main"),
      );
      expect(handoffCheckpoint(rewindReplay.regenerated).position).toEqual(
        position(2),
      );
      const rewindDriver = await beginDriver(host, rewound.arcRunId);
      expect(
        rewindDriver.frontier.briefs.instructions.map((item) => item.text),
      ).toEqual(["C"]);
      expect((await complete(rewindDriver)).frontier.status).toBe("completed");
      await host.stop();
      host = await createTestArcHost(
        kind === "json" ? replayStores(kind, dir) : stores,
      );
      const continued = await beginDriver(host, jumped.arcRunId);
      expect(continued.frontier.tasks[0]?.dialog).toEqual(afterA);
      expect(
        continued.frontier.briefs.instructions.map((item) => item.text),
      ).toEqual(["C"]);
      expect(
        (await replay.listSteps(jumped.arcRunId)).filter(
          (step) => step.kind === "action-report",
        ),
      ).toHaveLength(1);
      await complete(continued);
      // Registering current candidate material enables verification after the service restart.
      await host.registerArc(
        "candidate",
        source('$instruct("A"); $instruct("C");'),
      );
      const verified = compatible(
        await host.verifyReplay(jumped.arcRunId, "arc:candidate:Main"),
      );
      expect(verified.handoff).toBe("reproduced");
      expect(handoffCheckpoint(verified.regenerated).position).toEqual(
        position(3),
      );
      expect(verified.regenerated.actionSteps.at(-1)).toMatchObject({
        kind: "terminal-brief",
        brief: { outcome: "covered" },
      });
    } finally {
      await host.stop();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

it("replay.iso discards tentative pairings when a later item in the frontier differs", async () => {
  const { host } = await makeReplayHost();
  try {
    await host.registerArc(
      "source",
      source('$instructLoop("old", { resolveWhen: () => judge("same") });'),
    );
    const run = await beginActivatedDriver(host, dialog);
    await host.registerArc(
      "candidate",
      source('$instructLoop("new", { resolveWhen: () => judge("same") });'),
    );
    const result = compatible(
      await host.verifyReplay(run.arcRunId, "arc:candidate:Main"),
    );
    expect(result.handoff).toBe("diverged");
    expect(result.iso.nodes.get("node:source:Main")).toBeUndefined();
    expect(run.frontier.briefs.judgments).toHaveLength(1);
    for (const judgment of run.frontier.briefs.judgments)
      expect(result.iso.briefIds.get(judgment.id)).toBeUndefined();
    expect(handoffCheckpoint(result.regenerated).position).toEqual(position(1));
  } finally {
    await host.stop();
  }
});

it("replay.jump projects the inherited history for a new candidate role at divergence", async () => {
  const { host } = await makeReplayHost();
  try {
    await host.registerArc("source", source('$instruct("A"); $instruct("B");'));
    const first = await beginActivatedDriver(host, dialog);
    for (const role of ["review", "search"])
      await host.recordMessage(first.arcRunId, {
        ...userMessage("for " + role),
        to: { kind: "role", role },
      });
    const second = await complete(first);
    await host.recordMessage(first.arcRunId, userMessage("after B started"));
    await complete(second);
    await host.registerArc(
      "candidate",
      source(`
      $instruct("A");
      $enter(Review);
      function Review(){this.hostParams={workerRole:"review"}; $instruct("C");}
    `),
    );
    const jump = await host.jump(first.arcRunId, "arc:candidate:Main");
    if (jump.status !== "compatible") throw new Error(jump.reason);
    expect(jump.handoff).toBe("diverged");
    expect(handoffCheckpoint(jump.regenerated).historyLength).toBe(3);
    expect(
      (await historyFor(host).listEntries(jump.arcRunId)).map(
        (entry) => entry.content,
      ),
    ).toEqual(["first", "for review", "for search"]);
    const live = await beginDriver(host, jump.arcRunId);
    expect(live.frontier.tasks[0]).toMatchObject({
      role: "review",
      dialog: {
        view: "review",
        cursor: { user: 2, self: 0 },
        lastTurns: [
          ...dialog.lastTurns,
          { role: "user", message: "for review" },
        ],
      },
    });
  } finally {
    await host.stop();
  }
});

it.each(["memory", "json"] as const)(
  "replay.jump rejects unavailable handoff history and cleans up failed copies in %s storage",
  async (kind) => {
    const dir = await mkdtemp(join(tmpdir(), "jump-failure-"));
    const stores = replayStores(kind, dir);
    const { historyStore: history, replayStore: replay } = stores;
    const host = await createTestArcHost(stores);
    try {
      await host.registerArc(
        "source",
        source('$instruct("A"); $instruct("B");'),
      );
      const first = await beginActivatedDriver(host, dialog);
      const id = first.arcRunId;
      await host.recordMessage(id, userMessage("second"));
      await complete(first);
      const sourceEntries = await history.listEntries(id);
      const runs = await host.listRunViews();
      const jump = () => host.jump(id, "arc:source:Main");
      const checkpoints = await replay.listCheckpoints(id);
      for (const historyLength of [
        undefined,
        -1,
        1.5,
        sourceEntries.length + 1,
      ]) {
        const invalid = structuredClone(checkpoints);
        Reflect.set(invalid.at(-1)!, "historyLength", historyLength);
        vi.spyOn(replay, "listCheckpoints").mockResolvedValueOnce(invalid);
        await expect(jump()).rejects.toThrow(
          "Checkpoint history is unavailable",
        );
      }
      const append = history.appendEntry.bind(history);
      const write = vi
        .spyOn(history, "appendEntry")
        .mockImplementationOnce(append)
        .mockRejectedValueOnce(new Error("copy failed"));
      await expect(jump()).rejects.toThrow("copy failed");
      expect(write).toHaveBeenCalledTimes(2);
      const failed = write.mock.calls[0]![0];
      expect(failed).not.toBe(id);
      expect(write.mock.calls[1]![0]).toBe(failed);
      expect(await history.listEntries(failed)).toEqual([]);
      expect(await replay.listCheckpoints(failed)).toEqual([]);
      expect(await replay.listSteps(failed)).toEqual([]);
      expect(await history.listEntries(id)).toEqual(sourceEntries);
      const reads = vi
        .spyOn(history, "listEntries")
        .mockResolvedValueOnce(sourceEntries.slice(0, 1));
      await expect(host.verifyReplay(id, "arc:source:Main")).rejects.toThrow(
        "Checkpoint history is unavailable",
      );
      expect(reads).toHaveBeenCalledTimes(1);
      reads.mockResolvedValueOnce(sourceEntries.slice(0, 1));
      await expect(jump()).rejects.toThrow("Checkpoint history is unavailable");
      expect(await host.listRunViews()).toEqual(runs);
    } finally {
      await host.stop();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

it("replay.verify validates targets against the selected prefix and preserves earlier divergence", async () => {
  const { host } = await makeReplayHost();
  try {
    await host.registerArc("source", source('$instruct("A"); $instruct("B");'));
    const first = await beginActivatedDriver(host, dialog);
    await complete(await complete(first));
    await host.registerArc(
      "candidate",
      source('$instruct("A"); $instruct("C");'),
    );
    const seed = compatible(
      await host.verifyReplay(first.arcRunId, "arc:candidate:Main", {
        untilPosition: position(0),
      }),
    );
    expect(handoffCheckpoint(seed.regenerated).position).toEqual(position(0));
    expect(seed.regenerated.actionSteps).toEqual([]);
    const seedJump = await host.jump(first.arcRunId, "arc:candidate:Main", {
      untilPosition: position(0),
    });
    if (seedJump.status !== "compatible") throw new Error(seedJump.reason);
    expect(await historyFor(host).listEntries(seedJump.arcRunId)).toEqual(
      await historyFor(host).listEntries(first.arcRunId),
    );
    expect(
      (
        await beginDriver(host, seedJump.arcRunId)
      ).frontier.briefs.instructions.map((item) => item.text),
    ).toEqual(["A"]);
    const early = compatible(
      await host.verifyReplay(first.arcRunId, "arc:candidate:Main", {
        untilPosition: position(1),
      }),
    );
    expect(early.handoff).toBe("reproduced");
    expect(early.regenerated.actionSteps).toHaveLength(1);
    for (const target of [position(2), position(3)]) {
      const divergent = compatible(
        await host.verifyReplay(first.arcRunId, "arc:candidate:Main", {
          untilPosition: target,
        }),
      );
      expect(divergent.handoff).toBe("diverged");
      expect(handoffCheckpoint(divergent.regenerated).position).toEqual(
        position(2),
      );
    }
    for (const target of [
      position(-1),
      position(1.5),
      position(4),
      position(1, 1),
    ]) {
      await expect(
        host.verifyReplay(first.arcRunId, "arc:candidate:Main", {
          untilPosition: target,
        }),
      ).rejects.toThrow();
      await expect(host.rewind(first.arcRunId, target)).rejects.toThrow();
    }
  } finally {
    await host.stop();
  }
});

it("replay.verify bounds source reads by saved state and selects the latest equivalent checkpoint", async () => {
  const { host, replay } = await makeReplayHost();
  try {
    await host.registerArc("source", source('$instruct("A"); $instruct("B");'));
    const first = await beginActivatedDriver(host, dialog);
    // An accepted empty report creates a second position with identical state.
    await first.advance({
      input: { reports: [], instructionCoverage: {} },
    });
    const savedSteps = await replay.listSteps(first.arcRunId);
    const savedCheckpoints = await replay.listCheckpoints(first.arcRunId);
    expect(savedCheckpoints[1]!.traversals).toEqual(
      savedCheckpoints[2]!.traversals,
    );
    const latest = compatible(
      await host.verifyReplay(first.arcRunId, "arc:source:Main"),
    );
    expect(handoffCheckpoint(latest.regenerated).position).toEqual(position(2));
    // Add tails beyond the selected action output and reactivation count.
    const tail: ReplayStep = {
      kind: "action-report",
      position: position(2),
      report: { move: "proceed" },
      origin: "worker",
    };
    await replay.appendStep(first.arcRunId, tail);
    await replay.appendStep(first.arcRunId, {
      kind: "trigger-report",
      position: { stage: "trigger", index: 1, reactivationCount: 1 },
      historyRange: { start: 1, end: 2 },
      report: {},
      origin: "worker",
    });
    const writes = vi.spyOn(replay, "truncateAfterCheckpoint");
    const result = compatible(
      await host.verifyReplay(first.arcRunId, "arc:source:Main"),
    );
    expect(result.regenerated.actionSteps).toEqual(
      savedSteps.filter((step) => step.position.stage === "action"),
    );
    expect(result.regenerated.checkpoints).toEqual(savedCheckpoints);
    expect(writes).not.toHaveBeenCalled();
    expect(await replay.listSteps(first.arcRunId)).toHaveLength(
      savedSteps.length + 2,
    );
  } finally {
    await host.stop();
    vi.restoreAllMocks();
  }
});

it("replay.verify rejects malformed selected history before candidate divergence", async () => {
  const { host, replay } = await makeReplayHost();
  try {
    await host.registerArc("source", source('$instruct("A"); $instruct("B");'));
    const pending = await complete(await beginActivatedDriver(host, dialog));
    await host.registerArc("candidate", source('$instruct("different");'));
    const checkpoints = await replay.listCheckpoints(pending.arcRunId);
    vi.spyOn(replay, "listCheckpoints").mockResolvedValue(
      checkpoints.filter((cp) => cp.position.index !== 1),
    );
    await expect(
      host.verifyReplay(pending.arcRunId, "arc:candidate:Main"),
    ).rejects.toThrow("Missing replay output or checkpoint");
    vi.restoreAllMocks();
    const steps = await replay.listSteps(pending.arcRunId);
    const start = steps[0];
    if (start?.kind !== "trigger-start")
      throw new Error("Expected trigger start.");
    const readSteps = vi.spyOn(replay, "listSteps");
    for (const malformed of [
      steps.slice(1),
      [
        { ...start, position: { ...start.position, index: 1 } },
        ...steps.slice(1),
      ],
      [start, ...steps],
      [...steps.slice(1), start],
    ]) {
      readSteps.mockResolvedValue(malformed);
      await expect(
        host.verifyReplay(pending.arcRunId, "arc:candidate:Main"),
      ).rejects.toThrow(/replay trigger/);
    }
  } finally {
    await host.stop();
    vi.restoreAllMocks();
  }
});

it("replay.verify waits for an in-flight run commit before capturing the source", async () => {
  const { host, replay, store } = await makeReplayHost();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered!: () => void;
  const saving = new Promise<void>((resolve) => {
    entered = resolve;
  });
  try {
    await host.registerArc("source", source('$instruct("A"); $instruct("B");'));
    const first = await beginActivatedDriver(host, dialog);
    const order: string[] = [];
    const put = store.putState.bind(store);
    vi.spyOn(store, "putState").mockImplementationOnce(async (key, state) => {
      entered();
      await gate;
      await put(key, state);
      order.push("committed");
    });
    const advancing = complete(first);
    await saving;
    const read = replay.listSteps.bind(replay);
    vi.spyOn(replay, "listSteps").mockImplementation((...args) => {
      order.push("read");
      return read(...args);
    });
    const verification = host.verifyReplay(first.arcRunId, "arc:source:Main");
    release();
    await advancing;
    const result = compatible(await verification);
    expect(order.slice(0, 2)).toEqual(["committed", "read"]);
    expect(handoffCheckpoint(result.regenerated).position).toEqual(position(2));
    expect(result.regenerated.actionSteps.at(-1)).toMatchObject({
      brief: { instructions: [expect.objectContaining({ text: "B" })] },
    });
  } finally {
    release();
    await host.stop();
    vi.restoreAllMocks();
  }
});

it("replay.verify propagates an unexpected runtime failure after matching the frontier", async () => {
  const { host } = await makeReplayHost();
  try {
    await host.registerArc("source", source('$instruct("A"); $instruct("B");'));
    const pending = await complete(await beginActivatedDriver(host, dialog));
    const failure = new Error("unexpected runtime failure");
    vi.spyOn(Runtime.prototype, "progress").mockImplementationOnce(() => {
      throw failure;
    });
    await expect(
      host.verifyReplay(pending.arcRunId, "arc:source:Main"),
    ).rejects.toBe(failure);
  } finally {
    await host.stop();
    vi.restoreAllMocks();
  }
});

it.each([
  "first-action",
  "later-action",
  "later-trigger",
  "unchanged",
] as const)(
  "replay.verify composes reactivations through %s admission",
  async (edit) => {
    const { host, replay } = await makeReplayHost();
    const arc = (first: string, second: string, trigger = "true") =>
      parse(`"arc";
    function Main() {
      this.trigger = () => ${trigger};
      this.forgetfulEntry = true;
      if (Dialog.lastUserMessage == "first") $instruct("${first}");
      else $instruct("${second}");
      $enter(Wait);
      function Wait() { this.guard = () => State.DEFLECTED; }
    }`);
    try {
      await host.registerArc("source", arc("A", "B"));
      const first = await beginActivatedDriver(host, dialog, {
        principal: REPLAY_OWNER,
      });
      await complete(first);
      const firstBoundary = (await replay.listCheckpoints(first.arcRunId)).at(
        -1,
      )!;
      const secondDialog = userDialog("second");
      const handshake = expectSoleHandshake(
        await host.begin({
          principal: REPLAY_OWNER,
          message: userMessage(secondDialog),
        }),
      );
      const reentry = await host.resolveHandshake(handshake.handshakeId, {
        runChoice: { action: "join", arcRunId: first.arcRunId },
      });
      expect(reentry.status).toBe("ok");
      const starts = (await replay.listSteps(first.arcRunId)).filter(
        (step) => step.kind === "trigger-start",
      );
      expect(starts).toEqual([
        {
          kind: "trigger-start",
          position: { stage: "trigger", index: 0, reactivationCount: 0 },
          historyRange: { start: 0, end: 1 },
        },
        {
          kind: "trigger-start",
          position: { stage: "trigger", index: 0, reactivationCount: 1 },
          historyRange: { start: 1, end: 2 },
          arcRefs: ["arc:source:Main"],
        },
      ]);
      await host.registerArc(
        "source",
        arc(
          edit === "first-action" ? "changed" : "A",
          edit === "later-action" ? "C" : "B",
          edit === "later-trigger"
            ? 'Dialog.lastUserMessage == "first"'
            : "true",
        ),
        undefined,
        { replace: true },
      );
      const result = compatible(
        await host.verifyReplay(first.arcRunId, "arc:source:Main"),
      );
      const count = edit === "first-action" || edit === "later-trigger" ? 0 : 1;
      expect(
        handoffCheckpoint(result.regenerated).position.reactivationCount,
      ).toBe(count);
      expect(result.handoff).toBe(
        edit === "unchanged" ? "reproduced" : "diverged",
      );
      expect(
        result.regenerated.triggerSteps.every(
          (step) => step.position.reactivationCount <= count,
        ),
      ).toBe(true);
      expect(
        result.regenerated.triggerSteps.filter(
          (step) => step.kind === "trigger-start",
        ),
      ).toEqual(starts.slice(0, count + 1));
      const jumped = await host.jump(first.arcRunId, "arc:source:Main");
      if (jumped.status !== "compatible") throw new Error(jumped.reason);
      expect(
        (await historyFor(host).listEntries(jumped.arcRunId)).map(
          (entry) => entry.content,
        ),
      ).toEqual(count === 0 ? ["first"] : ["first", "second"]);
      if (edit === "later-trigger") {
        expect(handoffCheckpoint(result.regenerated).traversals).toEqual(
          firstBoundary.traversals,
        );
        expect(await host.getRunView(jumped.arcRunId)).toMatchObject({
          lifecycle: "deflected",
        });
      }
      if (edit === "later-action")
        expect(result.regenerated.actionSteps.at(-1)).toMatchObject({
          brief: { instructions: [expect.objectContaining({ text: "C" })] },
        });
    } finally {
      await host.stop();
    }
  },
);

it("replay.verify retains completed A before a changed semantic frontier across a node transition", async () => {
  const { host, replay } = await makeReplayHost();
  const arc = (question: string) =>
    source(
      `$instruct("A"); $enter(Next); function Next() { if (judge("${question}")) $instruct("after"); }`,
    );
  try {
    await host.registerArc("source", arc("old?"));
    const pending = await complete(await beginActivatedDriver(host, dialog));
    expect(pending.frontier.briefs.judgments).toHaveLength(1);
    const final = (await replay.listCheckpoints(pending.arcRunId)).at(-1)!;
    const reports = (await replay.listSteps(pending.arcRunId)).filter(
      (step) => step.kind === "action-report",
    );
    await host.registerArc("source", arc("new?"), undefined, { replace: true });
    const result = compatible(
      await host.verifyReplay(pending.arcRunId, "arc:source:Main"),
    );
    expect(handoffCheckpoint(result.regenerated).position).toEqual(
      final.position,
    );
    expect(result.regenerated.actionSteps.at(-1)).toMatchObject({
      brief: { judgments: [expect.objectContaining({ question: "new?" })] },
    });
    expect(
      result.regenerated.actionSteps.filter(
        (step) => step.kind === "action-report",
      ),
    ).toHaveLength(reports.length);
  } finally {
    await host.stop();
  }
});

it("replay.jump keeps the captured candidate snapshot stable through materialization", async () => {
  const { host, store } = await makeReplayHost();
  try {
    await host.registerArc("source", source('$instruct("A"); $instruct("B");'));
    const pending = await complete(await beginActivatedDriver(host, dialog));
    await host.registerArc(
      "candidate",
      source('$instruct("A"); $instruct("C");'),
    );
    const put = store.putArcDocumentSnapshot.bind(store);
    vi.spyOn(store, "putArcDocumentSnapshot").mockImplementationOnce(
      async (snapshot) => {
        await host.registerArc(
          "candidate",
          source('$instruct("A"); $instruct("D");'),
          undefined,
          { replace: true },
        );
        await put(snapshot);
      },
    );
    const jumped = await host.jump(pending.arcRunId, "arc:candidate:Main");
    if (jumped.status !== "compatible") throw new Error(jumped.reason);
    expect(jumped.regenerated.actionSteps.at(-1)).toMatchObject({
      brief: { instructions: [expect.objectContaining({ text: "C" })] },
    });
    const continued = await beginDriver(host, jumped.arcRunId);
    expect(
      continued.frontier.briefs.instructions.map((item) => item.text),
    ).toEqual(["C"]);
  } finally {
    await host.stop();
    vi.restoreAllMocks();
  }
});

it("pins rewind and jump bundle mappings independently of later registrations", async () => {
  const { host, store, replay } = await makeReplayHost();
  const policy = (path: string) => ({
    workspaceScope: "run" as const,
    contextIsolation: "role" as const,
    bundle: { "guide/": path },
  });
  const document = source(
    'this.description = "Original label"; $instruct("Pending work");',
  );
  await host.registerArc("source", document, policy("/tmp/rewind-original"));
  const driver = await beginActivatedDriver(host, dialog);
  await host.registerArc(
    "candidate",
    source('this.description = "Candidate label"; $instruct("Pending work");'),
    policy("/tmp/jump-candidate"),
  );
  const jumped = await host.jump(driver.arcRunId, "arc:candidate:Main");
  if (jumped.status !== "compatible") throw new Error(jumped.reason);
  await host.getRunWorkspaceContext(driver.arcRunId);
  await host.getRunWorkspaceContext(jumped.arcRunId);
  await host.nodeInfoForRef(toNodeRef("source", ["Main"]), driver.arcRunId);
  await host.nodeInfoForRef(toNodeRef("candidate", ["Main"]), jumped.arcRunId);
  await host.registerArc(
    "candidate",
    document,
    policy("/tmp/later-candidate"),
    { replace: true },
  );
  const rewound = await host.rewind(driver.arcRunId, position(1));
  await host.registerArcs([
    { source: "source", delete: true },
    { source: "candidate", delete: true },
  ]);
  const reads = observeSnapshotReads(store);
  expect(
    (await host.getRunWorkspaceContext(jumped.arcRunId)).workspaceBundle,
  ).toEqual(policy("/tmp/jump-candidate").bundle);
  expect(
    (await host.getRunWorkspaceContext(rewound.arcRunId)).workspaceBundle,
  ).toEqual(policy("/tmp/rewind-original").bundle);
  expect(
    (await host.nodeInfoForRef(toNodeRef("source", ["Main"]), rewound.arcRunId))
      .description,
  ).toBe("Original label");
  expect(
    (
      await host.nodeInfoForRef(
        toNodeRef("candidate", ["Main"]),
        jumped.arcRunId,
      )
    ).description,
  ).toBe("Candidate label");
  expect(reads.snapshot).not.toHaveBeenCalled();
  expect(reads.record).not.toHaveBeenCalled();
  await host.stop();
  const restarted = await createTestArcHost({ store, replayStore: replay });
  for (const [id, path, sourceName, label] of [
    [jumped.arcRunId, "/tmp/jump-candidate", "candidate", "Candidate label"],
    [rewound.arcRunId, "/tmp/rewind-original", "source", "Original label"],
  ] as const) {
    await beginDriver(restarted, id);
    expect(
      (await restarted.getRunWorkspaceContext(id)).workspaceBundle,
    ).toEqual(policy(path).bundle);
    reads.reset();
    expect(
      (await restarted.nodeInfoForRef(toNodeRef(sourceName, ["Main"]), id))
        .description,
    ).toBe(label);
    await restarted.getRunWorkspaceContext(id);
    expect(reads.counts()).toEqual({ state: 0, snapshot: 0, record: 0 });
  }
  await restarted.stop();
});

it("rewinds the full role history captured at deflected reentry", async () => {
  const { host, replay } = await makeReplayHost();
  try {
    await host.registerArc(
      "source",
      parse(`"arc";
      function Main() {
        this.trigger = () => true;
        this.forgetfulEntry = true;
        this.hostParams = {workerRole:"search"};
        $instruct("work");
        $enter(Wait);
        function Wait(){this.guard=()=>State.DEFLECTED;}
      }`),
    );
    const first = await beginActivatedDriver(host, dialog, {
      principal: REPLAY_OWNER,
    });
    const id = first.arcRunId;
    const history = historyFor(host);
    const before = await replay.listCheckpoints(id);
    const message = {
      ...userMessage("answer"),
      to: { kind: "role" as const, role: "search" },
    };
    await host.recordMessage(id, message);
    message.to.role = "review";
    await host.recordMessage(id, { ...message, content: "other role" });
    expect(await replay.listCheckpoints(id)).toEqual(before);
    await complete(first);
    expect(await host.getRunView(id)).toMatchObject({ lifecycle: "deflected" });
    const second = userMessage("second");
    const gate = expectSoleHandshake(
      await host.begin({ principal: REPLAY_OWNER, message: second }),
    );
    expect(await history.listEntries(id)).toHaveLength(3);
    const result = await host.resolveHandshake(gate.handshakeId, {
      runChoice: { action: "join", arcRunId: id },
    });
    if (result.status !== "ok" || result.step.kind !== "action")
      throw new Error("Expected reentry");
    const expected = {
      cursor: { user: 3, self: 0 },
      view: "search",
      lastTurns: ["first", "answer", "second"].map((message) => ({
        role: "user",
        message,
      })),
    };
    expect(result.step.frontier.tasks[0]?.dialog).toEqual(expected);
    const at = position(1, 1);
    expect((await replay.listCheckpoints(id)).at(-1)).toMatchObject({
      position: at,
      historyLength: 4,
    });
    await host.recordMessage(id, userMessage("later"));
    const fork = await host.rewind(id, at);
    expect(
      (await history.listEntries(fork.arcRunId)).map((entry) => entry.content),
    ).toEqual(["first", "answer", "other role", "second"]);
    expect(
      (await beginDriver(host, fork.arcRunId)).frontier.tasks[0]?.dialog,
    ).toEqual(expected);
  } finally {
    await host.stop();
  }
});

it.each(["fresh", "join", "failed reentry"] as const)(
  "appends the selected trigger conversation in order (%s)",
  async (choice) => {
    const { host, replay } = await makeReplayHost();
    try {
      await host.registerArc(
        "source",
        parse(`"arc";
      function Main() {
        this.trigger = () => Dialog.lastUserMessage == "first" ||
          judge(\`again? \${fmt(Dialog.lastTurns(50))}\`);
        this.forgetfulEntry = true;
        $enter(newcopy(Empty));
        function Empty() {}
        $instruct("work");
        $enter(Wait);
        function Wait(){this.guard=()=>State.DEFLECTED;}
      }`),
      );
      const first = await beginActivatedDriver(host, dialog, {
        principal: REPLAY_OWNER,
      });
      const id = first.arcRunId;
      expect(first.frontier.tasks[0]?.dialog.lastTurns).toEqual(
        dialog.lastTurns,
      );
      const prior = ["first"];
      if (choice === "join") {
        for (let i = 1; i < 40; i++) {
          prior.push(`earlier ${i}`);
          await host.recordMessage(id, userMessage(prior[i]!));
        }
      }
      await complete(first);
      const history = historyFor(host);
      const probes = await host.begin({
        principal: REPLAY_OWNER,
        message: userMessage("second"),
      });
      expect(probes).toHaveLength(2);
      const results = [];
      for (const [i, probe] of probes.entries()) {
        if (probe.kind !== "trigger") throw new Error("Expected a probe");
        await host.recordMessage(
          probe.arcRunId,
          userMessage(i === 0 ? "fresh-only" : "pinned-only"),
        );
        results.push(
          ...(await host.advanceTrigger(probe.arcRunId, {
            reports: [
              {
                outcome: "completed",
                semantic: {
                  judgments: { [probe.frontier.briefs.judgments[0]!.id]: true },
                },
              },
            ],
          })),
        );
      }
      const gate = expectSoleHandshake(results);
      expect((await history.listEntries(id)).map((row) => row.content)).toEqual(
        prior,
      );
      if (choice === "failed reentry") {
        const append = history.appendEntry.bind(history);
        vi.spyOn(history, "appendEntry")
          .mockImplementationOnce(append)
          .mockRejectedValueOnce(new Error("history unavailable"));
        await expect(
          host.resolveHandshake(gate.handshakeId, {
            runChoice: { action: "join", arcRunId: id },
          }),
        ).rejects.toThrow("history unavailable");
        expect(
          (await history.listEntries(id)).map((row) => row.content),
        ).toEqual(["first", "second"]);
        expect(await host.getRunView(id)).toMatchObject({
          lifecycle: "deflected",
        });
        return;
      }
      const result = await host.resolveHandshake(gate.handshakeId, {
        runChoice:
          choice === "join"
            ? { action: "join", arcRunId: id }
            : { action: "fresh" },
      });
      if (result.status !== "ok" || result.step.kind !== "action")
        throw new Error("Expected activation");
      const selected = result.step.arcRunId;
      const expected =
        choice === "join"
          ? [...prior, "second", "pinned-only"]
          : ["second", "fresh-only"];
      expect(selected === id).toBe(choice === "join");
      expect(
        result.step.frontier.tasks[0]?.dialog.lastTurns.map(
          (turn) => turn.message,
        ),
      ).toEqual(expected);
      expect(
        (await history.listEntries(selected)).map((row) => row.content),
      ).toEqual(expected);
      expect((await replay.listCheckpoints(selected)).at(-1)).toMatchObject({
        position: position(2, choice === "join" ? 1 : 0),
        historyLength: expected.length,
      });
      const base = choice === "join" ? prior.length : 0;
      const episode = (await replay.listSteps(selected)).filter(
        (step) =>
          step.position.reactivationCount === (choice === "join" ? 1 : 0),
      );
      expect(
        episode.filter(
          (step) =>
            step.kind === "trigger-start" || step.kind === "trigger-report",
        ),
      ).toMatchObject([
        { historyRange: { start: base, end: base + 1 } },
        { historyRange: { start: base, end: base + 2 } },
      ]);
      expect(
        compatible(await host.verifyReplay(selected, "arc:source:Main"))
          .handoff,
      ).toBe("reproduced");
      const steps = await replay.listSteps(selected);
      for (const range of [
        undefined,
        { start: base + 1, end: base + 2 },
        { start: base, end: base },
        { start: base, end: base + 1.5 },
        { start: base, end: base + 3 },
      ]) {
        const invalid = structuredClone(steps);
        const report = [...invalid]
          .reverse()
          .find((step) => step.kind === "trigger-report")!;
        Reflect.set(report, "historyRange", range);
        vi.spyOn(replay, "listSteps").mockResolvedValueOnce(invalid);
        await expect(
          host.verifyReplay(selected, "arc:source:Main"),
        ).rejects.toThrow(/history/);
      }
    } finally {
      await host.stop();
    }
  },
);

it("replay.recording refreshes history at a transition and preserves each output boundary", async () => {
  const { host, replay } = await makeReplayHost();
  try {
    await host.registerArc(
      "source",
      source(`
      let before=Str();
      $instruct("Start");
      before.$set(Dialog.lastUserMessage);
      $enter(Empty);
      function Empty(){}
      $instruct(\`\${before} then \${Dialog.lastUserMessage}\`);
    `),
    );
    const first = await beginActivatedDriver(host, dialog);
    const id = first.arcRunId;
    for (let i = 2; i <= 12; i++)
      await host.recordMessage(id, userMessage(String(i)));
    const history = historyFor(host);
    const append = replay.appendStep.bind(replay);
    vi.spyOn(replay, "appendStep").mockImplementation(async (run, step) => {
      await append(run, step);
      if (step.kind === "action-brief" && step.brief.transition)
        await history.appendEntry(run, {
          ...userMessage("13"),
          at: new Date().toISOString(),
        });
    });
    const next = await complete(first);
    expect(next.frontier.tasks[0]).toMatchObject({
      texts: ["12 then 13"],
      dialog: { cursor: { user: 13 } },
    });
    await host.recordMessage(id, userMessage("14"));
    const replayed = compatible(await host.verifyReplay(id, "arc:source:Main"));
    expect(replayed.handoff).toBe("reproduced");
    expect(
      replayed.regenerated.checkpoints.map((cp) => cp.historyLength),
    ).toEqual([1, 1, 12, 13]);
    const invalid = await replay.listCheckpoints(id);
    invalid.at(-1)!.historyLength = 11;
    vi.spyOn(replay, "listCheckpoints").mockResolvedValueOnce(invalid);
    await expect(host.verifyReplay(id, "arc:source:Main")).rejects.toThrow(
      /history/,
    );
  } finally {
    await host.stop();
  }
});

it.each(['"reset"', '["reset"]'])(
  "projects each trigger candidate and replays fan-out with %s replacing the role",
  async (replacement) => {
    const { host, replay } = await makeReplayHost();
    try {
      await host.registerArc(
        "roles",
        parse(`"arc";
    function One(){
      this.hostParams={workerRole:"reviewer"};
      this.trigger=()=>Dialog.lastUserMessage=="private";
      $instruct(\`One \${Dialog.lastUserMessage}\`,{hostParams:${replacement}});
    }
    function Two(){
      this.hostParams={workerRole:"writer",tools:["edit"]};
      let ready=Bool();
      this.trigger=()=>{
        $observe(ready,\`Check \${Dialog.lastUserMessage}\`,{hostParams:{workerRole:"reviewer"}});
        return ready;
      };
      $instruct(\`Two \${Dialog.lastUserMessage}\`,{hostParams:{workerRole:"reviewer"}});
    }`),
      );
      const [probe] = await host.begin({
        principal: REPLAY_OWNER,
        activationPolicy: "all",
        message: {
          ...userMessage("private"),
          to: { kind: "role", role: "reviewer" },
        },
      });
      if (probe?.kind !== "trigger") throw new Error("Expected probe");
      expect(probe.frontier.tasks).toMatchObject([
        {
          role: "reviewer",
          dialog: { view: "reviewer" },
          requests: [{ question: "Check private" }],
        },
      ]);
      await host.recordMessage(probe.arcRunId, userMessage("shared"));
      const actions = await host.advanceTrigger(probe.arcRunId, {
        reports: [
          {
            outcome: "completed",
            semantic: {
              observations: {
                [probe.frontier.briefs.observations[0]!.id]: {
                  status: "resolved",
                  value: true,
                },
              },
            },
          },
        ],
      });
      expect(actions).toHaveLength(2);
      for (const action of actions) {
        if (action.kind !== "action") throw new Error("Expected action");
        const arcRef = action.frontier.arcRef;
        if (!arcRef) throw new Error("Expected activated root");
        const task = action.frontier.tasks[0]!;
        if (arcRef === "arc:roles:One") {
          expect(task).toMatchObject({
            role: DEFAULT_WORKER_ROLE,
            texts: ["One shared"],
          });
          expect(task.dialog.view).toBeUndefined();
          expect(task.dialog.lastTurns.map((t) => t.message)).toEqual([
            "shared",
          ]);
        } else {
          expect(arcRef).toBe("arc:roles:Two");
          expect(task).toMatchObject({
            role: "reviewer",
            tools: ["edit"],
            texts: ["Two shared"],
          });
          expect(task.dialog.lastTurns.map((t) => t.message)).toEqual([
            "private",
            "shared",
          ]);
        }
        const steps = await replay.listSteps(action.arcRunId);
        expect(
          steps
            .filter(
              (s) => s.kind === "trigger-start" || s.kind === "trigger-report",
            )
            .map((s) => s.historyRange),
        ).toEqual([
          { start: 0, end: 1 },
          { start: 0, end: 2 },
        ]);
        const verified = compatible(
          await host.verifyReplay(action.arcRunId, arcRef),
        );
        expect(verified.handoff).toBe("reproduced");
        expect(
          verified.regenerated.triggerSteps.filter(
            (s) => s.kind === "trigger-report",
          ),
        ).toMatchObject([
          { historyRange: { start: 0, end: 2 } },
          {
            origin: "host-preferred-match",
            historyRange: { start: 0, end: 2 },
          },
        ]);
      }
    } finally {
      await host.stop();
    }
  },
);

it.each(["memory", "json"] as const)(
  "reads only new history in a live session and rebuilds after release with %s storage",
  async (kind) => {
    const dir = await mkdtemp(join(tmpdir(), "arc-live-history-"));
    const stores = replayStores(kind, dir);
    const host = await createTestArcHost(stores);
    const history = stores.historyStore;
    const list = vi.spyOn(history, "listEntries");
    const reads = vi.spyOn(history, "readEntries");
    try {
      await host.registerArc(
        "source",
        source(`
        $instruct("Start");
        $enter(Empty);
        function Empty() {}
        $instruct(\`A \${Dialog.lastUserMessage}\`);
        $instruct(\`B \${Dialog.lastUserMessage}\`);
        $instruct(\`C \${Dialog.lastUserMessage}\`);
      `),
      );
      const first = await beginActivatedDriver(host, dialog);
      const id = first.arcRunId;
      await host.recordMessage(id, userMessage("second"));
      const end2 = await history.endCursor(id);
      const second = await complete(first);
      expect(second.frontier.tasks[0]).toMatchObject({ texts: ["A second"] });
      // The empty child acknowledges a transition at the same end without rereading.
      expect(reads.mock.calls).toEqual([
        [id, null, expect.anything()],
        [id, reads.mock.calls[0]![2], end2],
      ]);
      await host.recordMessage(id, userMessage("third"));
      const end3 = await history.endCursor(id);
      vi.spyOn(history, "endCursor").mockImplementationOnce(async () => {
        await host.recordMessage(id, userMessage("fourth"));
        return end3;
      });
      const third = await complete(second);
      expect(third.frontier.tasks[0]).toMatchObject({ texts: ["B third"] });
      const fourth = await complete(third);
      expect(fourth.frontier.tasks[0]).toMatchObject({ texts: ["C fourth"] });
      const end4 = await history.endCursor(id);
      expect(reads.mock.calls.slice(2)).toEqual([
        [id, end2, end3],
        [id, end3, end4],
      ]);
      expect(second.frontier.tasks[0]!.dialog.lastTurns).toHaveLength(2);
      expect(
        (await stores.replayStore.listCheckpoints(id)).map(
          (c) => c.historyLength,
        ),
      ).toEqual([1, 1, 2, 2, 3, 4]);
      await host.releaseAction(id, fourth.frontier.frontierId);
      const restored = await beginDriver(host, id);
      expect(reads).toHaveBeenLastCalledWith(id, null, end4);
      expect(restored.frontier.tasks[0]!.dialog).toEqual(
        fourth.frontier.tasks[0]!.dialog,
      );
      expect(list).not.toHaveBeenCalled();
      expect(
        compatible(await host.verifyReplay(id, "arc:source:Main")).handoff,
      ).toBe("reproduced");
    } finally {
      await host.stop();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

it("discards a partial history read before reconstructing the action", async () => {
  const { host } = await makeReplayHost();
  try {
    await host.registerArc(
      "source",
      source('$instruct("Start"); $instruct("Next");'),
    );
    const first = await beginActivatedDriver(host, dialog);
    const id = first.arcRunId;
    const history = historyFor(host);
    await host.recordMessage(id, userMessage("second"));
    const read = history.readEntries.bind(history);
    vi.spyOn(history, "readEntries").mockImplementationOnce(
      async function* (run, start, end) {
        for await (const row of read(run, start, end)) {
          yield row;
          throw new Error("history read interrupted");
        }
      },
    );
    await expect(complete(first)).rejects.toThrow("history read interrupted");
    const restored = await beginDriver(host, id);
    expect(
      restored.frontier.tasks[0]!.dialog.lastTurns.map((t) => t.message),
    ).toEqual(["first", "second"]);
    const next = await complete(restored);
    expect(next.frontier.tasks[0]).toMatchObject({
      texts: ["Next"],
      dialog: { cursor: { user: 2 } },
    });
  } finally {
    await host.stop();
  }
});
