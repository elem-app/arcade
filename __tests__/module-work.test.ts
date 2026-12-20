import { parse } from "@elem-app/arc/parser";
import { describe, expect, it, vi } from "vitest";

import { timeDeclaration } from "../src/service/host-module-declarations.js";
import { ModuleExecution } from "../src/service/module-execution.js";
import { InMemoryArcHostStore } from "../src/storage/in-memory.js";
import { probeRetention, workerContextKeyForOwner } from "../src/testing.js";
import type { Worker } from "../src/types/backend.js";
import type { CommandInput, CommandResult } from "../src/types/command.js";
import type {
  HostModule,
  HostModuleState,
  HostModuleWork,
} from "../src/types/host-module.js";
import type { RoutineInput } from "../src/types/routine.js";
import {
  collectAsync,
  createCapturingLogger,
  makeWorkerHub,
} from "./helpers.js";
import { CallLog, untilOwnership } from "./signals.js";
import { createTestArcHost, userMessage } from "./work-event-fixtures.js";

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
const result: CommandResult = {
  exitCode: 0,
  signal: null,
  stdout: "done",
  stderr: "",
};

async function fixture(worker: Worker) {
  const { logger, records } = createCapturingLogger();
  const host = await createTestArcHost({ store: new InMemoryArcHostStore() });
  const setup = makeWorkerHub({
    arcHost: host,
    logger,
    backends: {
      commands: {
        supportedSlotKinds: new Set(["default", "role"]),
        createWorker: () => worker,
      },
    },
    workerSlots: { default: "commands" },
    fastTriggerBackend: null,
  });
  await setup.startup;
  return { host, ...setup, records };
}

async function isolated(worker: Worker) {
  const f = await fixture(worker);
  vi.spyOn(f.host, "getModuleWorkContext").mockImplementation(
    (_run, _call, role, contextKey, signal) => {
      signal.throwIfAborted();
      return {
        role,
        contextKey,
        workspacePath: process.cwd(),
        workspaceBundle: {},
      };
    },
  );
  return f;
}
const work: HostModuleWork = {
  hostCallId: "call",
  role: "researcher",
  contextKey: "context",
  executable: "fixture",
};
const inert = {
  run: async () => ({ outcome: "completed" as const }),
  disposeRoutine: async () => {},
};

it.each(["replace source", "release execution"] as const)(
  "preserves trigger admission ownership while preparing context: %s",
  async (interference) => {
    const store = new InMemoryArcHostStore();
    const host = await createTestArcHost({ store });
    const loading = gate(),
      proceed = gate();
    let context: ReturnType<typeof host.getModuleWorkContext> | undefined;
    const submit = vi.fn<NonNullable<HostModule["submit"]>>(
      async (calls, options) => {
        const { call, worker } = calls[0]!;
        context = host.getModuleWorkContext(
          options.arcRunId,
          call.hostCallId,
          worker.role,
          worker.contextKey,
          options.signal,
        );
        return calls.map(({ call }) => ({ hostCallId: call.hostCallId }));
      },
    );
    await host.registerHostModule("gate", {
      declaration: timeDeclaration,
      submit,
    });
    const document = parse(
      '"arc"; import Gate from "host:gate"; function Main() { this.trigger = () => Gate.nowMillis() > 0; $instruct("after"); }',
    );
    await host.registerArc("captured", document, {
      workspaceScope: "run",
      contextIsolation: "role",
      bundle: { assets: process.cwd() },
    });
    const getRecord = store.getArcDocumentRecord.bind(store);
    vi.spyOn(store, "getArcDocumentRecord").mockImplementationOnce(
      async (id) => {
        loading.resolve();
        await proceed.promise;
        return getRecord(id);
      },
    );
    const pending = host.begin({
      principal: "owner",
      message: userMessage("start"),
    });
    // Observe either supported outcome without leaving cancellation unhandled.
    const outcome = pending.then(
      () => "completed",
      () => "cancelled",
    );
    try {
      await loading.promise;
      if (interference === "replace source")
        await host.registerArc(
          "captured",
          document,
          {
            workspaceScope: "run",
            contextIsolation: "role",
            bundle: {},
          },
          { replace: true },
        );
      else host.beginStop();
      proceed.resolve();
      const settled = await outcome;
      if (interference === "replace source") {
        expect(settled).toBe("completed");
        expect(submit).toHaveBeenCalledOnce();
        expect(context?.workspaceBundle).toEqual({ assets: process.cwd() });
      } else {
        expect(submit).not.toHaveBeenCalled();
        expect(context).toBeUndefined();
      }
    } finally {
      proceed.resolve();
      await outcome;
      await host.stop();
    }
  },
);

it("prevents module work admission when execution releases during commit", async () => {
  const { logger } = createCapturingLogger();
  const committing = gate(),
    proceed = gate();
  const submit = vi.fn(async () => []);
  const execution = new ModuleExecution(
    "run",
    true,
    new Map([["gate", { declaration: timeDeclaration, submit }]]),
    logger,
  );
  const state: HostModuleState = {
    calls: [
      {
        call: {
          hostCallId: "call",
          module: "gate",
          sourceRef: "node:test:Main",
          target: [],
          operation: "$sleep",
          arguments: [0],
          hostParams: {},
        },
        context: { arcRunId: "run" },
        runtimeCallId: "host-call:[arc:test:Main]:[node:test:Main]:body/0",
        enterCount: 1,
        acknowledged: false,
        effects: [],
      },
    ],
  };
  const pending = execution.submit(
    state,
    [],
    { arcRunId: "run" },
    [],
    async () => {
      committing.resolve();
      await proceed.promise;
    },
    async () => ({
      role: "researcher",
      contextKey: "key",
      workspacePath: process.cwd(),
      workspaceBundle: {},
    }),
  );
  const rejected = expect(pending).rejects.toThrow();
  try {
    await committing.promise;
    await execution.release();
    proceed.resolve();
    await rejected;
    expect(submit).not.toHaveBeenCalled();
    expect(() =>
      execution.workContext(
        "call",
        "researcher",
        "key",
        execution.controller.signal,
      ),
    ).toThrow();
  } finally {
    proceed.resolve();
    await execution.release();
  }
});

describe("Host module worker commands", () => {
  it("orders a module command between routines sharing the host-issued context", async () => {
    const first = gate(),
      command = gate(),
      last = gate();
    const order: string[] = [];
    const inputs = new CallLog<RoutineInput>();
    const receivedEntered = gate();
    let received: CommandInput | undefined;
    const f = await fixture({
      ...inert,
      run: async (input) => {
        inputs.push(input);
        const n = inputs.length;
        order.push(`routine:${n}`);
        await (n === 1 ? first : last).promise;
        return { outcome: "completed" };
      },
      command: async (input) => {
        received = input;
        receivedEntered.resolve();
        order.push("command");
        await command.promise;
        return result;
      },
    });
    let issued!: {
      work: HostModuleWork;
      arcRunId: string;
      signal: AbortSignal;
    };
    await f.host.registerHostModule("gate", {
      declaration: timeDeclaration,
      submit: async (calls, options) => {
        const item = calls[0]!;
        issued = {
          work: {
            ...item.worker,
            hostCallId: item.call.hostCallId,
            executable: "fixture",
          },
          ...options,
        };
        for (const { call } of calls)
          f.workerHub.enqueueModuleEffect(
            options.arcRunId,
            {
              hostCallId: call.hostCallId,
              hostCallOutcome: { kind: "resolution", value: 1 },
            },
            options.signal,
          );
        return calls.map(({ call }) => ({ hostCallId: call.hostCallId }));
      },
    });
    await f.host.registerArc(
      "work",
      parse(
        '"arc"; import Gate from "host:gate"; function Main() { this.trigger = () => true; this.hostParams = {workerRole: "researcher"}; if (Gate.nowMillis() > 0) { $instruct("first"); $instruct("second"); } }',
      ),
    );
    try {
      await collectAsync(
        f.workerHub.submitInbound({
          content: "go",
          metadata: { principal: "owner" },
        }),
      );
      await inputs.reached(1);
      for (const invalid of [
        { ...issued.work, role: "forged" },
        { ...issued.work, contextKey: "forged" },
        { ...issued.work, hostCallId: "unknown" },
      ])
        await expect(
          f.workerHub.dispatchModuleWork(
            issued.arcRunId,
            invalid,
            issued.signal,
          ),
        ).rejects.toThrow("ownership");
      await expect(
        f.workerHub.dispatchModuleWork(
          issued.arcRunId,
          issued.work,
          new AbortController().signal,
        ),
      ).rejects.toThrow("ownership");
      const pending = f.workerHub.dispatchModuleWork(
        issued.arcRunId,
        issued.work,
        issued.signal,
      );
      expect(order).toEqual(["routine:1"]);
      first.resolve();
      await receivedEntered.promise;
      expect(received).toBeDefined();
      expect(order).toEqual(["routine:1", "command"]);
      expect(received!.contextKey).toBe(inputs[0]!.routine.contextKey);
      expect(received!.role).toBe("researcher");
      expect(received!.hostCallId).toBe(issued.work.hostCallId);
      expect(received!.signal).not.toBe(issued.signal);
      command.resolve();
      await expect(pending).resolves.toEqual(result);
      await inputs.reached(2);
      expect(order).toEqual(["routine:1", "command", "routine:2"]);
      expect(inputs[1]!.routine.contextKey).toBe(received!.contextKey);
    } finally {
      first.resolve();
      command.resolve();
      last.resolve();
      await f.workerHub.stop();
      await f.host.stop();
    }
  });

  it.each(["action", "trigger"] as const)(
    "returns %s command values inside module submission before a separate effect",
    async (stage) => {
      let received: CommandInput | undefined;
      const f = await fixture({
        ...inert,
        command: async (input) => {
          received = input;
          return result;
        },
      });
      const ready = gate();
      let emit!: () => void;
      const entered = gate();
      const action = f.host.advanceAction.bind(f.host);
      const trigger = f.host.advanceTrigger.bind(f.host);
      const advances =
        stage === "action"
          ? vi.spyOn(f.host, "advanceAction").mockImplementation((...args) => {
              entered.resolve();
              return action(...args);
            })
          : vi.spyOn(f.host, "advanceTrigger").mockImplementation((...args) => {
              entered.resolve();
              return trigger(...args);
            });
      await f.host.registerHostModule("gate", {
        declaration: timeDeclaration,
        submit: async (calls, options) => {
          const { call, worker } = calls[0]!;
          expect(
            await f.workerHub.dispatchModuleWork(
              options.arcRunId,
              { ...worker, hostCallId: call.hostCallId, executable: "fixture" },
              options.signal,
            ),
          ).toEqual(result);
          ready.resolve();
          emit = () =>
            f.workerHub.enqueueModuleEffect(
              options.arcRunId,
              {
                hostCallId: call.hostCallId,
                hostCallOutcome: {
                  kind: "resolution",
                  ...(stage === "trigger" ? { value: 1 } : {}),
                },
              },
              options.signal,
            );
          return [{ hostCallId: call.hostCallId }];
        },
      });
      await f.host.registerArc(
        "work",
        parse(
          `"arc"; import Gate from "host:gate"; function Main() { this.trigger = () => ${stage === "trigger" ? "Gate.nowMillis() > 0" : "true"}; ${stage === "action" ? "Gate.$sleep(0);" : ""} $instruct("after"); }`,
        ),
      );
      try {
        const submission = collectAsync(
          f.workerHub.submitInbound({
            content: "go",
            metadata: { principal: "owner" },
          }),
        );
        await ready.promise;
        expect(received).toBeDefined();
        expect(advances).not.toHaveBeenCalled();
        emit();
        await Promise.all([submission, entered.promise]);
        expect(advances.mock.calls.length).toBeGreaterThan(0);
      } finally {
        await f.workerHub.stop();
        await f.host.stop();
      }
    },
  );

  it("holds cancelled command exclusion until backend cleanup while other contexts run", async () => {
    const cleanup = gate();
    const entered = new CallLog<CommandInput>();
    const f = await isolated({
      ...inert,
      command: async (input) => {
        entered.push(input);
        if (entered.length === 1) await cleanup.promise;
        return result;
      },
    });
    const source = new AbortController();
    try {
      const a = f.workerHub.dispatchModuleWork("run", work, source.signal);
      const rejected = expect(a).rejects.toThrow("cancelled");
      await entered.reached(1);
      const b = f.workerHub.dispatchModuleWork(
        "run",
        work,
        new AbortController().signal,
      );
      source.abort();
      await rejected;
      expect(entered[0]!.signal.aborted).toBe(true);
      await f.workerHub.dispatchModuleWork(
        "run",
        { ...work, contextKey: "other" },
        new AbortController().signal,
      );
      expect(entered).toHaveLength(2);
      cleanup.resolve();
      await b;
      expect(entered).toHaveLength(3);
    } finally {
      cleanup.resolve();
      await f.workerHub.stop();
      await f.host.stop();
    }
  });

  it("skips a cancelled queued command", async () => {
    const release = gate();
    const entered = new CallLog<string>();
    const f = await isolated({
      ...inert,
      command: async (input) => {
        entered.push(input.executable);
        if (input.executable === "first") await release.promise;
        return result;
      },
    });
    try {
      const a = f.workerHub.dispatchModuleWork(
        "run",
        { ...work, executable: "first" },
        new AbortController().signal,
      );
      await entered.reached(1);
      const cancel = new AbortController();
      const b = f.workerHub.dispatchModuleWork(
        "run",
        { ...work, executable: "skipped" },
        cancel.signal,
      );
      const rejected = expect(b).rejects.toThrow("cancelled");
      cancel.abort();
      await rejected;
      const c = f.workerHub.dispatchModuleWork(
        "run",
        work,
        new AbortController().signal,
      );
      release.resolve();
      await Promise.all([a, c]);
      expect(entered).toEqual(["first", "fixture"]);
    } finally {
      release.resolve();
      await f.workerHub.stop();
      await f.host.stop();
    }
  });

  it("drains running commands on hub stop without releasing the caller-owned signal", async () => {
    const release = gate();
    const signalEntered = gate();
    const exited = vi.fn();
    let signal: AbortSignal | undefined;
    const f = await isolated({
      ...inert,
      command: async (input) => {
        signal = input.signal;
        signalEntered.resolve();
        await release.promise;
        exited();
        return result;
      },
    });
    const source = new AbortController();
    const pending = f.workerHub.dispatchModuleWork("run", work, source.signal);
    const rejected = expect(pending).rejects.toThrow("cancelled");
    await signalEntered.promise;
    expect(signal).toBeDefined();
    let stopped = false;
    const stop = f.workerHub.stop().then(() => {
      expect(exited).toHaveBeenCalledOnce();
      stopped = true;
    });
    try {
      await rejected;
      expect(signal!.aborted).toBe(true);
      expect(source.signal.aborted).toBe(false);
      expect(stopped).toBe(false);
      release.resolve();
      await stop;
    } finally {
      release.resolve();
      await stop;
      await f.host.stop();
    }
  });

  it("rejects absent command capability without a local execution fallback", async () => {
    const f = await isolated(inert);
    try {
      await expect(
        f.workerHub.dispatchModuleWork(
          "run",
          work,
          new AbortController().signal,
        ),
      ).rejects.toThrow("does not support");
    } finally {
      await f.workerHub.stop();
      await f.host.stop();
    }
  });
});

it("preserves a registered context key on immediate pause resume", async () => {
  const end = gate();
  const inputs = new CallLog<RoutineInput>();
  const f = await fixture({
    ...inert,
    run: async (input) => {
      inputs.push(input);
      await end.promise;
      return { outcome: "completed" };
    },
  });
  await f.host.registerArc(
    "pause",
    parse(
      '"arc"; function Main() {this.trigger = () => true; $instruct("work");}',
    ),
  );
  let key = "";
  const begin = f.host.begin.bind(f.host);
  vi.spyOn(f.host, "begin").mockImplementation(async (input) => {
    const steps = await begin(input);
    for (const step of steps)
      if (step.kind === "action")
        key = Object.values(step.frontier.taskContextKeys)[0]!;
    return steps;
  });
  const put = f.routineStore.putRoutine.bind(f.routineStore);
  let pauseRequested = false;
  vi.spyOn(f.routineStore, "putRoutine").mockImplementation(async (routine) => {
    await put(routine);
    if (!pauseRequested && routine.status === "running") {
      pauseRequested = true;
      await f.workerHub.requestPause(routine.arcRunId);
    }
  });
  const workspace = f.host.getRunWorkspaceContext.bind(f.host);
  vi.spyOn(f.host, "getRunWorkspaceContext").mockImplementation(async (id) => ({
    ...(await workspace(id)),
    reactivationCount: 999,
  }));
  let resumed: Promise<unknown> | undefined;
  f.workerHub.registerWorkEventHandler((event) => {
    if (event.kind === "control:paused" && !resumed)
      resumed = f.workerHub.resume(event.arcRunId);
  });
  try {
    const submission = collectAsync(
      f.workerHub.submitInbound({
        content: "go",
        metadata: { principal: "owner" },
      }),
    );
    await inputs.reached(1);
    expect(inputs[0]!.routine.contextKey).toBe(key);
    end.resolve();
    await resumed;
    await submission;
  } finally {
    end.resolve();
    await f.workerHub.stop();
    await f.host.stop();
  }
});

it("shares a trigger role batch key and captures the multi-root workspace before publication", async () => {
  const host = await createTestArcHost({ store: new InMemoryArcHostStore() });
  let issued!: { role: string; contextKey: string };
  let pinned: ReturnType<typeof host.getModuleWorkContext> | undefined;
  await host.registerHostModule("gate", {
    declaration: timeDeclaration,
    submit: async (calls, options) => {
      const item = calls[0]!;
      issued = item.worker;
      pinned = host.getModuleWorkContext(
        options.arcRunId,
        item.call.hostCallId,
        issued.role,
        issued.contextKey,
        options.signal,
      );
      return calls.map(({ call }) => ({ hostCallId: call.hostCallId }));
    },
  });
  await host.registerArc(
    "probe",
    parse(
      '"arc"; import Gate from "host:gate"; function Call() {this.trigger = () => Gate.nowMillis() > 0; $instruct("call");} function Semantic() {this.trigger = () => judge("matches"); $instruct("semantic");}',
    ),
  );
  try {
    const steps = await host.begin({
      principal: "owner",
      message: userMessage("start"),
    });
    const trigger = steps.find((step) => step.kind === "trigger");
    expect(trigger?.kind).toBe("trigger");
    if (trigger?.kind !== "trigger") throw new Error("Expected trigger work.");
    expect(Object.values(trigger.frontier.taskContextKeys)).toContain(
      issued.contextKey,
    );
    expect(pinned).toMatchObject({
      workspacePath: process.cwd(),
      workspaceBundle: {},
    });
    expect(await host.getRunWorkspaceContext(trigger.arcRunId)).toMatchObject({
      workspacePath: pinned!.workspacePath,
      workspaceBundle: pinned!.workspaceBundle,
    });
  } finally {
    await host.stop();
  }
});

it("detaches queued work and rejects invalid output without publishing command payloads", async () => {
  const release = gate();
  const inputs = new CallLog<CommandInput>();
  const f = await isolated({
    ...inert,
    command: async (input) => {
      inputs.push(input);
      if (inputs.length === 1) await release.promise;
      if (input.executable === "invalid")
        return { ...result, signal: "SIGTERM" };
      return { ...result, stdout: input.args?.[0] ?? "" };
    },
  });
  try {
    const first = f.workerHub.dispatchModuleWork(
      "run",
      work,
      new AbortController().signal,
    );
    await inputs.reached(1);
    const args = ["private-command-sentinel"];
    const queued = f.workerHub.dispatchModuleWork(
      "run",
      { ...work, args },
      new AbortController().signal,
    );
    args[0] = "mutated";
    release.resolve();
    await first;
    expect((await queued).stdout).toBe("private-command-sentinel");
    await expect(
      f.workerHub.dispatchModuleWork(
        "run",
        { ...work, executable: "invalid" },
        new AbortController().signal,
      ),
    ).rejects.toThrow("Invalid command result");
    await expect(
      f.workerHub.dispatchModuleWork(
        "run",
        { ...work, executable: "" },
        new AbortController().signal,
      ),
    ).rejects.toThrow("Invalid host module work");
    expect(
      JSON.stringify(await f.workerHub.listWorkEvents("run")),
    ).not.toContain("private-command-sentinel");
    expect(
      JSON.stringify(await f.historyStore.listEntries("run")),
    ).not.toContain("private-command-sentinel");
    expect(JSON.stringify(f.records)).not.toContain("private-command-sentinel");
  } finally {
    release.resolve();
    await f.workerHub.stop();
    await f.host.stop();
  }
});

it.each(["role", "node"] as const)(
  "pins %s module context across source replacement and rejects retired ownership",
  async (contextIsolation) => {
    const host = await createTestArcHost({ store: new InMemoryArcHostStore() });
    let issued!: {
      arcRunId: string;
      hostCallId: string;
      role: string;
      contextKey: string;
      signal: AbortSignal;
    };
    await host.registerHostModule("gate", {
      declaration: timeDeclaration,
      submit: async (calls, options) => {
        const item = calls[0]!;
        issued = {
          ...options,
          ...item.worker,
          hostCallId: item.call.hostCallId,
        };
        return calls.map(({ call }) => ({ hostCallId: call.hostCallId }));
      },
    });
    const document = parse(
      '"arc"; import Gate from "host:gate"; function Main() {this.trigger = () => true; this.hostParams = {workerRole: "researcher"}; Gate.$sleep(0); $instruct("after");}',
    );
    await host.registerArc("pin", document, {
      workspaceScope: "run",
      contextIsolation,
      bundle: { assets: process.cwd() },
    });
    try {
      const steps = await host.begin({
        principal: "owner",
        message: userMessage("start"),
      });
      const action = steps.find((step) => step.kind === "action");
      if (action?.kind !== "action") throw new Error("Expected action.");
      const lookup = () =>
        host.getModuleWorkContext(
          issued.arcRunId,
          issued.hostCallId,
          issued.role,
          issued.contextKey,
          issued.signal,
        );
      expect(issued.contextKey).toBe(
        workerContextKeyForOwner(
          issued.arcRunId,
          0,
          contextIsolation === "role"
            ? { kind: "role", role: "researcher" }
            : { kind: "node", role: "researcher", sourceRef: "node:pin:Main" },
        ),
      );
      const original = lookup();
      expect(await host.getRunWorkspaceContext(issued.arcRunId)).toMatchObject({
        workspacePath: original.workspacePath,
        workspaceBundle: original.workspaceBundle,
      });
      await host.registerArc(
        "pin",
        document,
        { workspaceScope: "run", contextIsolation, bundle: {} },
        { replace: true },
      );
      expect(lookup()).toEqual(original);
      expect(original.workspaceBundle).toEqual({ assets: process.cwd() });
      original.workspaceBundle = {};
      expect(lookup().workspaceBundle).toEqual({ assets: process.cwd() });
      await host.releaseAction(issued.arcRunId, action.frontier.frontierId);
      expect(lookup).toThrow();
      expect(issued.signal.aborted).toBe(true);
    } finally {
      await host.stop();
    }
  },
);

it("routes module commands to the ordinary worker while a distinct fast-trigger worker runs", async () => {
  const host = await createTestArcHost({ store: new InMemoryArcHostStore() });
  const commandGate = gate(),
    semanticGate = gate();
  const commandInputEntered = gate();
  let commandInput: CommandInput | undefined;
  const routineInputEntered = gate();
  let routineInput: RoutineInput | undefined;
  let pending: Promise<CommandResult> | undefined;
  const { workerHub } = makeWorkerHub({
    arcHost: host,
    workerSlots: { default: "ordinary" },
    fastTriggerBackend: "fast",
    backends: {
      ordinary: {
        supportedSlotKinds: new Set(["default"]),
        createWorker: () => ({
          ...inert,
          command: async (input) => {
            commandInput = input;
            commandInputEntered.resolve();
            await commandGate.promise;
            return result;
          },
        }),
      },
      fast: {
        supportedSlotKinds: new Set(["fast-trigger"]),
        createWorker: () => ({
          ...inert,
          run: async (input) => {
            routineInput = input;
            routineInputEntered.resolve();
            await semanticGate.promise;
            return { cancellation: "superseded" };
          },
        }),
      },
    },
  });
  await host.registerHostModule("gate", {
    declaration: timeDeclaration,
    submit: async (calls, options) => {
      const item = calls[0]!;
      pending = workerHub.dispatchModuleWork(
        options.arcRunId,
        {
          ...item.worker,
          hostCallId: item.call.hostCallId,
          executable: "fixture",
        },
        options.signal,
      );
      return calls.map(({ call }) => ({ hostCallId: call.hostCallId }));
    },
  });
  await host.registerArc(
    "probe",
    parse(
      '"arc"; import Gate from "host:gate"; function Call() {this.trigger = () => Gate.nowMillis() > 0; $instruct("call");} function Semantic() {this.trigger = () => judge("matches"); $instruct("semantic");}',
    ),
  );
  const submission = collectAsync(
    workerHub.submitInbound({
      content: "go",
      metadata: { principal: "owner" },
    }),
  );
  try {
    await Promise.all([
      commandInputEntered.promise,
      routineInputEntered.promise,
    ]);
    expect(commandInput && routineInput).toBeDefined();
    expect(commandInput!.contextKey).toBe(routineInput!.routine.contextKey);
    commandGate.resolve();
    await pending;
  } finally {
    commandGate.resolve();
    semanticGate.resolve();
    await workerHub.stop();
    await submission;
    await host.stop();
  }
});

it("defers each instruction's host calls until its own application across restart", async () => {
  const store = new InMemoryArcHostStore();
  const submitted: string[] = [];
  const open = async () => {
    const host = await createTestArcHost({ store });
    await host.registerHostModule("gate", {
      declaration: timeDeclaration,
      submit: async (calls) =>
        calls.map(({ call, worker }) => {
          submitted.push(worker.role);
          return { hostCallId: call.hostCallId };
        }),
    });
    return host;
  };
  const first = await open();
  const start = async () => {
    await first.registerArc(
      "checks",
      parse(`"arc"; import Gate from "host:gate";
        function Main() {
          this.trigger = () => true;
          batch(
            $instruct("Write", { hostParams: { workerRole: "writer" }, deflectWhen: () => Gate.nowMillis() > 0 }),
            $instructLoop("Review", { hostParams: { workerRole: "reviewer" }, resolveWhen: () => Gate.nowMillis() > 0 }),
          );
        }`),
    );
    const [step] = await first.begin({
      principal: "owner",
      message: userMessage("start"),
    });
    if (step?.kind !== "action") throw Error();
    expect(submitted).toEqual([]);
    return step.arcRunId;
  };
  const arcRunId = await start().finally(() => first.stop());
  const host = await open();
  try {
    const [step] = await host.begin({ arcRunId });
    if (step?.kind !== "action") throw Error();
    const [write, review] = step.frontier.briefs.instructions;
    expect(write?.postcheck?.hostCallIds).toHaveLength(1);
    expect(review?.postcheck?.hostCallIds).toHaveLength(1);
    expect(submitted).toEqual([]);
    const mixed = await host.advanceAction(arcRunId, step.frontier.frontierId, {
      reports: [],
      instructionCoverage: { [review!.id]: "applied" },
    });
    if (mixed.kind !== "action") throw Error();
    expect(submitted).toEqual(["reviewer"]);
    await host.advanceAction(arcRunId, mixed.frontier.frontierId, {
      reports: [],
      instructionCoverage: { [write!.id]: "applied" },
    });
    expect(submitted).toEqual(["reviewer", "writer"]);
  } finally {
    await host.stop();
  }
});

it.each([false, true])(
  "drains a batch module resolution after worker dispatch with unavailable=%s",
  async (unavailable) => {
    const postcheck = gate();
    const starts = new CallLog<string>();
    const checking = gate();
    const postcheckReturned = vi.fn();
    let attempts = 0;
    const f = await fixture({
      ...inert,
      run: async ({ routine }) => {
        const task = routine.task;
        if (task.kind === "instruction") {
          starts.push(task.texts.join("+"));
          return { outcome: "completed" };
        }
        attempts++;
        checking.resolve();
        await postcheck.promise;
        postcheckReturned();
        if (unavailable && attempts === 1)
          return {
            error: "unavailable",
            code: "busy",
            message: "retry later",
          };
        return {
          outcome: "completed",
          semantic: {
            judgments: Object.fromEntries(
              task.requests.map((r) => [r.briefId, true]),
            ),
          },
        };
      },
    });
    let deliver!: () => void;
    await f.host.registerHostModule("gate", {
      declaration: timeDeclaration,
      submit: async (calls, options) => {
        deliver = () =>
          f.workerHub.enqueueModuleEffect(
            options.arcRunId,
            {
              hostCallId: calls[0]!.call.hostCallId,
              hostCallOutcome: { kind: "resolution", value: 1 },
            },
            options.signal,
          );
        return calls.map(({ call }) => ({ hostCallId: call.hostCallId }));
      },
    });
    await f.host.registerArc(
      "batch",
      parse(`"arc";import Gate from "host:gate";function Main(){this.trigger=()=>true;
 batch($instructLoop("Check",{hostParams:{workerRole:"researcher"},resolveWhen:()=>Gate.nowMillis()>0}),$instructLoop("Write",{hostParams:{workerRole:"writer"},resolveWhen:"Done?"}));$instruct("Publish");}`),
    );
    const advance = vi.spyOn(f.host, "advanceAction");
    try {
      await collectAsync(
        f.workerHub.submitInbound({
          content: "go",
          metadata: { principal: "owner" },
        }),
      );
      await checking.promise;
      expect(attempts).toBe(1);
      deliver();
      await untilOwnership(
        () => probeRetention(f.workerHub).transient.runDrains,
        0,
        "module delivery processed",
      );
      expect(advance).toHaveBeenCalledTimes(1);
      postcheck.resolve();
      await starts.until(() => starts.includes("Publish"), "starts");
      expect(
        advance.mock.calls
          .slice(0, 3)
          .map(([, , input]) => ("hostCallId" in input ? "module" : "workers")),
      ).toEqual(
        unavailable
          ? ["workers", "module", "workers"]
          : ["workers", "workers", "module"],
      );
      expect(postcheckReturned.mock.invocationCallOrder[0]).toBeLessThan(
        advance.mock.invocationCallOrder[1]!,
      );
      expect(starts.filter((s) => s === "Check")).toHaveLength(1);
    } finally {
      postcheck.resolve();
      await f.workerHub.stop();
      await f.host.stop();
    }
  },
);
