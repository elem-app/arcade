import { parse } from "@elem-app/arc/parser";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";

import { startArcade } from "../src/arcade.js";
import type {
  Backend,
  InboundMessage,
  OutboundMessage,
  RoutineInput,
} from "../src/index.js";
import { builtInHostModuleDeclarations } from "../src/service/host-module-declarations.js";
import { IntCtrlModule } from "../src/service/int-ctrl.js";
import {
  arcRunKey,
  FileRoutineDiagnosticsStore,
  InMemoryArcHostStore,
  InMemoryHistoryStore,
  InMemoryReplayStore,
  InMemoryWorkerHubStore,
  InMemoryWorkEventStore,
  parseArcadeConfig,
  projectDialog,
} from "../src/testing.js";
import {
  ALICE_OWNER,
  collectAsync,
  deferred,
  HOST_MODULE_DECLARATIONS,
  hostModule,
} from "./helpers.js";
import { CallLog } from "./signals.js";
import { submitActivation } from "./worker-hub-helpers.js";

const subscribe =
  'IC.$subscribe(`${IC.Cases.unsolicitedUserMessage}`, "update");';
const unsubscribe = "IC.$unsubscribe(`${IC.Cases.unsolicitedUserMessage}`);";
const source = (body: string) => `"arc";
import IC from "host:int-ctrl";
function Main() {
  this.trigger = () => true;
  this.hostParams = { contextIsolation: "node" };
  this.catchInterruption = () => judge("review update");
  ${body}
}`;
const search = source(`${subscribe} $enter(Search);
  function Search() {
    this.hostParams = { contextIsolation: "node" };
    $instruct("search");
  }`);

async function fixture(script = search, ordinary = false) {
  const dataDir = await mkdtemp(join(tmpdir(), "arcade-ic-"));
  const inputs = new CallLog<RoutineInput>();
  const pending = new Map<string, () => void>();
  const backend: Backend = {
    supportedSlotKinds: new Set(["default"]),
    createWorker: () => ({
      async run(input) {
        const gate = deferred();
        pending.set(input.routine.id, gate.resolve);
        inputs.push(input);
        await gate.promise;
        pending.delete(input.routine.id);
        const { task } = input.routine;
        if (task.kind === "semantic")
          return {
            outcome: "completed",
            semantic: {
              judgments: Object.fromEntries(
                task.requests.map((r) => [r.briefId, true]),
              ),
            },
          };
        return { outcome: "completed" };
      },
      async disposeRoutine() {},
      stop() {
        for (const finish of pending.values()) finish();
      },
    }),
  };
  const options = {
    config: parseArcadeConfig(
      JSON.stringify({
        dataDir,
        workers: { default: { backend: "test" }, fastTrigger: null },
        logging: { level: "silent" },
      }),
      "test",
    ),
    backends: { test: backend },
    arcHostStore: new InMemoryArcHostStore(),
    historyStore: new InMemoryHistoryStore(),
    workerHubStore: new InMemoryWorkerHubStore(),
    replayStore: new InMemoryReplayStore(),
    workEventStore: new InMemoryWorkEventStore(),
    routineDiagnosticsStore: new FileRoutineDiagnosticsStore(dataDir),
  };
  const arcade = await startArcade(options);
  onTestFinished(async () => {
    for (const finish of pending.values()) finish();
    await arcade.stop();
    vi.restoreAllMocks();
    await rm(dataDir, { recursive: true, force: true });
  });
  const { workerHub, arcHost } = arcade;
  if (ordinary)
    await arcHost.registerHostModule(
      "gate",
      hostModule(workerHub, HOST_MODULE_DECLARATIONS.booleanValue, () => true),
    );
  await arcHost.registerArc("test", parse(script));
  const arcRunId = await submitActivation(workerHub, "go");
  await inputs.reached(1);
  const message: InboundMessage = {
    arcRunId,
    content: "Limit the analysis to existing customers.",
    metadata: { principal: ALICE_OWNER },
  };
  const send = (
    overrides: Partial<InboundMessage> = {},
    signal?: AbortSignal,
  ) =>
    collectAsync(
      workerHub.submitInbound({ ...message, ...overrides }, { signal }),
    );
  return {
    arcade,
    options,
    inputs,
    pending,
    workerHub,
    arcHost,
    arcRunId,
    message,
    send,
  };
}

it("int-ctrl interrupts Search twice with the same ID and projects both messages into the latest catch", async () => {
  const {
    arcHost,
    workerHub,
    arcRunId,
    send,
    inputs,
    message,
    options,
    pending,
  } = await fixture();
  expect(arcHost.captureHostModuleDeclarations().get("int-ctrl")).toEqual(
    builtInHostModuleDeclarations.get("int-ctrl"),
  );
  const enqueue = vi.spyOn(workerHub, "enqueueModuleEffect");
  for (let i = 1; i <= 2; i++) {
    expect(await send()).toEqual([{ kind: "continued", arcRunId }]);
    const old = inputs[i - 1]!;
    await vi.waitFor(async () =>
      expect(await old.effects.checkSignal()).toEqual({ kind: "cancel" }),
    );
    pending.get(old.routine.id)!();
    await inputs.reached(i + 1);
    const { task, contextKey } = inputs[i]!.routine;
    expect(task.kind).toBe("semantic");
    expect(contextKey).not.toBe(inputs[0]!.routine.contextKey);
    expect(task.dialog.lastTurns.map((t) => t.message)).toEqual([
      "go",
      ...Array(i).fill(message.content),
    ]);
  }
  const history = await options.historyStore.listEntries(arcRunId);
  expect(history).toHaveLength(3);
  expect(
    projectDialog(history, { role: "other" }).lastTurns.map((t) => t.message),
  ).toEqual(["go"]);
  expect(
    enqueue.mock.calls.map(([, effect]) => effect.hostCallOutcome),
  ).toStrictEqual(
    Array(2).fill({ kind: "interruption", interruption: { id: "update" } }),
  );
  const state = await options.arcHostStore.getState(arcRunKey(arcRunId));
  const [record] = state!.hostModules.calls;
  expect(
    record!.effects.filter((e) => e.hostCallOutcome.kind === "interruption"),
  ).toEqual(
    Array(2).fill({
      hostCallId: record!.call.hostCallId,
      hostCallOutcome: { kind: "interruption", interruption: { id: "update" } },
    }),
  );
  expect(await arcHost.verifyReplay(arcRunId, "arc:test:Main")).toMatchObject({
    status: "compatible",
  });
  expect(enqueue).toHaveBeenCalledTimes(2);
  expect(await options.historyStore.listEntries(arcRunId)).toEqual(history);
});

const rejected = [expect.objectContaining({ kind: "rejected" })];

it("int-ctrl isolates owner updates and keeps present ask IDs with the resolver", async () => {
  const { workerHub, arcRunId, inputs, options, send } = await fixture();
  const other = await submitActivation(workerHub, "second", "bob");
  await inputs.reached(2);
  const messages = new CallLog<OutboundMessage>();
  workerHub.registerOutboundHandler(
    { role: "*", audience: "*", cause: "*" },
    (m) => {
      messages.push(m);
    },
  );
  const effects = inputs[0]!.effects;
  const question = effects.emit({
    situation: { cause: "question" },
    content: "Which team?",
  });
  await messages.reached(1);
  const askId = messages[0]!.metadata!.askId;
  expect(askId).toBeTruthy();
  const owner = { principal: ALICE_OWNER };
  for (const bad of [null, undefined, 0, "", "expired"]) {
    expect(await send({ metadata: { ...owner, askId: bad } })).toEqual(
      rejected,
    );
  }
  expect(
    await send({ arcRunId: other, metadata: { askId, principal: "bob" } }),
  ).toEqual(rejected);
  expect(await send({ metadata: { askId }, content: "team" })).toEqual([
    { kind: "continued", arcRunId },
  ]);
  expect(await question).toBe("team");
  expect(await send({ metadata: { ...owner, askId } })).toEqual(rejected);
  const permission = effects.requestPermission({
    toolName: "Write",
    toolCallId: "tool",
    input: {},
  });
  await messages.reached(2);
  const bound = { ...owner, askId: messages[1]!.metadata!.askId };
  expect(await send({ metadata: { ...bound, decision: "maybe" } })).toEqual(
    rejected,
  );
  expect(
    await send({
      content: "Denied by owner",
      metadata: { ...bound, decision: "deny" },
    }),
  ).toEqual([{ kind: "continued", arcRunId }]);
  expect(await permission).toEqual({
    decision: "deny",
    message: "Denied by owner",
  });
  expect(await send({ audience: { name: "reviewer" } })).toEqual(rejected);
  expect(await send({ metadata: {} })).toEqual(rejected);
  expect(await send({ metadata: { principal: "bob" } })).toEqual(rejected);
  expect(await send({ arcRunId: other })).toEqual(rejected);
  expect(await options.historyStore.listEntries(other)).toHaveLength(1);
  expect(
    (await options.historyStore.listEntries(arcRunId)).map((e) => e.content),
  ).toEqual(["go", "Which team?", "team", messages[1]!.content]);
  expect(await send({ metadata: { ...owner, role: "other" } })).toEqual([
    { kind: "continued", arcRunId },
  ]);
  await inputs.reached(3);
  expect(inputs[2]!.routine.arcRunId).toBe(arcRunId);
  expect((await options.historyStore.listEntries(arcRunId)).at(-1)?.to).toEqual(
    { kind: "role", role: inputs[0]!.routine.role },
  );
});

it("int-ctrl admits updates only between subscribe and unsubscribe across ordinary module calls", async () => {
  const script = source(`$instruct("before"); ${subscribe}
    if (Gate.value()) { $instruct("during"); }
    ${unsubscribe} $instruct("after");`).replace(
    '"arc";',
    '"arc"; import Gate from "host:gate";',
  );
  const { inputs, send, pending, arcRunId, workerHub, options } = await fixture(
    script,
    true,
  );
  expect("registerInboundHandler" in workerHub).toBe(false);
  expect("deliverInboundEffect" in workerHub).toBe(false);
  expect(await send()).toEqual(rejected);
  pending.get(inputs[0]!.routine.id)!();
  await inputs.reached(2);
  const update = send();
  expect(await update).toEqual([{ kind: "continued", arcRunId }]);
  pending.get(inputs[1]!.routine.id)!();
  await inputs.reached(3);
  expect(inputs[2]!.routine.task.kind).toBe("semantic");
  pending.get(inputs[2]!.routine.id)!();
  await inputs.reached(4);
  pending.get(inputs[3]!.routine.id)!();
  await inputs.reached(5);
  expect(inputs[4]!.routine.task).toMatchObject({ texts: ["after"] });
  expect(await send()).toEqual(rejected);
  expect(await options.historyStore.listEntries(arcRunId)).toHaveLength(2);
});

it("int-ctrl preserves a restored subscription without reissuing an interruption", async () => {
  const { arcade, options, inputs, message, arcRunId, send } = await fixture(
    source(`
      $enter(Search);
      $enter(Review);
      function Search() {
        this.hostParams = { workerRole: "search" };
        ${subscribe}
        $enter(Withdraw);
        ${unsubscribe}
        function Withdraw() {
          this.hostParams = { workerRole: "review" };
          ${unsubscribe}
        }
      }
      function Review() {
        this.hostParams = { workerRole: "review" };
        ${subscribe}
        $instruct("wait");
      }`),
  );
  expect(await send()).toEqual([{ kind: "continued", arcRunId }]);
  await inputs.reached(2);
  expect(inputs[1]!.routine.task.kind).toBe("semantic");
  await arcade.stop();
  const restored = await startArcade(options);
  onTestFinished(() => restored.stop());
  const enqueue = vi.spyOn(restored.workerHub, "enqueueModuleEffect");
  expect(await restored.workerHub.resume(arcRunId)).toMatchObject({
    outcome: "resumed",
  });
  await inputs.reached(3);
  expect(enqueue).not.toHaveBeenCalled();
  expect(await collectAsync(restored.workerHub.submitInbound(message))).toEqual(
    [{ kind: "continued", arcRunId }],
  );
  expect(enqueue).toHaveBeenCalledTimes(1);
  const history = await options.historyStore.listEntries(arcRunId);
  expect(history.slice(1).map((turn) => turn.to)).toEqual([
    { kind: "role", role: "review" },
    { kind: "role", role: "review" },
  ]);
});

it("int-ctrl rejects paused input and accepts a fresh update after resume", async () => {
  const { workerHub, inputs, pending, arcRunId, send, options } = await fixture(
    source(`${subscribe} $instruct("first"); $instruct("second");`),
  );
  await workerHub.requestPause(arcRunId);
  pending.get(inputs[0]!.routine.id)!();
  await vi.waitFor(async () =>
    expect(await workerHub.getExecutionControlView(arcRunId)).toMatchObject({
      status: "paused",
    }),
  );
  const enqueue = vi.spyOn(workerHub, "enqueueModuleEffect");
  expect(await send()).toEqual(rejected);
  expect(await options.historyStore.listEntries(arcRunId)).toHaveLength(1);
  expect(await workerHub.getExecutionControlView(arcRunId)).toMatchObject({
    status: "paused",
  });
  await workerHub.resume(arcRunId);
  await inputs.reached(2);
  expect(enqueue).not.toHaveBeenCalled();
  expect(await send()).toEqual([{ kind: "continued", arcRunId }]);
  expect(enqueue).toHaveBeenCalledTimes(1);
});

it("int-ctrl validates a whole batch before publishing a unique subscription", async () => {
  const { arcHost, workerHub, arcRunId, message } = await fixture(
    source('$instruct("work");'),
  );
  const ic = new IntCtrlModule(arcHost, workerHub);
  const submit = ic.module.submit!;
  const enqueue = vi
    .spyOn(workerHub, "enqueueModuleEffect")
    .mockImplementation(() => {});
  const original = new AbortController();
  const execution = { arcRunId, signal: original.signal };
  const sender = new AbortController();
  const admit = () => ic.admitInbound(message, "submission", sender.signal);
  const registration = (
    hostCallId: string,
    role = "Search",
  ): Parameters<typeof submit>[0][number] => ({
    call: {
      hostCallId,
      sourceRef: "node:test:Main",
      module: "int-ctrl",
      target: [],
      operation: "subscribe",
      arguments: [
        [
          {
            kind: "hostVar",
            module: "int-ctrl",
            path: ["Cases", "unsolicitedUserMessage"],
          },
        ],
        "update",
      ],
      hostParams: undefined,
    },
    context: { arcRunId },
    effects: [],
    worker: { role, contextKey: role },
  });
  const first = registration("first");
  const other = registration("other", "Review");
  const invalid = registration("wrong");
  invalid.call.arguments[0] = [
    { kind: "hostVar", module: "int-ctrl", path: ["Cases", "other"] },
  ];
  const mixed = registration("mixed");
  mixed.call.arguments[0] = [
    "prefix",
    {
      kind: "hostVar",
      module: "int-ctrl",
      path: ["Cases", "unsolicitedUserMessage"],
    },
  ];
  for (const [bad, reason] of [
    [registration("second"), /already/],
    [other, /already/],
    [invalid, /unsolicitedUserMessage/],
    [mixed, /unsolicitedUserMessage/],
    [{ ...other, context: {} }, /action run/],
  ] as const) {
    await expect(submit([first, bad], execution)).rejects.toThrow(reason);
    expect(await admit()).toEqual({ kind: "pass" });
  }
  expect(enqueue).not.toHaveBeenCalled();
  await submit([first], execution);
  const settled = (item: typeof first) => ({
    ...item,
    effects: [
      {
        hostCallId: item.call.hostCallId,
        hostCallOutcome: { kind: "resolution" as const },
      },
    ],
  });
  const remove = (role: string) => {
    const item = registration("remove-" + role, role);
    item.call.operation = "unsubscribe";
    item.call.arguments.pop();
    return item;
  };
  enqueue.mockClear();
  await submit([settled(first), settled(remove("Review"))], execution);
  await expect(submit([other], execution)).rejects.toThrow(/already/);
  expect(enqueue).not.toHaveBeenCalled();
  expect(await admit()).toEqual({ kind: "handled" });
  expect(enqueue.mock.calls[0]![1].hostCallId).toBe("first");

  const replacement = new AbortController();
  enqueue.mockClear();
  await submit(
    [first, remove("Review"), remove("Search"), other].map(settled),
    { arcRunId, signal: replacement.signal },
  );
  original.abort();
  expect(enqueue).not.toHaveBeenCalled();
  expect(await admit()).toEqual({ kind: "handled" });
  expect(enqueue.mock.calls[0]![1].hostCallId).toBe("other");
  replacement.abort();
  expect(await admit()).toEqual({ kind: "pass" });
  const emptyId = registration("last");
  emptyId.call.arguments[1] = "";
  await submit([settled(emptyId)], {
    arcRunId,
    signal: new AbortController().signal,
  });
  expect(await admit()).toEqual({ kind: "handled" });
  expect(enqueue.mock.calls.at(-1)![1].hostCallOutcome).toStrictEqual({
    kind: "interruption",
    interruption: { id: "" },
  });
  await ic.module.releaseRun!(arcRunId);
  expect(await admit()).toEqual({ kind: "pass" });
});

it("int-ctrl rejects a withdrawal during sender validation without writing", async () => {
  const { arcHost, arcRunId, send, inputs, pending, options } = await fixture(
    source(
      `${subscribe} $instruct("during"); ${unsubscribe} $instruct("after");`,
    ),
  );
  const checking = deferred(),
    proceed = deferred();
  const get = arcHost.getRunView.bind(arcHost);
  vi.spyOn(arcHost, "getRunView").mockImplementationOnce(async (id) => {
    const run = await get(id);
    checking.resolve();
    await proceed.promise;
    return run;
  });
  const result = send();
  await checking.promise;
  pending.get(inputs[0]!.routine.id)!();
  await inputs.reached(2);
  proceed.resolve();
  expect(await result).toEqual(rejected);
  expect(await options.historyStore.listEntries(arcRunId)).toHaveLength(1);
});

it("int-ctrl propagates a failed append and respects cancellation at the write boundary", async () => {
  const { arcHost, workerHub, arcRunId, options, send } = await fixture();
  const enqueue = vi.spyOn(workerHub, "enqueueModuleEffect");
  const write = arcHost.recordMessage.bind(arcHost);
  const writes = vi
    .spyOn(arcHost, "recordMessage")
    .mockRejectedValueOnce(new Error("history unavailable"));
  await expect(send()).rejects.toThrow("history unavailable");
  const early = new AbortController();
  const get = arcHost.getRunView.bind(arcHost);
  vi.spyOn(arcHost, "getRunView").mockImplementationOnce((id) => {
    early.abort();
    return get(id);
  });
  expect(await send({}, early.signal)).toEqual([]);
  expect(writes).toHaveBeenCalledTimes(1);
  expect(enqueue).not.toHaveBeenCalled();
  expect(await options.historyStore.listEntries(arcRunId)).toHaveLength(1);
  const late = new AbortController();
  writes.mockImplementationOnce((...args) => {
    late.abort();
    return write(...args);
  });
  const result = await send({}, late.signal);
  expect(result).toEqual([{ kind: "continued", arcRunId }]);
  expect(enqueue).toHaveBeenCalledTimes(1);
  expect(await options.historyStore.listEntries(arcRunId)).toHaveLength(2);
});

function holdWrite(arcHost: Awaited<ReturnType<typeof fixture>>["arcHost"]) {
  const writing = deferred(),
    proceed = deferred();
  const write = arcHost.recordMessage.bind(arcHost);
  vi.spyOn(arcHost, "recordMessage").mockImplementationOnce(async (...args) => {
    writing.resolve();
    await proceed.promise;
    return write(...args);
  });
  return { writing, proceed };
}

it("int-ctrl keeps a message when the run completes during its write", async () => {
  const { arcHost, inputs, pending, arcRunId, send, options } = await fixture();
  const { writing, proceed } = holdWrite(arcHost);
  const update = send();
  await writing.promise;
  pending.get(inputs[0]!.routine.id)!();
  await vi.waitFor(async () =>
    expect(await arcHost.getRunView(arcRunId)).toMatchObject({
      stage: "actioning",
      lifecycle: "completed",
    }),
  );
  proceed.resolve();
  expect(await update).toEqual([{ kind: "continued", arcRunId }]);
  expect(await send()).toEqual(rejected);
  expect(inputs).toHaveLength(1);
  expect(await options.historyStore.listEntries(arcRunId)).toHaveLength(2);
  const state = await options.arcHostStore.getState(arcRunKey(arcRunId));
  expect(
    state!.hostModules.calls[0]!.effects.map((e) => e.hostCallOutcome.kind),
  ).toEqual(["resolution"]);
});

it("int-ctrl fails action setup for a second subscription to the same case", async () => {
  const { arcHost, arcRunId, inputs, pending, send } = await fixture(
    source(`${subscribe} $instruct("during"); ${subscribe}`),
  );
  pending.get(inputs[0]!.routine.id)!();
  await vi.waitFor(async () =>
    expect(await arcHost.getRunView(arcRunId)).toMatchObject({
      stage: "actioning",
      lifecycle: "poisoned",
    }),
  );
  expect(await send()).toEqual(rejected);
});

it("int-ctrl acknowledges an update while a concurrent pause defers advancement", async () => {
  const { arcHost, workerHub, inputs, pending, arcRunId, send, options } =
    await fixture(
      source(`${subscribe} $instruct("first"); $instruct("second");`),
    );
  const { writing, proceed } = holdWrite(arcHost);
  const update = send();
  await writing.promise;
  await workerHub.requestPause(arcRunId);
  pending.get(inputs[0]!.routine.id)!();
  await vi.waitFor(async () =>
    expect(await workerHub.getExecutionControlView(arcRunId)).toMatchObject({
      status: "paused",
    }),
  );
  proceed.resolve();
  expect(await update).toEqual([{ kind: "continued", arcRunId }]);
  expect(await workerHub.getExecutionControlView(arcRunId)).toMatchObject({
    status: "paused",
  });
  expect(inputs).toHaveLength(1);
  await workerHub.resume(arcRunId);
  await vi.waitFor(() =>
    expect(inputs.some((i) => i.routine.task.kind === "semantic")).toBe(true),
  );
  expect(await options.historyStore.listEntries(arcRunId)).toHaveLength(2);
});
