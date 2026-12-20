import { expect, it } from "vitest";

import { InMemoryWorkerHubStore } from "../src/testing.js";
import { deferred } from "./helpers.js";
import { recorder } from "./signals.js";
import { observeCommits } from "./worker-hub-helpers.js";

it("matches independent observers across repeated and interleaved routine entries", async () => {
  const calls = recorder<string>();
  calls.record("a");
  const mark = calls.mark();
  const next = () => calls.after(mark, (value) => value === "a", "a");
  const first = next();
  calls.record("b");
  calls.record("a");
  expect(await Promise.all([first, next()])).toEqual([
    { position: 3, value: "a" },
    { position: 3, value: "a" },
  ]);
  const pending = calls.after(3, () => true, "next invocation");
  calls.close();
  await expect(pending).rejects.toThrow("next invocation");
  await expect(next()).rejects.toThrow("Closed");
});

it("reports only committed execution controls and restores the shared store", async () => {
  const store = new InMemoryWorkerHubStore();
  const release = deferred();
  const put = store.putExecutionControl.bind(store);
  const write: typeof put = async (control) => {
    await release.promise;
    if (control.arcRunId === "b") throw new Error("write failed");
    await put(control);
  };
  store.putExecutionControl = write;
  const commits = observeCommits(store);
  expect(observeCommits(store)).toBe(commits);
  const control = {
    arcRunId: "a",
    status: "running" as const,
    updatedAt: "now",
  };
  const saving = store.putExecutionControl(control);
  expect(commits.mark()).toBe(0);
  release.resolve();
  await saving;
  expect(await store.getExecutionControl("a")).toEqual(control);
  await expect(
    store.putExecutionControl({ ...control, arcRunId: "b" }),
  ).rejects.toThrow("write failed");
  expect(commits.values).toEqual([
    { kind: "control", arcRunId: "a", status: "running" },
  ]);
  commits.close();
  expect(store.putExecutionControl).toBe(write);
});
