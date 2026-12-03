import { spawn } from "node:child_process";

import type { CommandInput, CommandResult } from "../types/command.js";
import { assertHostModuleWork } from "../types/host-module.js";

/** Native process lifecycle owned by one local worker, including direct-use shutdown. */
export class LocalWorkerExecution {
  readonly #active = new Map<AbortController, Promise<CommandResult>>();
  #stopped = false;

  constructor(
    private readonly options: {
      cwd?: string;
      timeoutMs?: number;
      outputBytes?: number;
      killGraceMs?: number;
    } = {},
  ) {}

  /** Run buffered UTF-8 process work with bounded output and owned-group cleanup. */
  command(input: CommandInput): Promise<CommandResult> {
    if (this.#stopped)
      return Promise.reject(new Error("Worker command execution stopped."));
    if (process.platform === "win32")
      return Promise.reject(
        new Error("Native commands require Unix process groups."),
      );
    assertHostModuleWork(input);
    input.signal.throwIfAborted();
    const controller = new AbortController();
    const abort = () => controller.abort();
    input.signal.addEventListener("abort", abort, { once: true });
    const pending = this.#spawn({
      ...input,
      args: structuredClone(input.args),
      signal: controller.signal,
    });
    this.#active.set(controller, pending);
    const remove = () => {
      input.signal.removeEventListener("abort", abort);
      this.#active.delete(controller);
    };
    void pending.then(remove, remove);
    return pending;
  }

  /** Abort and drain every process before the worker stops. */
  async stop(): Promise<void> {
    this.#stopped = true;
    const pending = [...this.#active.values()];
    for (const controller of this.#active.keys()) controller.abort();
    await Promise.allSettled(pending);
  }

  #spawn(input: CommandInput): Promise<CommandResult> {
    return new Promise((resolve, reject) => {
      const stdout: Buffer[] = [],
        stderr: Buffer[] = [];
      let bytes = 0;
      let failure: Error | undefined;
      let closed = false;
      let exitCode: number | null = null;
      let exitSignal: string | null = null;
      let killing: ReturnType<typeof setTimeout> | undefined;
      const child = spawn(input.executable, [...(input.args ?? [])], {
        cwd: this.options.cwd ?? input.workspacePath,
        env: process.env,
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
      const killGroup = (signal: NodeJS.Signals): boolean => {
        if (!child.pid) return false;
        try {
          process.kill(-child.pid, signal);
          return true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
          // Keep waiting for close if the OS has not relinquished the process.
          failure ??= new Error("Command process cleanup failed.");
          return true;
        }
      };
      const finish = () => {
        if (!closed || killing) return;
        clearTimeout(deadline);
        input.signal.removeEventListener("abort", cancelled);
        if (failure) reject(failure);
        else
          resolve({
            exitCode,
            signal: exitSignal,
            stdout: Buffer.concat(stdout).toString("utf8"),
            stderr: Buffer.concat(stderr).toString("utf8"),
          });
      };
      const terminate = () => {
        if (killing) return;
        if (killGroup("SIGTERM")) {
          killing = setTimeout(() => {
            killGroup("SIGKILL");
            killing = undefined;
            finish();
          }, this.options.killGraceMs ?? 100);
        }
      };
      const fail = (message: string) => {
        failure ??= new Error(message);
        terminate();
      };
      const cancelled = () => fail("Command cancelled.");
      const deadline = setTimeout(
        () => fail("Command timed out."),
        this.options.timeoutMs ?? 60_000,
      );
      input.signal.addEventListener("abort", cancelled, { once: true });
      if (input.signal.aborted) cancelled();
      const capture = (target: Buffer[], chunk: Buffer) => {
        if (failure) return;
        bytes += chunk.length;
        if (bytes > (this.options.outputBytes ?? 1024 * 1024))
          fail("Command output limit exceeded.");
        else target.push(chunk);
      };
      child.stdout.on("data", (chunk) => capture(stdout, chunk));
      child.stderr.on("data", (chunk) => capture(stderr, chunk));
      child.on("error", () => fail("Command could not start."));
      child.stdin.on("error", () => fail("Command input failed."));
      child.stdout.on("error", () => fail("Command output failed."));
      child.stderr.on("error", () => fail("Command output failed."));
      child.on("close", (code, signal) => {
        closed = true;
        exitCode = code;
        exitSignal = signal;
        // Descendants may have closed their pipes yet remain in the owned group.
        terminate();
        finish();
      });
      child.stdin.end(input.stdin ?? "", "utf8");
    });
  }
}
