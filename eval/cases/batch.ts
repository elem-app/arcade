import { parse } from "@elem-app/arc/parser";
import { randomInt } from "node:crypto";

import { arcRunKey } from "../../src/storage/base.js";
import type { OutboundMessage } from "../../src/types/messaging.js";
import {
  concurrentWorkersArc,
  consolidatedInstructionsArc,
  independentLoopArc,
} from "../batch-cases.js";
import { CASES } from "../case-definitions.js";
import {
  defineManagedEvalGroup,
  expect,
  selectedEvalCaseId,
} from "../case-runtime.js";
import {
  firstActivation,
  questionTexts,
  submitCorrelatedAnswer,
  trackUnexpectedQuestions,
} from "../eval-config.js";
import { createSdkFixture, waitFor } from "../sdk-fixture.js";

type Fixture = Awaited<ReturnType<typeof createSdkFixture>>;

for (const target of ["claude-sdk", "openai-sdk"] as const) {
  for (const [metadata, run] of [
    [CASES.batchConcurrentWorkers, concurrentWorkers],
    [CASES.batchConsolidatedInstructions, consolidatedInstructions],
    [CASES.batchIndependentLoop, independentLoop],
  ] as const) {
    defineManagedEvalGroup(
      {
        target,
        cases: [metadata],
        timeoutMs: 600_000,
        requires: ["instruction-work"],
      },
      async () => run(await createSdkFixture(target, metadata.id, "batch")),
    );
  }
}

function code(prefix: string) {
  return `${prefix}-${randomInt(10000, 100000)}`;
}

function reply(role: string, content: string, audience = "originator") {
  return { role, audience, content };
}

const questionFilter = { role: "*", audience: "*", cause: "question" };

async function start(f: Fixture, source: string, inbound: string) {
  const replies: Array<{
    role: string;
    audience: string;
    content: OutboundMessage["content"];
  }> = [];
  const questions: OutboundMessage[] = [];
  f.hub.registerOutboundHandler(
    { role: "*", audience: "*", cause: "reply" },
    ({ situation, content }) => {
      replies.push({
        role: situation.role,
        audience: situation.audience,
        content,
      });
    },
  );
  f.hub.registerOutboundHandler(questionFilter, (message) => {
    questions.push(message);
  });
  await f.host.registerArc(
    selectedEvalCaseId(),
    parse(source),
    { workspaceScope: "arc", contextIsolation: "role", bundle: {} },
    { workspacePath: f.workspace },
  );
  const id = await firstActivation(f.submit(inbound));
  const pending = () => f.hub.listAsks(id, questionFilter);
  async function until(description: string, ready: () => boolean) {
    await waitFor(async () => {
      if (ready()) return true;
      const view = await f.host.getRunView(id);
      if (view?.stage === "actioning" && view.lifecycle !== "active") {
        throw new Error(`Run ${view.lifecycle} before ${description}.`);
      }
      return undefined;
    }, description);
  }
  async function complete() {
    await f.complete(id, () => {
      if (questions.length > 2) throw new Error("Unexpected third question.");
    });
  }
  return { id, replies, questions, pending, until, complete };
}

async function concurrentWorkers(f: Fixture) {
  const run = await start(
    f,
    concurrentWorkersArc,
    "I'm arranging a shipment. Please collect my shipping and billing account codes separately and confirm each one back to me.",
  );
  await run.until(
    "both account questions are pending",
    () => run.questions.length >= 2,
  );
  const asks = run.pending();
  expect(
    asks.map((q) => q.situation.role).sort(),
    "both workers are waiting before either answer",
  ).toEqual(["billing", "shipping"]);
  expect(run.replies, "no confirmation before either answer").toEqual([]);
  function accountQuestion(role: string) {
    const ask = asks.find(
      (q) => q.situation.role === role && q.situation.audience === "originator",
    );
    if (!ask) throw new Error(`Missing ${role} question to the originator.`);
    const texts = questionTexts(ask.content);
    expect(texts, `one ${role} question`).toHaveLength(1);
    expect(
      texts.join(" ").toLowerCase(),
      `question identifies ${role}`,
    ).toContain(role);
    return ask;
  }
  const billing = accountQuestion("billing");
  const shipping = accountQuestion("shipping");
  const billCode = code("B");
  const shipCode = code("S");
  await submitCorrelatedAnswer(f.hub, billing, billCode);
  await run.until(
    "billing confirms its code",
    () => run.replies.length > 0 || run.questions.length > 2,
  );
  const billed = reply("billing", `Billing account: ${billCode}`);
  expect(run.replies, "only billing can confirm while shipping waits").toEqual([
    billed,
  ]);
  expect(
    run.pending().map((q) => q.metadata?.askId),
    "the original shipping question remains live",
  ).toEqual([shipping.metadata?.askId]);
  await submitCorrelatedAnswer(f.hub, shipping, shipCode);
  await run.complete();
  expect(run.questions).toHaveLength(2);
  expect(
    run.replies,
    "coordinator confirms after both private acknowledgements",
  ).toEqual([
    billed,
    reply("shipping", `Shipping account: ${shipCode}`),
    reply("coordinator", "Account collection complete."),
  ]);
}

async function consolidatedInstructions(f: Fixture) {
  const questions = trackUnexpectedQuestions(f.hub);
  const tracking = code("TR");
  const reference = code("RC");
  const warehouse = ["Berlin", "Paris", "Lisbon"][randomInt(3)];
  const run = await start(
    f,
    consolidatedInstructionsArc,
    `Shipment ${code("SH")} has tracking number ${tracking}. Its internal reconciliation reference is ${reference}. The dispatch warehouse is ${warehouse}.`,
  );
  await f.complete(run.id);
  expect(questions).toHaveLength(0);
  expect(run.replies, "exactly three deliveries").toHaveLength(3);
  expect(
    run.replies,
    "both writer obligations and the dispatcher reply reach their intended audiences",
  ).toEqual(
    expect.arrayContaining([
      reply("writer", `Tracking: ${tracking}`),
      reply("writer", `Reconciliation: ${reference}`, "supervisor"),
      reply("dispatcher", `Warehouse: ${warehouse}`),
    ]),
  );
}

async function independentLoop(f: Fixture) {
  const order = code("ORD");
  const quantity = randomInt(10, 100);
  const run = await start(
    f,
    independentLoopArc,
    `Prepare order ${order} for release. The requested quantity is ${quantity} units. I will provide release approval when asked.`,
  );
  async function cells() {
    const state = await f.store.getState(arcRunKey(run.id));
    return state?.traversals.find((t) => t.ref === state.arcRef)?.cells;
  }
  async function approvalQuestion(lap: number) {
    await run.until(
      `approval question ${lap} arrives`,
      () => run.questions.length >= lap,
    );
    const ask = run.questions[lap - 1]!;
    if (
      ask.situation.role !== "reviewer" ||
      ask.situation.audience !== "originator"
    ) {
      throw new Error("Expected a reviewer question to the originator.");
    }
    expect(questionTexts(ask.content), `approval question ${lap}`).toEqual([
      "Do you approve releasing this order now?",
    ]);
    return ask;
  }
  await submitCorrelatedAnswer(
    f.hub,
    await approvalQuestion(1),
    "No, keep the order on hold.",
  );
  const second = await approvalQuestion(2);
  const receipt = reply("writer", `Order received: ${order}`);
  expect(run.replies, "only the receipt has been sent after refusal").toEqual([
    receipt,
  ]);
  expect(
    await cells(),
    "Arc committed the refusal and quantity before requesting approval again",
  ).toMatchObject({ approved: false, quantity });
  await submitCorrelatedAnswer(
    f.hub,
    second,
    "Yes, I approve releasing the order now.",
  );
  await run.complete();
  expect(run.questions, "exactly two approval questions").toHaveLength(2);
  expect(
    await cells(),
    "approval changes and quantity remains committed",
  ).toMatchObject({ approved: true, quantity });
  expect(
    run.replies,
    "one receipt and a release confirmation using the observed quantity",
  ).toEqual([
    receipt,
    reply("coordinator", `Release approved for ${quantity} units.`),
  ]);
}
