import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { LocalWorkerExecution } from "../src/backends/local-worker-execution.js";
import type { CommandInput } from "../src/types/command.js";
import { deferred } from "./helpers.js";

function input(
  script: string,
  overrides: Partial<CommandInput> = {},
): CommandInput {
  return {
    arcRunId: "run",
    hostCallId: "call",
    role: "role",
    contextKey: "key",
    executable: process.execPath,
    args: ["-e", script],
    signal: new AbortController().signal,
    workspacePath: process.cwd(),
    workspaceBundle: {},
    ...overrides,
  };
}

describe("Local worker commands", () => {
  it("captures argv stdin stdout stderr and nonzero status with the configured cwd", async () => {
    const cwd = process.cwd();
    const directory = await mkdtemp(join(tmpdir(), "arcade-command-"));
    const execution = new LocalWorkerExecution({ cwd: directory });
    try {
      const result = await execution.command(
        input(
          'let text=""; process.stdin.setEncoding("utf8"); process.stdin.on("data", c=>text+=c); process.stdin.on("end",()=>{console.log(JSON.stringify([process.cwd(),process.argv[1],text])); process.stderr.write("diagnostic"); process.exitCode=7;});',
          {
            stdin: "hello €",
            args: [
              "-e",
              'let text=""; process.stdin.setEncoding("utf8"); process.stdin.on("data", c=>text+=c); process.stdin.on("end",()=>{console.log(JSON.stringify([process.cwd(),process.argv[1],text])); process.stderr.write("diagnostic"); process.exitCode=7;});',
              "literal $(echo unsafe)",
            ],
          },
        ),
      );
      expect(result).toMatchObject({
        exitCode: 7,
        signal: null,
        stderr: "diagnostic",
      });
      expect(JSON.parse(result.stdout)).toEqual([
        await realpath(directory),
        "literal $(echo unsafe)",
        "hello €",
      ]);
      expect(process.cwd()).toBe(cwd);
    } finally {
      await execution.stop();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("returns an OS termination signal separately from input cancellation", async () => {
    const execution = new LocalWorkerExecution();
    try {
      expect(
        await execution.command(input('process.kill(process.pid,"SIGTERM");')),
      ).toMatchObject({ exitCode: null, signal: "SIGTERM" });
    } finally {
      await execution.stop();
    }
  });

  it.each(["timeout", "output"] as const)(
    "rejects %s limits after process cleanup",
    async (kind) => {
      const execution = new LocalWorkerExecution({
        timeoutMs: kind === "timeout" ? 1000 : 5000,
        outputBytes: 128,
        killGraceMs: 20,
      });
      try {
        await expect(
          execution.command(
            input(
              kind === "timeout"
                ? "setInterval(()=>{},1000);"
                : 'process.stdout.write("x".repeat(1024));setInterval(()=>{},1000);',
            ),
          ),
        ).rejects.toThrow(kind === "timeout" ? "timed out" : "output limit");
        expect(
          (await execution.command(input('process.stdout.write("next");')))
            .stdout,
        ).toBe("next");
      } finally {
        await execution.stop();
      }
    },
  );

  it("aborts owned descendants and drains direct-use shutdown", async () => {
    const execution = new LocalWorkerExecution({ killGraceMs: 20 });
    const controller = new AbortController();
    const ready = deferred<number>();
    const closed = deferred();
    const sockets = new Set<Socket>();
    const listener = createServer((socket) => {
      sockets.add(socket);
      let line = "";
      socket.setEncoding("utf8");
      socket.on("error", ready.reject);
      socket.on("data", (chunk) => {
        line += chunk;
        if (!line.includes("\n")) return;
        const pid = Number(line);
        if (!/^[1-9][0-9]*\n$/.test(line) || !Number.isSafeInteger(pid))
          ready.reject(new Error("Invalid descendant PID"));
        else ready.resolve(pid);
      });
      socket.once("close", () => {
        ready.reject(new Error("Descendant disconnected before sending PID"));
        closed.resolve();
      });
    });
    listener.maxConnections = 1;
    const watchdog = setTimeout(
      () => ready.reject(new Error("Descendant did not send its PID")),
      4000,
    );
    try {
      listener.listen(0, "127.0.0.1");
      await once(listener, "listening");
      const address = listener.address();
      if (!address || typeof address === "string")
        throw new Error("Missing loopback port");
      const descendant = `process.on("SIGTERM",()=>{});const socket=require("node:net").connect(${address.port},"127.0.0.1",()=>socket.write(process.pid+"\\n"));setInterval(()=>{},1000);`;
      const pending = execution.command(
        input(
          `const {spawn}=require("node:child_process"); spawn(process.execPath,["-e",${JSON.stringify(descendant)}],{stdio:"inherit"});setInterval(()=>{},1000);`,
          { signal: controller.signal },
        ),
      );
      const descendantPid = await Promise.race([
        ready.promise,
        pending.then(() => {
          throw new Error("Command ended before descendant readiness");
        }),
      ]);
      clearTimeout(watchdog);
      const rejected = expect(pending).rejects.toThrow("cancelled");
      await execution.stop();
      await Promise.all([rejected, closed.promise]);
      // A killed orphan can remain as a zombie until the OS reaps it.
      let state = "";
      try {
        state = execFileSync(
          "ps",
          ["-o", "stat=", "-p", String(descendantPid)],
          { encoding: "utf8" },
        ).trim();
      } catch (error) {
        if ((error as { status?: number }).status !== 1) throw error;
      }
      expect(state === "" || state.startsWith("Z")).toBe(true);
      expect(controller.signal.aborted).toBe(false);
      await expect(execution.command(input(""))).rejects.toThrow("stopped");
    } finally {
      clearTimeout(watchdog);
      for (const socket of sockets) socket.destroy();
      listener.close();
      await execution.stop();
    }
  });

  it("rejects spawn failure without publishing command payloads", async () => {
    const execution = new LocalWorkerExecution();
    try {
      await expect(
        execution.command(
          input("", { executable: "/missing/command-secret-sentinel" }),
        ),
      ).rejects.toThrow(/^Command could not start\.$/);
    } finally {
      await execution.stop();
    }
  });
});

it.each(["claude", "openai"] as const)(
  "runs %s factory commands without entering the model or writing continuity",
  async (provider) => {
    const {
      createClaudeSdkBackendForTesting,
      createOpenAiSdkBackendForTesting,
    } = await import("../src/testing/backends.js");
    const { createArcadeLogger } = await import("../src/testing.js");
    const { vi } = await import("vitest");
    const model = vi.fn(() => {
      throw new Error("Model must not run for commands.");
    });
    const backend =
      provider === "claude"
        ? createClaudeSdkBackendForTesting({ query: model, startup: model })
        : createOpenAiSdkBackendForTesting({ run: model });
    const state = {
      get: vi.fn(async () => undefined),
      put: vi.fn(async () => {}),
    };
    const worker = await backend.createWorker(
      { logger: createArcadeLogger(), state },
      { kind: "default", backend: `${provider}-sdk`, cwd: process.cwd() },
    );
    try {
      expect(
        (await worker.command!(input('process.stdout.write("factory");')))
          .stdout,
      ).toBe("factory");
      expect(model).not.toHaveBeenCalled();
      expect(state.put).not.toHaveBeenCalled();
    } finally {
      await worker.stop?.();
    }
  },
);
