import { Buffer } from "node:buffer";

import type { NodeRef } from "@elem-app/arc/runtime";

import type { ArcRunId } from "../types/core.js";
import type { SemanticTask, Task, WorkerContextOwner } from "../types/task.js";

const CONTEXT_KEY_VERSION = "v2";

type SemanticTaskSource = Pick<
  SemanticTask,
  "activeInstruction" | "batchId" | "requests" | "stage"
>;

/**
 * Resolve the node that owns one semantic task.
 *
 * Action tasks are node-local by Arc frontier construction. Assert that
 * invariant here rather than allowing context identity, policy lookup, and
 * work-event metadata to choose different nodes.
 */
export function semanticTaskSourceRef(task: SemanticTaskSource): NodeRef {
  const sourceRef =
    task.activeInstruction?.sourceRef ?? task.requests[0]?.sourceRef;
  if (!sourceRef) {
    throw new Error(`Semantic task ${task.batchId} has no source node ref.`);
  }
  if (task.stage === "action") {
    const sourceRefs = new Set([
      sourceRef,
      ...task.requests.map((request) => request.sourceRef),
    ]);
    if (sourceRefs.size > 1) {
      throw new Error(
        `Action semantic task ${task.batchId} spans source nodes: ${[...sourceRefs].join(", ")}.`,
      );
    }
  }
  return sourceRef;
}

/** Resolve the single source node Arcade uses for task ownership and metadata. */
export function taskSourceRef(task: Task): NodeRef {
  return task.kind === "instruction"
    ? task.sourceRef
    : semanticTaskSourceRef(task);
}

/** Encode a host-resolved owner using the shared context identity rules. */
export function workerContextKeyForOwner(
  arcRunId: ArcRunId,
  reactivationCount: number,
  owner: WorkerContextOwner,
): string {
  const tuple =
    owner.kind === "trigger"
      ? [reactivationCount, "trigger", owner.role, owner.batchId]
      : owner.kind === "role"
        ? [reactivationCount, "role", owner.role]
        : [reactivationCount, "node", owner.role, owner.sourceRef];
  const encoded = Buffer.from(JSON.stringify(tuple), "utf8").toString(
    "base64url",
  );
  return `${arcRunId}:${CONTEXT_KEY_VERSION}.${encoded}`;
}
