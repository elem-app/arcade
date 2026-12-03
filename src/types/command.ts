import type { ArcRunId } from "./core.js";
import type { HostModuleWork } from "./host-module.js";

/** Detached module work enriched with its execution environment. */
export type CommandInput = HostModuleWork & {
  arcRunId: ArcRunId;
  /** Linked cancellation; settle only after relinquishing the context. */
  signal: AbortSignal;
  workspacePath: string;
  workspaceBundle: Readonly<Record<string, string>>;
};

/** Buffered process output and terminal status; nonzero exits are results. */
export type CommandResult = {
  exitCode: number | null;
  /** OS termination signal, or null for a normal exit. */
  signal: string | null;
  stdout: string;
  stderr: string;
};

/** Validate a backend result before exposing it to a module. */
export function assertCommandResult(
  value: unknown,
): asserts value is CommandResult {
  const result = value as CommandResult | undefined;
  if (
    !result ||
    !(result.exitCode === null || Number.isInteger(result.exitCode)) ||
    !(
      result.signal === null ||
      (typeof result.signal === "string" && result.signal.length > 0)
    ) ||
    (result.exitCode === null) === (result.signal === null) ||
    typeof result.stdout !== "string" ||
    typeof result.stderr !== "string"
  )
    throw new TypeError("Invalid command result.");
}
