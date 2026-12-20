import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  createWorkerSlotSchema,
  defineBackend,
  type Backend,
  type RawWorkersConfig,
  type RoutineInput,
  type Worker,
  type WorkerSlot,
} from "../src/index.js";
import {
  FileRoutineDiagnosticsStore,
  WorkerHubService,
  type ArcHostService,
} from "../src/testing.js";
import { expectedTaskContextKey } from "./backend-helpers.js";
import {
  createCapturingLogger,
  deferred,
  makeArcHost,
  makeArcHostWithSource,
  WATCH_SOURCE,
} from "./helpers.js";
import { executionControlFor, workEventsFor } from "./work-event-fixtures.js";
import { settleFirstRoutine, submitActivation } from "./worker-hub-helpers.js";

describe("backend registry", () => {
  it("creates distinct workers for two role slots selecting one backend", async () => {
    const workerHub = await createWorkerHub();
    const slots: WorkerSlot[] = [];
    const workers: Worker[] = [];
    workerHub.addBackend(
      "custom-agent",
      backend(["role"], (_host, slot) => {
        slots.push(slot);
        const worker = completedWorker();
        workers.push(worker);
        return worker;
      }),
    );

    await workerHub.start({
      workers: {
        roles: {
          designer: { backend: "custom-agent" },
          reviewer: { backend: "custom-agent" },
        },
      },
    });

    expect(slots).toEqual([
      { backend: "custom-agent", kind: "role", role: "designer" },
      { backend: "custom-agent", kind: "role", role: "reviewer" },
    ]);
    expect(workers[0]).not.toBe(workers[1]);
  });

  it("passes default and fast-trigger slot kinds without synthetic roles", async () => {
    const workerHub = await createWorkerHub();
    const slots: WorkerSlot[] = [];
    workerHub.addBackend(
      "custom-agent",
      backend(["default", "fast-trigger"], (_host, slot) => {
        slots.push(slot);
        return completedWorker();
      }),
    );

    await workerHub.start({
      workers: {
        default: { backend: "custom-agent" },
        fastTrigger: { backend: "custom-agent" },
      },
    });

    expect(slots).toEqual([
      { backend: "custom-agent", kind: "default" },
      { backend: "custom-agent", kind: "fast-trigger" },
    ]);
    expect(slots.every((slot) => !("role" in slot))).toBe(true);
  });

  it("rejects an unsupported worker slot kind before creating workers", async () => {
    const workerHub = await createWorkerHub();
    const createWorker = vi.fn(() => completedWorker());
    workerHub.addBackend("custom-agent", backend(["role"], createWorker));

    expect(() =>
      workerHub.start({
        workers: {
          roles: { designer: { backend: "custom-agent" } },
          fastTrigger: { backend: "custom-agent" },
        },
      }),
    ).toThrow("does not support fast-trigger worker slots");
    expect(createWorker).not.toHaveBeenCalled();
  });

  it("stops created workers in reverse order after worker construction fails", async () => {
    const workerHub = await createWorkerHub();
    const stopped: string[] = [];
    workerHub.addBackend(
      "custom-agent",
      backend(["role"], (_host, slot) => {
        if (slot.kind !== "role") throw new Error("expected role slot");
        if (slot.role === "third") throw new Error("construction failed");
        return {
          disposeRoutine: async () => {},
          run: async () => ({ outcome: "completed" }),
          stop: async () => {
            stopped.push(slot.role);
          },
        };
      }),
    );

    await expect(
      workerHub.start({
        workers: {
          roles: {
            first: { backend: "custom-agent" },
            second: { backend: "custom-agent" },
            third: { backend: "custom-agent" },
          },
        },
      }),
    ).rejects.toThrow("construction failed");
    expect(stopped).toEqual(["second", "first"]);
  });

  it("continues startup rollback after a worker stop failure", async () => {
    const workerHub = await createWorkerHub();
    const stopped: string[] = [];
    workerHub.addBackend(
      "custom-agent",
      backend(["role"], (_host, slot) => {
        if (slot.kind !== "role") throw new Error("expected role slot");
        if (slot.role === "third") throw new Error("construction failed");
        return {
          disposeRoutine: async () => {},
          run: async () => ({ outcome: "completed" }),
          stop: async () => {
            stopped.push(slot.role);
            if (slot.role === "second") throw new Error("stop failed");
          },
        };
      }),
    );

    await expect(
      workerHub.start({
        workers: {
          roles: {
            first: { backend: "custom-agent" },
            second: { backend: "custom-agent" },
            third: { backend: "custom-agent" },
          },
        },
      }),
    ).rejects.toThrow("construction failed");
    expect(stopped).toEqual(["second", "first"]);
  });

  it("stops every worker in reverse order when normal shutdown aggregates a stop failure", async () => {
    const workerHub = await createWorkerHub();
    const stopped: string[] = [];
    workerHub.addBackend(
      "custom-agent",
      backend(["role"], (_host, slot) => ({
        disposeRoutine: async () => {},
        run: async () => ({ outcome: "completed" }),
        stop: async () => {
          if (slot.kind !== "role") throw new Error("expected role slot");
          stopped.push(slot.role);
          if (slot.role === "second") throw new Error("stop failed");
        },
      })),
    );
    await workerHub.start({
      workers: {
        roles: {
          first: { backend: "custom-agent" },
          second: { backend: "custom-agent" },
          third: { backend: "custom-agent" },
        },
      },
    });

    await expect(workerHub.stop()).rejects.toThrow(AggregateError);
    expect(stopped).toEqual(["third", "second", "first"]);
  });

  it("rejects one worker object returned for two slots", async () => {
    const workerHub = await createWorkerHub();
    const shared = completedWorker();
    workerHub.addBackend(
      "custom-agent",
      backend(["role"], () => shared),
    );

    await expect(
      workerHub.start({
        workers: {
          roles: {
            first: { backend: "custom-agent" },
            second: { backend: "custom-agent" },
          },
        },
      }),
    ).rejects.toThrow("returned one Worker for more than one slot");
  });

  it("accepts backend registration before worker hub startup", async () => {
    const workerHub = await createWorkerHub();

    expect(() =>
      workerHub.addBackend("custom-agent", backend(["role"], completedWorker)),
    ).not.toThrow();
    await expect(workerHub.start()).resolves.toBeUndefined();
  });

  it("rejects duplicate and reserved backend registration", async () => {
    const workerHub = await createWorkerHub();
    workerHub.addBackend("custom-agent", backend(["role"], completedWorker));

    expect(() =>
      workerHub.addBackend("custom-agent", backend(["role"], completedWorker)),
    ).toThrow("already registered");
    expect(() =>
      workerHub.addBackend("in-process", backend(["role"], completedWorker)),
    ).toThrow("is reserved");
    expect(() =>
      workerHub.addBackend("fail", backend(["role"], completedWorker)),
    ).toThrow("is reserved");
  });

  it("rejects every non-canonical backend name", async () => {
    const invalid = [
      "",
      "UPPER",
      "two words",
      "control\nname",
      "with/slash",
      ".",
      "..",
      "-leading",
      "trailing-",
      "two--hyphens",
      `a${"b".repeat(64)}`,
    ];
    for (const name of invalid) {
      const workerHub = await createWorkerHub();
      expect(() =>
        workerHub.addBackend(name, backend(["role"], completedWorker)),
      ).toThrow("canonical kebab-case");
    }
  });

  it("rejects backend registration while worker hub startup is pending", async () => {
    const workerHub = await createWorkerHub();
    let resolveWorker!: (worker: Worker) => void;
    workerHub.addBackend(
      "slow-agent",
      backend(
        ["default"],
        () =>
          new Promise<Worker>((resolve) => {
            resolveWorker = resolve;
          }),
      ),
    );
    const startup = workerHub.start({
      workers: { default: { backend: "slow-agent" } },
    });

    expect(() =>
      workerHub.addBackend("late-agent", backend(["role"], completedWorker)),
    ).toThrow("while worker hub is starting");
    resolveWorker(completedWorker());
    await startup;
  });

  it("finishes worker construction and rollback before rejecting a failed startup scan", async () => {
    const host = await makeArcHost();
    const hub = await createWorkerHub(host);
    const factory = deferred<Worker>();
    const stopping = deferred();
    const finishStop = deferred();
    const scanError = new Error("run listing failed");
    const scanned = deferred();
    const order: string[] = [];
    vi.spyOn(host, "listRunViews").mockImplementationOnce(async () => {
      scanned.resolve();
      throw scanError;
    });
    const stop = vi.fn(async () => {
      stopping.resolve();
      await finishStop.promise;
      order.push("rollback");
      throw new Error("worker cleanup failed");
    });
    hub.addBackend(
      "slow-agent",
      backend(["default"], () => factory.promise),
    );
    const startup = hub.start({
      workers: { default: { backend: "slow-agent" } },
    });
    const rejected = vi.fn();
    const finished = startup.catch((error) => {
      order.push("rejected");
      rejected(error);
    });
    try {
      await scanned.promise;
      expect(rejected).not.toHaveBeenCalled();
      factory.resolve({ ...completedWorker(), stop });
      await stopping.promise;
      expect(rejected).not.toHaveBeenCalled();
      finishStop.resolve();
      await finished;
      expect(order).toEqual(["rollback", "rejected"]);
      expect(rejected).toHaveBeenCalledWith(scanError);
    } finally {
      factory.resolve({ ...completedWorker(), stop });
      finishStop.resolve();
      await hub.stop();
      await host.stop();
    }
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("rejects backend registration after worker hub startup", async () => {
    const workerHub = await createWorkerHub();
    await workerHub.start();

    expect(() =>
      workerHub.addBackend("late-agent", backend(["role"], completedWorker)),
    ).toThrow("while worker hub is started");
  });

  it("rejects an unknown configured backend during worker hub startup", async () => {
    const workerHub = await createWorkerHub();

    expect(() =>
      workerHub.start({ workers: { default: { backend: "unknown-agent" } } }),
    ).toThrow('selects unregistered backend "unknown-agent"');
  });

  it("rejects non-canonical programmatic worker config before backend construction", async () => {
    const workerHub = await createWorkerHub();
    const createWorker = vi.fn(() => completedWorker());
    workerHub.addBackend("custom-agent", backend(["default"], createWorker));

    expect(() =>
      workerHub.start({
        workers: {
          default: {
            backend: "custom-agent",
            temperature: Number.NaN,
          },
        },
      }),
    ).toThrow("must contain only finite numbers");
    expect(createWorker).not.toHaveBeenCalled();
  });

  it("rejects unknown programmatic workers fields before backend construction", async () => {
    const workerHub = await createWorkerHub();
    const createWorker = vi.fn(() => completedWorker());
    workerHub.addBackend("custom-agent", backend(["default"], createWorker));

    expect(() =>
      workerHub.start({
        workers: {
          default: { backend: "custom-agent" },
          placements: {},
        } as unknown as RawWorkersConfig,
      }),
    ).toThrow(/unrecognized key/i);
    expect(createWorker).not.toHaveBeenCalled();
  });

  it("delegates backend-specific worker config validation to the selected backend", async () => {
    const workerHub = await createWorkerHub();
    const workerSlotSchema = createWorkerSlotSchema({
      flavor: z.string().trim().pipe(z.literal("sour")),
    });
    const createWorker = vi.fn((_host, slot) => {
      expect(slot.flavor).toBe("sour");
      return completedWorker();
    });
    const customBackend = defineBackend({
      supportedSlotKinds: new Set(["default"]),
      workerSlotSchema,
      createWorker,
    });
    workerHub.addBackend("custom-agent", customBackend);

    expect(() =>
      workerHub.start({
        workers: { default: { backend: "custom-agent", flavor: "sweet" } },
      }),
    ).toThrow("worker slot failed validation");
    expect(createWorker).not.toHaveBeenCalled();

    const validWorkerHub = await createWorkerHub();
    validWorkerHub.addBackend("custom-agent", customBackend);
    await validWorkerHub.start({
      workers: {
        default: { backend: "custom-agent", flavor: " sour " },
      },
    });
    expect(createWorker).toHaveBeenCalledOnce();
  });

  it("rejects worker slot schemas that rewrite hub-owned binding identity", async () => {
    const transforms: Array<(input: unknown) => unknown> = [
      (input) => ({
        ...(input as Record<string, unknown>),
        backend: "other-agent",
      }),
      (input) => {
        const { role: _role, ...rest } = input as Record<string, unknown>;
        return { ...rest, kind: "default" };
      },
      (input) => ({
        ...(input as Record<string, unknown>),
        role: "reviewer",
      }),
    ];

    for (const transform of transforms) {
      const workerHub = await createWorkerHub();
      const createWorker = vi.fn(() => completedWorker());
      workerHub.addBackend("custom-agent", {
        supportedSlotKinds: new Set(["role"]),
        workerSlotSchema: z.unknown().transform(transform),
        createWorker,
      });

      expect(() =>
        workerHub.start({
          workers: {
            roles: {
              designer: { backend: "custom-agent", flavor: "sour" },
            },
          },
        }),
      ).toThrow(/must preserve Arcade-owned field/);
      expect(createWorker).not.toHaveBeenCalled();
    }
  });

  it("rejects non-canonical worker slot schema output", async () => {
    const workerHub = await createWorkerHub();
    const createWorker = vi.fn(() => completedWorker());
    workerHub.addBackend("custom-agent", {
      supportedSlotKinds: new Set(["default"]),
      workerSlotSchema: z.unknown().transform((input) => ({
        ...(input as Record<string, unknown>),
        temperature: Number.NaN,
      })),
      createWorker,
    });

    expect(() =>
      workerHub.start({
        workers: { default: { backend: "custom-agent", temperature: 1 } },
      }),
    ).toThrow(/schema output.*finite numbers/);
    expect(createWorker).not.toHaveBeenCalled();
  });

  it("rejects asynchronous worker slot schemas before construction", async () => {
    const workerHub = await createWorkerHub();
    const createWorker = vi.fn(() => completedWorker());
    const workerSlotSchema = createWorkerSlotSchema({
      flavor: z.string().refine(async () => true),
    });
    workerHub.addBackend(
      "custom-agent",
      defineBackend({
        supportedSlotKinds: new Set(["default"]),
        workerSlotSchema,
        createWorker,
      }),
    );

    expect(() =>
      workerHub.start({
        workers: { default: { backend: "custom-agent", flavor: "sour" } },
      }),
    ).toThrow("schema must be synchronous");
    expect(createWorker).not.toHaveBeenCalled();
  });

  it("applies worker slot schema normalization once before construction", async () => {
    const workerHub = await createWorkerHub();
    const transform = vi.fn((value: number) => value + 1);
    const workerSlotSchema = createWorkerSlotSchema({
      sequence: z.number().transform(transform),
    });
    const createWorker = vi.fn((_host, slot) => {
      expect(slot.sequence).toBe(2);
      return completedWorker();
    });
    workerHub.addBackend(
      "custom-agent",
      defineBackend({
        supportedSlotKinds: new Set(["default"]),
        workerSlotSchema,
        createWorker,
      }),
    );

    await workerHub.start({
      workers: { default: { backend: "custom-agent", sequence: 1 } },
    });

    expect(transform).toHaveBeenCalledOnce();
    expect(createWorker).toHaveBeenCalledOnce();
  });

  it("rejects backend factory values that do not implement Worker", async () => {
    for (const invalid of [
      null,
      {},
      { run: 1 },
      { run: async () => ({ outcome: "completed" }) },
    ]) {
      const workerHub = await createWorkerHub();
      workerHub.addBackend("custom-agent", {
        supportedSlotKinds: new Set(["default"]),
        createWorker: () => invalid as unknown as Worker,
      });

      await expect(
        workerHub.start({ workers: { default: { backend: "custom-agent" } } }),
      ).rejects.toThrow('Backend "custom-agent" did not create a Worker');
    }
  });

  it("admits preparation inside the selected worker invocation with resolved identity", async () => {
    const arcHost = await makeArcHostWithSource("watch", WATCH_SOURCE);
    const workerHub = await createWorkerHub(arcHost);
    const run = vi.fn(
      async (_input: RoutineInput) => ({ outcome: "completed" }) as const,
    );
    workerHub.addBackend(
      "custom-agent",
      backend(["role"], () => ({
        disposeRoutine: async () => {},
        run,
      })),
    );
    await workerHub.start({
      workers: { roles: { researcher: { backend: "custom-agent" } } },
    });
    const { arcRunId, routine } = await settleFirstRoutine(
      workerHub,
      executionControlFor(arcHost),
    );
    expect(run).toHaveBeenCalledOnce();
    expect(run.mock.calls[0]![0]).toMatchObject({
      routine: {
        arcRunId,
        contextKey: expectedTaskContextKey(routine.task, 0),
      },
      context: {
        workspacePath: (await arcHost.getRunWorkspaceContext(arcRunId))
          .workspacePath,
      },
    });
    await workerHub.stop();
  });

  it("admits the fast-trigger invocation with the supplied process workspace", async () => {
    const arcHost = await makeArcHostWithSource(
      "fast",
      '"arc"; function Main() { this.trigger = () => judge("fast?"); }',
    );
    const workerHub = await createWorkerHub(arcHost);
    let workspacePath: string | undefined;
    let captured: RoutineInput["routine"] | undefined;
    workerHub.addBackend(
      "custom-agent",
      backend(["fast-trigger"], () => ({
        disposeRoutine: async () => {},
        run: async (input) => {
          captured = input.routine;
          workspacePath = input.context.workspacePath;
          const task = input.routine.task;
          return {
            outcome: "completed",
            semantic: {
              judgments: Object.fromEntries(
                task.kind === "semantic"
                  ? task.requests.map((request) => [request.briefId, true])
                  : [],
              ),
            },
          };
        },
      })),
    );
    await workerHub.start({
      workers: { fastTrigger: { backend: "custom-agent" } },
    });

    await submitActivation(workerHub, "fast?");
    expect(captured?.task).toMatchObject({
      kind: "semantic",
      stage: "trigger",
    });
    expect(workspacePath).toBe(process.cwd());
    await workerHub.stop();
  });

  it("detaches and recursively freezes the routine descriptor at dispatch", async () => {
    const arcHost = await makeArcHostWithSource("watch", WATCH_SOURCE);
    const routineStore = executionControlFor(arcHost);
    const workerHub = await createWorkerHub(arcHost);
    let captured: RoutineInput["routine"] | undefined;
    workerHub.addBackend(
      "custom-agent",
      backend(["role"], () => ({
        disposeRoutine: async () => {},
        run: async (input) => {
          captured = input.routine;
          return { outcome: "completed" };
        },
      })),
    );
    await workerHub.start({
      workers: { roles: { researcher: { backend: "custom-agent" } } },
    });

    await settleFirstRoutine(workerHub, routineStore);

    const descriptor = captured!;
    expect(Object.isFrozen(descriptor)).toBe(true);
    expect(Object.isFrozen(descriptor.task)).toBe(true);
    expect(Object.isFrozen(descriptor.task.dialog)).toBe(true);
    expect(() => {
      descriptor.task.role = "mutated";
    }).toThrow();
    expect((await routineStore.getRoutine(descriptor.id))?.task.role).toBe(
      "researcher",
    );
  });

  it("maps an escaping worker exception to backend-error after recording usage", async () => {
    const arcHost = await makeArcHostWithSource("watch", WATCH_SOURCE);
    const routineStore = executionControlFor(arcHost);
    const workerHub = await createWorkerHub(arcHost);
    workerHub.addBackend(
      "custom-agent",
      backend(["role"], () => ({
        disposeRoutine: async () => {},
        run: async ({ effects }) => {
          await effects.recordTokenUsage({ inputTokens: 3, outputTokens: 2 });
          throw new Error("worker exploded");
        },
      })),
    );
    await workerHub.start({
      workers: { roles: { researcher: { backend: "custom-agent" } } },
    });

    const { arcRunId, routine } = await settleFirstRoutine(
      workerHub,
      routineStore,
    );
    expect(routine).toMatchObject({
      status: "finished",
      error: { code: "backend-error", message: "worker exploded" },
    });
    await expect(workerHub.listWorkEvents(arcRunId)).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "routine:usage",
          tokenUsage: { inputTokens: 3, outputTokens: 2 },
        }),
      ]),
    );
  });

  it("keeps in-process callback exceptions on the handler-error path", async () => {
    const arcHost = await makeArcHostWithSource("watch", WATCH_SOURCE);
    const routineStore = executionControlFor(arcHost);
    const workerHub = await createWorkerHub(arcHost);
    workerHub.registerRoleWorker("researcher", async () => {
      throw new Error("callback exploded");
    });
    await workerHub.start();

    const { routine } = await settleFirstRoutine(workerHub, routineStore);
    expect(routine).toMatchObject({
      status: "finished",
      error: { code: "handler-error", message: "callback exploded" },
    });
  });

  it("parks a custom backend capacity interrupt without hub classifier changes", async () => {
    const arcHost = await makeArcHostWithSource("watch", WATCH_SOURCE);
    const routineStore = executionControlFor(arcHost);
    const workerHub = await createWorkerHub(arcHost);
    workerHub.addBackend(
      "custom-agent",
      backend(["role"], () => ({
        disposeRoutine: async () => {},
        run: async () => ({
          suspension: "capacity-limited",
          reason: {
            reason: "provider overloaded",
            provider: "new-provider",
            message: "try later",
          },
        }),
      })),
    );
    await workerHub.start({
      workers: { roles: { researcher: { backend: "custom-agent" } } },
    });

    const { routine } = await settleFirstRoutine(workerHub, routineStore);
    expect(routine.status).toBe("capacity-limited");
  });

  it("parks a custom backend transport interrupt without hub classifier changes", async () => {
    const arcHost = await makeArcHostWithSource("watch", WATCH_SOURCE);
    const routineStore = executionControlFor(arcHost);
    const workerHub = await createWorkerHub(arcHost);
    workerHub.addBackend(
      "custom-agent",
      backend(["role"], () => ({
        disposeRoutine: async () => {},
        run: async () => ({
          suspension: "transport-lost",
          reason: {
            reason: "network timeout",
            message: "connection lost",
          },
        }),
      })),
    );
    await workerHub.start({
      workers: { roles: { researcher: { backend: "custom-agent" } } },
    });

    const { routine } = await settleFirstRoutine(workerHub, routineStore);
    expect(routine.status).toBe("transport-lost");
  });

  it("logs every normal shutdown worker failure before aggregating them", async () => {
    const { logger, records } = createCapturingLogger();
    const workerHub = await createWorkerHub(await makeArcHost(), logger);
    workerHub.addBackend(
      "custom-agent",
      backend(["role"], (_host, slot) => ({
        disposeRoutine: async () => {},
        run: async () => ({ outcome: "completed" }),
        stop: async () => {
          throw new Error(`cannot stop ${slot.kind}`);
        },
      })),
    );
    await workerHub.start({
      workers: {
        roles: {
          first: { backend: "custom-agent" },
          second: { backend: "custom-agent" },
        },
      },
    });

    await expect(workerHub.stop()).rejects.toThrow(AggregateError);
    expect(
      records.filter(
        (record) => record.event === "worker_hub.worker.stop_failed",
      ),
    ).toEqual([
      expect.objectContaining({
        backend: "custom-agent",
        slot: {
          backend: "custom-agent",
          kind: "role",
          role: "second",
        },
      }),
      expect.objectContaining({
        backend: "custom-agent",
        slot: {
          backend: "custom-agent",
          kind: "role",
          role: "first",
        },
      }),
    ]);
  });

  it("logs flat backend report discriminators", async () => {
    const arcHost = await makeArcHostWithSource("watch", WATCH_SOURCE);
    const routineStore = executionControlFor(arcHost);
    const { logger, records } = createCapturingLogger();
    const workerHub = await createWorkerHub(arcHost, logger);
    workerHub.addBackend(
      "custom-agent",
      backend(["role"], () => ({
        disposeRoutine: async () => {},
        run: async () => ({ outcome: "disposition", deflect: {} }),
      })),
    );
    await workerHub.start({
      workers: { roles: { researcher: { backend: "custom-agent" } } },
    });

    await settleFirstRoutine(workerHub, routineStore);
    await records.until(
      () => records.some((r) => r.event === "worker_hub.routine.finished"),
      "finished report",
    );

    expect(records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event: "worker_hub.routine.finished",
          reportDiscriminator: "outcome",
          reportValue: "disposition",
          disposition: "deflect",
        }),
      ]),
    );
  });
});

async function createWorkerHub(
  arcHost?: ArcHostService,
  logger = createCapturingLogger().logger,
): Promise<WorkerHubService> {
  arcHost ??= await makeArcHost();
  return new WorkerHubService({
    arcHost,
    routineStore: executionControlFor(arcHost),
    workEvents: workEventsFor(arcHost),
    routineDiagnosticsStore: new FileRoutineDiagnosticsStore(
      join(tmpdir(), "arcade-backend-registry-tests"),
    ),
    logger,
    capacityRetry: { enabled: false },
  });
}

function backend(
  kinds: readonly WorkerSlot["kind"][],
  createWorker: Backend["createWorker"],
): Backend {
  return { supportedSlotKinds: new Set(kinds), createWorker };
}

function completedWorker(): Worker {
  return {
    disposeRoutine: async () => {},
    run: async () => ({ outcome: "completed" }),
  };
}
