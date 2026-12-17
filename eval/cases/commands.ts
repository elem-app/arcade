import { parse } from "@elem-app/arc/parser";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { ArcHostService } from "../../src/service/arc-host.js";
import { createSecretResolver } from "../../src/service/secrets.js";
import { WorkEventService } from "../../src/service/work-events.js";
import {
  InMemoryArcHostStore,
  InMemoryHistoryStore,
  InMemoryWorkerHubStore,
  InMemoryWorkEventStore,
} from "../../src/storage/in-memory.js";
import { FileRoutineDiagnosticsStore } from "../../src/storage/routine-diagnostics.js";
import type { HostModuleWork } from "../../src/types/host-module.js";
import type { OutboundMessage } from "../../src/types/messaging.js";
import { CASES } from "../case-definitions.js";
import {
  createEvalFixtureDirectory,
  createEvalLogger,
  defineManagedEvalGroup,
  expect,
  selectedEvalCaseId,
} from "../case-runtime.js";
import {
  commandActionArc,
  commandBetweenRoutinesArc,
  commandTriggerArc,
  commandWaitsForRoutineArc,
  createCommandModule,
} from "../command-cases.js";
import {
  collectLifecycle,
  createWorkerHubEvalRuntime,
  firstActivation,
  registerPermissionAutoAllow,
  submitCorrelatedAnswer,
  trackUnexpectedQuestions,
} from "../eval-config.js";
import { ownedSubmissionEvents } from "../submission-events.js";
import { EVAL_CLAUDE_SDK_MODEL, EVAL_OPENAI_SDK_MODEL } from "../targets.js";

type Target = "claude-sdk" | "openai-sdk";

for (const target of ["claude-sdk", "openai-sdk"] as const) {
  defineManagedEvalGroup(
    {
      target,
      cases: [
        CASES.commandActionResult,
        CASES.commandBetweenRoutines,
        CASES.commandWaitsForRoutine,
        CASES.commandTriggerResult,
      ],
      timeoutMs: 600_000,
      requires: ["instruction-work", "session-continuity", "filesystem"],
    },
    async () => {
      switch (selectedEvalCaseId()) {
        case CASES.commandActionResult.id:
          return actionResult(target);
        case CASES.commandBetweenRoutines.id:
          return betweenRoutines(target);
        case CASES.commandWaitsForRoutine.id:
          return waitsForRoutine(target);
        case CASES.commandTriggerResult.id:
          return triggerResult(target);
        default:
          throw new Error("Unknown command eval.");
      }
    },
  );
}

async function setup(target: Target, label: string) {
  const root = await createEvalFixtureDirectory(`commands-${label}-`);
  const workspace = join(root, "workspace");
  await mkdir(workspace);
  const logger = createEvalLogger(`${label}-`);
  const routineStore = new InMemoryWorkerHubStore();
  const workEvents = new WorkEventService(new InMemoryWorkEventStore(), logger);
  const host = new ArcHostService({
    historyStore: new InMemoryHistoryStore(),
    store: new InMemoryArcHostStore(),
    executionControl: routineStore,
    workEvents,
    artifactRoot: join(root, "artifacts"),
    logger,
  });
  const hub = await createWorkerHubEvalRuntime({
    evidencePrefix: `${label}-`,
    arcHost: host,
    routineStore,
    workEvents,
    logger,
    routineDiagnosticsStore: new FileRoutineDiagnosticsStore(
      join(root, "routine-diagnostics"),
    ),
    bindings: { default: target, roles: { writer: target } },
    fastTriggerBackend: null,
    claudeSdkOptions: { model: EVAL_CLAUDE_SDK_MODEL, timeoutMs: 180_000 },
    openAiSdkOptions: {
      model: EVAL_OPENAI_SDK_MODEL,
      timeoutMs: 180_000,
      apiKeySecret: "openai.api_key",
      secretResolver: createSecretResolver({
        provider: "env",
        env: { "openai.api_key": "ARCADE_OPENAI_API_KEY" },
      }),
    },
  });
  registerPermissionAutoAllow(hub);
  const replies: OutboundMessage[] = [];
  hub.registerOutboundHandler(
    { role: "writer", audience: "*", cause: "reply" },
    (message) => {
      replies.push(message);
    },
  );
  return {
    host,
    hub,
    workspace,
    replies,
    async register(
      source: string,
      command: Pick<HostModuleWork, "executable" | "args" | "stdin">,
      isolation: "role" | "node" = "role",
      deferred = false,
    ) {
      const fixture = createCommandModule(hub, command, {
        deferred,
        evidenceName: `${label}-commands.json`,
      });
      await host.registerHostModule("commandEval", fixture.module);
      await host.registerArc(
        `command-${label}`,
        parse(source),
        { workspaceScope: "arc", contextIsolation: isolation, bundle: {} },
        { workspacePath: workspace },
      );
      return fixture;
    },
    submit(content: string) {
      return ownedSubmissionEvents(hub, {
        content,
        metadata: { principal: "eval-user" },
      });
    },
    async complete(arcRunId: string) {
      await waitFor(async () => {
        const view = await host.getRunView(arcRunId);
        if (view?.stage !== "actioning" || view.lifecycle === "active")
          return undefined;
        expect(view.lifecycle, "Arc reaches completion").toBe("completed");
        return true;
      });
      const failures = [];
      for await (const routine of routineStore.listRoutines())
        if (routine.arcRunId === arcRunId && routine.error)
          failures.push(routine.error);
      expect(failures, "no worker routine failed").toHaveLength(0);
    },
  };
}

function nodeCommand(script: string, stdin?: string) {
  return {
    executable: process.execPath,
    args: ["-e", script],
    ...(stdin === undefined ? {} : { stdin }),
  };
}

async function actionResult(target: Target) {
  const f = await setup(target, "action");
  const questions = trackUnexpectedQuestions(f.hub);
  const input = `payload-€-${randomUUID()}`;
  const fixture = await f.register(
    commandActionArc(),
    nodeCommand(
      'let text="";process.stdin.setEncoding("utf8");process.stdin.on("data",c=>text+=c);process.stdin.on("end",()=>process.stdout.write("command:"+text));',
      input,
    ),
  );
  const run = await firstActivation(f.submit("Run the command-backed action."));
  await f.complete(run);
  expect(fixture.results, "one successful command result").toEqual([
    { exitCode: 0, signal: null, stdout: `command:${input}`, stderr: "" },
  ]);
  expect(
    f.replies.map((message) => message.content),
    "agent consumes the host command value",
  ).toEqual([`command:${input}`]);
  expect(questions).toHaveLength(0);
}

async function betweenRoutines(target: Target) {
  for (const isolation of ["role", "node"] as const) {
    const f = await setup(target, `between-${isolation}`);
    const questions = trackUnexpectedQuestions(f.hub);
    const payload = `record-${randomUUID()}`;
    const token = `private-${randomUUID()}`;
    const fixture = await f.register(
      commandBetweenRoutinesArc(token),
      nodeCommand(
        'const fs=require("node:fs");const text=fs.readFileSync("original.txt","utf8");fs.writeFileSync("transformed.txt","command:"+text);process.stdout.write("updated");',
      ),
      isolation,
    );
    const run = await firstActivation(
      f.submit(`The exact payload is: ${payload}`),
    );
    await f.complete(run);
    expect(fixture.results.map((result) => result.stdout)).toEqual(["updated"]);
    expect(await readFile(join(f.workspace, "original.txt"), "utf8")).toBe(
      payload,
    );
    expect(await readFile(join(f.workspace, "transformed.txt"), "utf8")).toBe(
      `command:${payload}`,
    );
    expect(
      await readFile(join(f.workspace, "final.txt"), "utf8"),
      "agent reads command-produced workspace content",
    ).toBe(`command:${payload}`);
    expect(
      await readFile(join(f.workspace, "memory.txt"), "utf8"),
      `${isolation} provider context across a command`,
    ).toBe(isolation === "role" ? token : "NO_PRIOR_PROVIDER_CONTEXT");
    expect(questions).toHaveLength(0);
  }
}

async function waitsForRoutine(target: Target) {
  const f = await setup(target, "ordering");
  const questions: OutboundMessage[] = [];
  f.hub.registerOutboundHandler(
    { role: "writer", audience: "*", cause: "question" },
    (message) => {
      questions.push(message);
    },
  );
  const token = `answer-${randomUUID()}`;
  const fixture = await f.register(
    commandWaitsForRoutineArc(),
    nodeCommand(
      `const fs=require("node:fs");const text=fs.readFileSync("routine-done.txt","utf8");if(text!==${JSON.stringify(token)})throw new Error("Routine has not finished");fs.writeFileSync("command-done.txt","command:"+text);process.stdout.write("after-routine");`,
    ),
    "role",
    true,
  );
  const run = await firstActivation(f.submit("Run the ordered command check."));
  const question = await waitFor(async () => {
    if (questions[0]) return questions[0];
    const view = await f.host.getRunView(run);
    if (view?.stage === "actioning" && view.lifecycle !== "active")
      throw new Error(
        `Routine ended ${view.lifecycle} before asking its question.`,
      );
    return undefined;
  });
  expect(question.situation.audience).toBe("originator");
  const pending = fixture.dispatch();
  // Attach rejection handling immediately; inspect the actual outcome after answering.
  const outcome = pending.then(
    (result) => ({ result }),
    (error) => ({ error }),
  );
  expect(
    await readFile(join(f.workspace, "command-done.txt"), "utf8").catch(
      () => undefined,
    ),
    "command has not run while the audience answer is pending",
  ).toBeUndefined();
  await submitCorrelatedAnswer(f.hub, question, token);
  const settled = await outcome;
  if ("error" in settled) throw settled.error;
  expect(settled.result.stdout).toBe("after-routine");
  await f.complete(run);
  expect(questions, "exactly one correlated audience question").toHaveLength(1);
  expect(
    await readFile(join(f.workspace, "final.txt"), "utf8"),
    "successor runs after the command",
  ).toBe(`command:${token}`);
}

async function triggerResult(target: Target) {
  const f = await setup(target, "trigger");
  const questions = trackUnexpectedQuestions(f.hub);
  const eligibility = join(f.workspace, "eligibility.txt");
  await writeFile(eligibility, "deny");
  const fixture = await f.register(
    commandTriggerArc(),
    nodeCommand(
      `process.stdout.write(require("node:fs").readFileSync(${JSON.stringify(eligibility)},"utf8"));`,
    ),
  );
  const rejected = await collectLifecycle(f.submit("Check eligibility."));
  expect(
    rejected.filter((event) => event.kind === "activated"),
    "negative command result prevents activation",
  ).toHaveLength(0);
  expect(f.replies).toHaveLength(0);
  await writeFile(eligibility, "allow");
  const run = await firstActivation(f.submit("Check eligibility."));
  await f.complete(run);
  expect(fixture.results.map((result) => result.stdout)).toEqual([
    "deny",
    "allow",
  ]);
  expect(f.replies.map((message) => message.content)).toEqual([
    "COMMAND_TRIGGER_ACTIVATED",
  ]);
  expect(questions).toHaveLength(0);
}

async function waitFor<T>(
  read: () => T | undefined | Promise<T | undefined>,
): Promise<T> {
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    const value = await read();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Timed out waiting for command eval outcome.");
}
