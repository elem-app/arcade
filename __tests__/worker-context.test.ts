import { describe, expect, it } from "vitest";

import {
  buildInstructionTaskFromBriefs,
  instructionTaskSourceRef,
  taskSourceRef,
  workerContextKeyForOwner,
  type InstructionTask,
  type SemanticTask,
} from "../src/testing.js";

describe("worker context identity", () => {
  it("builds one task from compatible same-node instruction briefs", () => {
    const sourceRef = "node:test:Main";
    const task = buildInstructionTaskFromBriefs({
      items: [
        {
          brief: {
            id: "instruction:first",
            sourceRef,
            mode: "once",
            phase: "apply",
            text: "First step.",
            hostParams: { workerRole: "researcher" },
          },
          instruction: {
            role: "researcher",
            text: "First step.",
            tools: [],
          },
        },
        {
          brief: {
            id: "instruction:second",
            sourceRef,
            mode: "once",
            phase: "apply",
            text: "Second step.",
            guidance: [
              { kind: "text", value: "Use the second captured scope." },
            ],
            hostParams: { workerRole: "researcher" },
          },
          instruction: {
            role: "researcher",
            text: "Second step.",
            tools: [],
          },
        },
      ],
      traversals: [],
      active: sourceRef,
      arcRunId: "arc-run:test",
      dialog: { cursor: { user: 0, self: 0 }, lastTurns: [] },
      contextIsolation: "role",
      allowedDispositions: [],
    });

    expect(task.briefIds).toEqual(["instruction:first", "instruction:second"]);
    expect(task.texts).toEqual(["First step.", "Second step."]);
    expect(JSON.parse(JSON.stringify(task)).guidance).toEqual([
      null,
      [{ kind: "text", value: "Use the second captured scope." }],
    ]);
  });

  it("encodes a role owner as a stable opaque context", () => {
    const owner = { kind: "role", role: "researcher" } as const;
    const key = workerContextKeyForOwner("arc-run:test", 0, owner);
    expect(key).toBe(workerContextKeyForOwner("arc-run:test", 0, { ...owner }));
    expect(key).toMatch(/^arc-run:test:v2\./);
    expect(key).not.toBe("arc-run:test:researcher");
    expect(key).not.toBe(workerContextKeyForOwner("arc-run:test", 1, owner));
  });

  it("encodes node isolation as distinct same-role node contexts", () => {
    const owner = {
      kind: "node",
      role: "researcher",
      sourceRef: "node:test:Main.First",
    } as const;
    const key = workerContextKeyForOwner("arc-run:test", 0, owner);
    expect(key).toBe(workerContextKeyForOwner("arc-run:test", 0, { ...owner }));
    expect(key).not.toBe(
      workerContextKeyForOwner("arc-run:test", 0, {
        ...owner,
        sourceRef: "node:test:Main.Second",
      }),
    );
    expect(key).not.toBe(
      workerContextKeyForOwner("arc-run:test", 0, { ...owner, role: "writer" }),
    );
  });

  it("scopes contexts to run ids so forked and rewound runs start fresh", () => {
    const owner = {
      kind: "node",
      role: "researcher",
      sourceRef: "node:test:Main.First",
    } as const;
    expect(
      new Set(
        ["arc-run:test", "arc-run:fork", "arc-run:rewind"].map((id) =>
          workerContextKeyForOwner(id, 0, owner),
        ),
      ).size,
    ).toBe(3);
  });

  it("isolates trigger batches from action contexts and from each other", () => {
    const owner = {
      kind: "trigger",
      role: "researcher",
      batchId: "semantic:trigger:first",
    } as const;
    const key = workerContextKeyForOwner("arc-run:test", 0, owner);
    expect(key).not.toBe(
      workerContextKeyForOwner("arc-run:test", 0, {
        kind: "role",
        role: owner.role,
      }),
    );
    expect(key).not.toBe(
      workerContextKeyForOwner("arc-run:test", 0, {
        ...owner,
        batchId: "semantic:trigger:second",
      }),
    );
  });

  it("uses one canonical source ref and asserts action tasks stay node-local", () => {
    const activeInstruction = instructionTask("node:test:Main.First", "node");
    const task = semanticTask("node:test:Main.First", activeInstruction);

    expect(taskSourceRef(task)).toBe("node:test:Main.First");
    expect(() =>
      taskSourceRef({
        ...task,
        requests: [
          {
            ...task.requests[0]!,
            sourceRef: "node:test:Main.Second",
          },
        ],
      }),
    ).toThrow(
      "Action semantic task semantic:test spans source nodes: node:test:Main.First, node:test:Main.Second.",
    );
  });

  it("uses the instruction brief source and asserts instruction tasks stay node-local", () => {
    expect(
      instructionTaskSourceRef([
        {
          brief: {
            id: "instruction:first",
            sourceRef: "node:test:Main.First",
          },
        },
      ]),
    ).toBe("node:test:Main.First");
    expect(() =>
      instructionTaskSourceRef([
        {
          brief: {
            id: "instruction:first",
            sourceRef: "node:test:Main.First",
          },
        },
        {
          brief: {
            id: "instruction:second",
            sourceRef: "node:test:Main.Second",
          },
        },
      ]),
    ).toThrow(
      "Instruction task spans source nodes: node:test:Main.First, node:test:Main.Second.",
    );
  });
});

function instructionTask(
  sourceRef: InstructionTask["sourceRef"],
  contextIsolation: InstructionTask["contextIsolation"],
): InstructionTask {
  return {
    kind: "instruction",
    allowedDispositions: [],
    briefIds: ["instruction:test"],
    role: "researcher",
    texts: ["Research."],
    tools: [],
    cells: {},
    arcRunId: "arc-run:test",
    dialog: { cursor: { user: 0, self: 0 }, lastTurns: [] },
    sourceRef,
    contextIsolation,
    phase: "apply",
  };
}

function semanticTask(
  sourceRef: SemanticTask["requests"][number]["sourceRef"],
  activeInstruction: InstructionTask,
): SemanticTask {
  return {
    kind: "semantic",
    allowedDispositions: [],
    batchId: "semantic:test",
    role: "researcher",
    stage: "action",
    arcRunId: "arc-run:test",
    dialog: { cursor: { user: 0, self: 0 }, lastTurns: [] },
    requests: [
      {
        kind: "judgment",
        briefId: "judgment:test",
        role: "researcher",
        question: "Ready?",
        sourceRef,
        tool: {
          type: "function",
          name: "arc_judgment_test",
          description: "Resolve the test judgment.",
          parameters: { type: "object" },
          strict: true,
        },
      },
    ],
    contextIsolation: "node",
    activeInstruction,
  };
}
