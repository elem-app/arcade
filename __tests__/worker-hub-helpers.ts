/**
 * Shared harness for the hub suites: SDK query doubles, semantic task
 * fixtures, advance-input recording, and the submission drivers the area files
 * use.
 *
 * Extracted from the former `worker-hub-service.test.ts` when it was split by
 * behavior area; the helpers are unchanged.
 */

import type {
  ObservationMeta,
  ObservedValue,
  ScalarObservationMeta,
  StructObservationMeta,
} from "@elem-app/arc/runtime";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, vi } from "vitest";

import {
  ArcHostService,
  type ArcRunId,
  type InboundLifecycleEvent,
  type RoutineContext,
  type RoutineReport,
  type RoutineState,
  type Task,
  type WorkerHubService,
  type WorkerHubStore,
} from "../src/testing.js";
import type { ClaudeSdkQueryFn } from "../src/testing/backends.js";
import type { ExecutionControlState } from "../src/types/execution-control.js";
import { ALICE_OWNER, ARC_RUN_ID, collectAsync } from "./helpers.js";
import { CallLog, recorder } from "./signals.js";

export async function callClaudeSdkTool(
  params: Parameters<ClaudeSdkQueryFn>[0],
  name: string,
  input: Record<string, unknown>,
): Promise<unknown> {
  const server = params.options?.mcpServers?.arcade_internal as unknown as {
    instance: {
      _registeredTools: Record<
        string,
        {
          handler: (
            args: Record<string, unknown>,
            extra: unknown,
          ) => Promise<unknown>;
        }
      >;
    };
  };
  return await server.instance._registeredTools[name]!.handler(
    name === "report" ? { report: input } : input,
    {},
  );
}

export function claudeStreamingQuery(
  params: Parameters<ClaudeSdkQueryFn>[0],
): ReturnType<ClaudeSdkQueryFn> {
  const generator = claudeStreamingMessages(params) as AsyncGenerator<
    unknown,
    void
  > & {
    setModel: (model?: string) => Promise<void>;
    close: () => void;
  };
  generator.setModel = async () => undefined;
  generator.close = () => undefined;
  return generator as ReturnType<ClaudeSdkQueryFn>;
}

/** A Claude SDK query stream that throws on iteration, simulating a provider 429. */
export function claudeThrowingQuery(
  error: unknown,
): ReturnType<ClaudeSdkQueryFn> {
  const generator = (async function* (): AsyncGenerator<unknown, void> {
    throw error;
  })() as AsyncGenerator<unknown, void> & {
    setModel: (model?: string) => Promise<void>;
    close: () => void;
  };
  generator.setModel = async () => undefined;
  generator.close = () => undefined;
  return generator as ReturnType<ClaudeSdkQueryFn>;
}

export async function* claudeStreamingMessages(
  params: Parameters<ClaudeSdkQueryFn>[0],
) {
  for await (const _message of params.prompt as AsyncIterable<unknown>) {
    await callClaudeSdkTool(params, "report", { outcome: "completed" });
    yield {
      type: "result",
      subtype: "success",
      duration_ms: 1,
      duration_api_ms: 1,
      is_error: false,
      num_turns: 1,
      result: "ok",
      session_id: "session-worker-hub-prepared",
    } as unknown;
  }
}

export async function* claudeSemanticMessages(value: unknown) {
  yield {
    type: "assistant",
    message: {
      role: "assistant",
      content: [{ type: "text", text: JSON.stringify(value) }],
    },
    parent_tool_use_id: null,
    uuid: "00000000-0000-4000-8000-000000000101",
    session_id: "00000000-0000-4000-8000-000000000102",
  } as unknown;
  yield {
    type: "result",
    subtype: "success",
    duration_ms: 1,
    duration_api_ms: 1,
    is_error: false,
    num_turns: 1,
    uuid: "00000000-0000-4000-8000-000000000103",
    session_id: "00000000-0000-4000-8000-000000000102",
  } as unknown;
}

/** Build a deterministic provider response from the rendered requests. */
export function exampleSemanticReport(prompt: string): RoutineReport {
  const block = prompt.match(
    /<semantic-requests>\n([\s\S]*?)\n<\/semantic-requests>/,
  )?.[1];
  if (!block) throw new Error("prompt carries no semantic requests");
  const requests = JSON.parse(block) as Array<{
    id: string;
    kind: string;
    meta: ObservationMeta;
    fields: Array<{ cell: string; meta: ObservationMeta }>;
  }>;
  const judgments = Object.fromEntries(
    requests.filter((r) => r.kind === "judgment").map((r) => [r.id, true]),
  );
  const observations = Object.fromEntries(
    requests
      .filter((r) => r.kind !== "judgment")
      .map((r) => [
        r.id,
        r.kind === "observation"
          ? {
              status: "resolved" as const,
              value: exampleObservationValue(r.meta),
            }
          : {
              fields: Object.fromEntries(
                r.fields.map((f) => [
                  f.cell,
                  {
                    status: "resolved" as const,
                    value: exampleObservationValue(f.meta),
                  },
                ]),
              ),
            },
      ]),
  );
  return {
    outcome: "completed",
    semantic: {
      ...(Object.keys(judgments).length ? { judgments } : {}),
      ...(Object.keys(observations).length ? { observations } : {}),
    },
  };
}

export function semanticRequestIds(prompt: string): string[] {
  return [...prompt.matchAll(/"id": "([^"]+)"/g)]
    .map((match) => match[1])
    .filter((id): id is string => id !== undefined);
}

export function openAiSemanticTask(): Extract<Task, { kind: "semantic" }> {
  return {
    kind: "semantic",
    allowedDispositions: [],
    batchId: "semantic:openai",
    role: "researcher",
    stage: "trigger",
    contextIsolation: "role",
    arcRunId: ARC_RUN_ID,
    dialog: { cursor: { user: 0, self: 0 }, lastTurns: [] },
    requests: [
      {
        kind: "judgment",
        briefId: "judge:1",
        role: "researcher",
        question: "Is this true?",
        sourceRef: "node:test:Main",
        tool: {
          type: "function",
          name: "judge",
          description: "Return a boolean judgment.",
          strict: true,
          parameters: {
            type: "object",
            properties: { result: { type: "boolean" } },
            required: ["result"],
            additionalProperties: false,
          },
        },
      },
    ],
  };
}

export function routineContext(
  overrides: Partial<RoutineContext> = {},
): RoutineContext {
  return {
    workspacePath: join(tmpdir(), "arcade-worker-hub-workspace"),
    workspaceBundle: {},
    ...overrides,
  };
}

export function recordAdvanceInputs(arcHost: ArcHostService) {
  const inputs = new CallLog<unknown>();
  const realAction = arcHost.advanceAction.bind(arcHost);
  const realTrigger = arcHost.advanceTrigger.bind(arcHost);
  vi.spyOn(arcHost, "advanceAction").mockImplementation(
    async (arcRunId, frontierId, input) => {
      inputs.push(input);
      return realAction(arcRunId, frontierId, input);
    },
  );
  vi.spyOn(arcHost, "advanceTrigger").mockImplementation(
    async (arcRunId, input) => {
      inputs.push(input);
      return realTrigger(arcRunId, input);
    },
  );
  return inputs;
}

type Commit =
  | {
      kind: "routine";
      arcRunId: ArcRunId;
      id: string;
      status: RoutineState["status"];
    }
  | {
      kind: "control";
      arcRunId: ArcRunId;
      status: ExecutionControlState["status"];
    };

const commitObservers = new WeakMap<
  WorkerHubStore,
  ReturnType<typeof recorder<Commit>>
>();
/** Observe successful writes on the exact shared store, including writes spanning activation. */
export function observeCommits(store: WorkerHubStore) {
  const existing = commitObservers.get(store);
  if (existing) return existing;
  const { putRoutine, putExecutionControl } = store;
  const commits = recorder<Commit>(() => {
    commitObservers.delete(store);
    store.putRoutine = putRoutine;
    store.putExecutionControl = putExecutionControl;
  });
  store.putRoutine = async (routine) => {
    const { arcRunId, id, status } = routine;
    await putRoutine.call(store, routine);
    commits.record({ kind: "routine", arcRunId, id, status });
  };
  store.putExecutionControl = async (control) => {
    const { arcRunId, status } = control;
    await putExecutionControl.call(store, control);
    commits.record({ kind: "control", arcRunId, status });
  };
  commitObservers.set(store, commits);
  return commits;
}

export async function drainLifecycle(
  channel: AsyncIterable<InboundLifecycleEvent>,
): Promise<InboundLifecycleEvent[]> {
  const events: InboundLifecycleEvent[] = [];
  for await (const event of channel) events.push(event);
  return events;
}

export async function submitActivation(
  workerHub: WorkerHubService,
  content: string,
  principal = ALICE_OWNER,
): Promise<ArcRunId> {
  const events = await drainLifecycle(
    workerHub.submitInbound({ content, metadata: { principal } }),
  );
  const activated = events.filter((event) => event.kind === "activated");
  expect(activated).toHaveLength(1);
  const event = activated[0]!;
  if (event.kind !== "activated") {
    throw new Error("expected an activated lifecycle event");
  }
  expect(event.arcRunId).toMatch(/^arc-run:/);
  return event.arcRunId;
}

/**
 * Activate the registered arc through hub entry and wait until the first
 * routine the hub dispatches leaves `running`. Returns the run and that
 * routine's record.
 */
export async function settleFirstRoutine(
  workerHub: WorkerHubService,
  routineStore: WorkerHubStore,
  content = "start",
  principal = ALICE_OWNER,
): Promise<{ arcRunId: ArcRunId; routine: RoutineState }> {
  const writes = observeCommits(routineStore);
  const mark = writes.mark();
  const arcRunId = await submitActivation(workerHub, content, principal);
  let [routine] = await collectAsync(routineStore.listRoutines(arcRunId));
  if (!routine) {
    await writes.after(
      mark,
      (entry) => entry.kind === "routine" && entry.arcRunId === arcRunId,
      "first routine",
    );
    [routine] = await collectAsync(routineStore.listRoutines(arcRunId));
  }
  if (!routine) throw new Error("Expected first routine");
  const id = routine.id;
  if (routine.status === "running") {
    await writes.after(
      mark,
      (entry) =>
        entry.kind === "routine" &&
        entry.arcRunId === arcRunId &&
        entry.id === id &&
        entry.status !== "running",
      "settled routine " + id,
    );
    routine = await routineStore.getRoutine(id);
  }
  if (!routine || routine.status === "running")
    throw new Error("Expected settled routine " + id);
  return { arcRunId, routine };
}

/** Attach a second connector surface through its own active run-choice flow. */
export async function attachToActiveRun(
  workerHub: WorkerHubService,
  arcRunId: ArcRunId,
): Promise<void> {
  const clientId = "client:attachment-test";
  const reader = lifecycleReader(
    workerHub.submitInbound({
      content: "attach this surface",
      metadata: { principal: ALICE_OWNER, clientId },
    }),
  );
  const gate = await reader.next();
  if (
    gate.kind !== "handshake-required" ||
    gate.requirement.kind !== "run-choice"
  ) {
    throw new Error("expected active run-choice handshake");
  }
  expect(gate.requirement.candidates).toEqual(
    expect.arrayContaining([expect.objectContaining({ arcRunId })]),
  );
  await expect(
    workerHub.handshake(
      gate.handshakeId,
      { runChoice: { action: "join", arcRunId } },
      clientId,
    ),
  ).resolves.toEqual({ status: "ok" });
  await expect(reader.next()).resolves.toMatchObject({
    kind: "joined",
    arcRunId,
  });
}

/**
 * Pull lifecycle events from a submission channel one at a time. Used by
 * multi-round handshake flows where a resolution pushes its follow-on event
 * (activation, next-round handshake) back onto the same open channel.
 */
export function lifecycleReader(
  channel: AsyncIterable<InboundLifecycleEvent>,
): {
  next: () => Promise<InboundLifecycleEvent>;
} {
  const iterator = channel[Symbol.asyncIterator]();
  return {
    async next() {
      const result = await iterator.next();
      if (result.done) {
        throw new Error("submission channel closed before an expected event");
      }
      return result.value;
    },
  };
}

function exampleObservationValue(meta: ObservationMeta): ObservedValue {
  switch (meta.type) {
    case "artifact":
      return { $path: "." };
    case "union":
      return exampleScalarObservationValue(meta.members[0]!);
    case "array":
      return [exampleObservationValue(meta.element)] as ObservedValue;
    case "struct":
      return exampleStructObservationValue(meta);
    default:
      return exampleScalarObservationValue(meta);
  }
}

/** A complete example record carrying an example value for every field. */
function exampleStructObservationValue(
  meta: StructObservationMeta,
): Record<string, ObservedValue> {
  return Object.fromEntries(
    Object.entries(meta.fields).map(([name, field]) => [
      name,
      exampleObservationValue(field.meta),
    ]),
  );
}

function exampleScalarObservationValue(
  meta: ScalarObservationMeta,
): boolean | number | string {
  switch (meta.type) {
    case "boolean":
      return true;
    case "rangedInt":
      return meta.min ?? 0;
    case "number":
      return (
        meta.min ?? (meta.max !== undefined && meta.max < 0 ? meta.max : 0)
      );
    case "enum":
      return meta.values?.[0] ?? "";
    case "string":
      return "example";
  }
}
