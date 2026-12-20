import { mkdir } from "node:fs/promises";
import { join } from "node:path";

import { ArcHostService } from "../src/service/arc-host.js";
import { createSecretResolver } from "../src/service/secrets.js";
import { WorkEventService } from "../src/service/work-events.js";
import {
  InMemoryArcHostStore,
  InMemoryHistoryStore,
  InMemoryWorkerHubStore,
  InMemoryWorkEventStore,
} from "../src/storage/in-memory.js";
import { FileRoutineDiagnosticsStore } from "../src/storage/routine-diagnostics.js";
import {
  createEvalFixtureDirectory,
  createEvalLogger,
  expect,
} from "./case-runtime.js";
import {
  createWorkerHubEvalRuntime,
  registerPermissionAutoAllow,
} from "./eval-config.js";
import { ownedSubmissionEvents } from "./submission-events.js";
import { EVAL_CLAUDE_SDK_MODEL, EVAL_OPENAI_SDK_MODEL } from "./targets.js";

/** Start a contained general SDK fixture with action workers on the selected backend. */
export async function createSdkFixture(
  target: "claude-sdk" | "openai-sdk",
  label: string,
  prefix: string,
) {
  const root = await createEvalFixtureDirectory(`${prefix}-${label}-`);
  const workspace = join(root, "workspace");
  await mkdir(workspace);
  const logger = createEvalLogger(`${label}-`);
  const routineStore = new InMemoryWorkerHubStore();
  const workEvents = new WorkEventService(new InMemoryWorkEventStore(), logger);
  const store = new InMemoryArcHostStore();
  const host = new ArcHostService({
    historyStore: new InMemoryHistoryStore(),
    store,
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
  return {
    host,
    hub,
    workspace,
    store,
    submit(content: string) {
      return ownedSubmissionEvents(hub, {
        content,
        metadata: { principal: "eval-user" },
      });
    },
    async complete(arcRunId: string, check?: () => void) {
      await waitFor(async () => {
        check?.();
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

/** Poll observable fixture state until the next expected outcome. */
export async function waitFor<T>(
  read: () => T | undefined | Promise<T | undefined>,
  description = "SDK eval outcome",
): Promise<T> {
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    const value = await read();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for ${description}.`);
}
