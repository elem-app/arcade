import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import { listEvalCases } from "../eval/case-registry.js";
import { registerEvalCleanup } from "../eval/case-runtime.js";
import "../eval/cases/index.js";
import * as config from "../eval/eval-config.js";
import { WorkerHubService } from "../src/service/worker-hub.js";
import { renderInstructionTaskText, type RoleWorker } from "../src/testing.js";

// Exercise the registered live case and its assertions with only in-process workers.
async function exercise(caseId: string, workers: Record<string, RoleWorker>) {
  const fixtureRoot = await mkdtemp(join(tmpdir(), "arcade-batch-"));
  const factory = vi
    .spyOn(config, "createWorkerHubEvalRuntime")
    .mockImplementation(async (options) => {
      const hub = new WorkerHubService(options);
      for (const [role, worker] of Object.entries(workers))
        hub.registerRoleWorker(role, worker);
      await hub.start();
      registerEvalCleanup(() => hub.stop());
      return hub;
    });
  try {
    const execution = listEvalCases().find((item) => item.id === caseId)!
      .executions["openai-sdk"]!;
    await execution.run({
      target: "openai-sdk",
      caseId,
      fixtureRoot,
      repetition: 1,
      executionId: `openai-sdk/${caseId}#1`,
      signal: new AbortController().signal,
      debug: false,
      assertions: [],
      registerAbortCleanup() {},
    });
  } finally {
    factory.mockRestore();
    await rm(fixtureRoot, { recursive: true, force: true });
  }
}

it("holds both batch account questions and releases billing first", async () => {
  const finished: string[] = [];
  const account: RoleWorker = async (task, context, effects) => {
    if (task.kind !== "instruction")
      throw new Error("Expected account instruction.");
    const text = renderInstructionTaskText(task, context, { kind: "host" });
    expect(text).toContain(`Ask user for their ${task.role} account code`);
    expect(task.dialog.lastTurns[0]?.message).toContain("shipping and billing");
    const answer = await effects.emit({
      situation: { cause: "question" },
      content: `What is your ${task.role} account code?`,
    });
    const name = task.role === "billing" ? "Billing" : "Shipping";
    finished.push(task.role);
    await effects.emit({
      situation: { cause: "reply" },
      content: `${name} account: ${answer}`,
    });
    return { outcome: "completed" };
  };
  await exercise("batch-concurrent-workers", {
    billing: account,
    shipping: account,
    coordinator: async (_task, _context, effects) => {
      finished.push("coordinator");
      await effects.emit({
        situation: { cause: "reply" },
        content: "Account collection complete.",
      });
      return { outcome: "completed" };
    },
  });
  expect(finished).toEqual(["billing", "shipping", "coordinator"]);
});

it("renders both batch deliveries together for the writer and routes the warehouse separately", async () => {
  const deliveries: RoleWorker = async (task, context, effects) => {
    if (task.kind !== "instruction")
      throw new Error("Expected delivery instruction.");
    const text = renderInstructionTaskText(task, context, { kind: "host" });
    const inbound = task.dialog.lastTurns[0]!.message;
    if (task.role === "writer") {
      expect(new Set(task.briefIds).size).toBe(2);
      expect(text).toContain("Reply to user");
      expect(text).toContain("Notify <audience:supervisor>");
      await effects.emit({
        situation: { cause: "reply" },
        content: `Tracking: ${inbound.match(/TR-\d+/)![0]}`,
      });
      await effects.emit({
        situation: { cause: "reply", audience: "supervisor" },
        content: `Reconciliation: ${inbound.match(/RC-\d+/)![0]}`,
      });
    } else {
      expect(task.briefIds).toHaveLength(1);
      expect(text).toContain("Warehouse:");
      await effects.emit({
        situation: { cause: "reply" },
        content: `Warehouse: ${inbound.match(/warehouse is (\w+)/)![1]}`,
      });
    }
    return { outcome: "completed" };
  };
  await exercise("batch-consolidated-instructions", {
    writer: deliveries,
    dispatcher: deliveries,
  });
});

it("observes refusal and approval on separate batch applications with one direct quantity observation", async () => {
  const observations: string[] = [];
  const worker: RoleWorker = async (task, context, effects) => {
    const inbound = task.dialog.lastTurns[0]!.message;
    if (task.kind === "semantic") {
      const request = task.requests[0]!;
      if (request.kind !== "observation")
        throw new Error("Expected one observation.");
      observations.push(request.cell);
      const approval = request.cell === "approved";
      expect(task.activeInstruction?.phase).toBe(
        approval ? "postcheck" : undefined,
      );
      const value = approval
        ? task.dialog.lastTurns.at(-1)!.message.startsWith("Yes,")
        : Number(inbound.match(/(\d+) units/)![1]);
      return {
        outcome: "completed",
        semantic: {
          observations: { [request.briefId]: { status: "resolved", value } },
        },
      };
    }
    const text = renderInstructionTaskText(task, context, { kind: "host" });
    if (task.role === "reviewer") {
      await effects.emit({
        situation: { cause: "question" },
        content: text.match(/exactly "([^"]+)"/)![1]!,
      });
    } else {
      const content =
        task.role === "writer"
          ? `Order received: ${inbound.match(/ORD-\d+/)![0]}`
          : text.match(/exactly "([^"]+)"/)![1]!;
      await effects.emit({ situation: { cause: "reply" }, content });
    }
    return { outcome: "completed" };
  };
  await exercise("batch-independent-loop", {
    writer: worker,
    reviewer: worker,
    coordinator: worker,
  });
  expect(observations).toEqual(["quantity", "approved", "approved"]);
});
