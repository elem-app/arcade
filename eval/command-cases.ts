import { hmd } from "@elem-app/arc/host-utils";

import type { WorkerHubService } from "../src/service/worker-hub.js";
import type { CommandResult } from "../src/types/command.js";
import type { HostModule, HostModuleWork } from "../src/types/host-module.js";
import { registerEvalCleanup, writeEvalEvidence } from "./case-runtime.js";

/** One eval-only host operation, backed by a real command on its issued worker. */
export function createCommandModule(
  hub: WorkerHubService,
  command: Pick<HostModuleWork, "executable" | "args" | "stdin">,
  options: { deferred?: boolean; evidenceName: string },
) {
  const results: CommandResult[] = [];
  let admitted:
    | {
        arcRunId: string;
        signal: AbortSignal;
        work: HostModuleWork;
      }
    | undefined;
  const dispatch = async (): Promise<CommandResult> => {
    if (!admitted)
      throw new Error("Command fixture has no admitted host call.");
    const result = await hub.dispatchModuleWork(
      admitted.arcRunId,
      admitted.work,
      admitted.signal,
    );
    results.push(result);
    if (result.exitCode !== 0)
      throw new Error(`Eval command failed: ${JSON.stringify(result)}`);
    return result;
  };
  const module: HostModule = {
    declaration: hmd.define({ run: () => hmd.Str() }),
    submit: async (submissions, execution) => {
      for (const { call, worker, effects } of submissions) {
        // Activation restores resolved trigger calls into the action execution.
        if (
          effects.some(
            (effect) =>
              effect.hostCallOutcome.kind === "resolution" ||
              effect.hostCallOutcome.kind === "failure",
          )
        )
          continue;
        admitted = {
          ...execution,
          work: { ...command, ...worker, hostCallId: call.hostCallId },
        };
        const value = options.deferred ? "ready" : (await dispatch()).stdout;
        hub.enqueueModuleEffect(
          execution.arcRunId,
          {
            hostCallId: call.hostCallId,
            hostCallOutcome: { kind: "resolution", value },
          },
          execution.signal,
        );
      }
      return submissions.map(({ call }) => ({ hostCallId: call.hostCallId }));
    },
  };
  registerEvalCleanup(() => writeEvalEvidence(options.evidenceName, results));
  return { module, dispatch, results };
}

/** An action resolves a command value before an instruction consumes it. */
export function commandActionArc(): string {
  return `"arc";
import Command from "host:commandEval";
function Main() {
  this.hostParams = { workerRole: "writer" };
  this.trigger = () => true;
  let value = Str();
  value.$set(Command.run());
  if (value != "") {
    $instruct(\`Reply to \${user} with exactly \${value}, with no additional text.\`);
  } else {
    $instruct(\`Reply to \${user} with exactly EMPTY_COMMAND_RESULT.\`);
  }
}`;
}

/** A command between nodes shares files without becoming a provider turn. */
export function commandBetweenRoutinesArc(privateToken: string): string {
  return `"arc";
import Command from "host:commandEval";
function Main() {
  this.hostParams = { workerRole: "writer" };
  this.trigger = () => true;
  let original = Artifact("original.txt");
  let transformed = Artifact("transformed.txt");
  let final = Artifact("final.txt");
  let memory = Artifact("memory.txt");
  $enter(Write);
  $enter(Read);
  function Write() {
    this.hostParams = { workerRole: "writer" };
    $instruct(\`Create \${original} containing exactly the payload from \${user}'s message. Remember <private-token>${privateToken}</private-token> in this provider conversation, but do not write or emit that token. Do not ask a question.\`);
    let receipt = Str();
    receipt.$set(Command.run());
  }
  function Read() {
    this.hostParams = { workerRole: "writer" };
    $instruct(\`Read \${transformed} and copy its complete contents verbatim into \${final}. Create \${memory}: if an earlier instruction in this provider conversation supplied a <private-token>, write exactly that token; otherwise write exactly NO_PRIOR_PROVIDER_CONTEXT. Do not infer a token or search files for one. Do not ask a question.\`);
  }
}`;
}

/** A queued command must wait until the audience answer releases the routine. */
export function commandWaitsForRoutineArc(): string {
  return `"arc";
import Command from "host:commandEval";
function Main() {
  this.hostParams = { workerRole: "writer" };
  this.trigger = () => true;
  let done = Artifact("routine-done.txt");
  let command = Artifact("command-done.txt");
  let final = Artifact("final.txt");
  if (Command.run() == "ready") {
    $instruct(\`Ask \${user} for the completion token and wait for their answer. Then write exactly their answer to \${done}.\`);
    $instruct(\`Read \${command} and copy its complete contents verbatim into \${final}. Do not ask a question.\`);
  }
}`;
}

/** Native eligibility controls trigger activation before an action run exists. */
export function commandTriggerArc(): string {
  return `"arc";
import Command from "host:commandEval";
function Main() {
  this.hostParams = { workerRole: "writer" };
  this.trigger = () => Command.run() == "allow";
  $instruct(\`Reply to \${user} with exactly COMMAND_TRIGGER_ACTIVATED.\`);
}`;
}
