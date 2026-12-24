import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, vi } from "vitest";

import { testRoot } from "./global-setup.js";

// Keep both fixture-owned directories and direct tmpdir() users under one owner.
const directory = await mkdtemp(join(testRoot, `worker-${process.pid}-`));
const key = process.platform === "win32" ? "TEMP" : "TMPDIR";
const previous = process.env[key];
vi.stubEnv(key, directory);
afterAll(async () => {
  vi.stubEnv(key, previous);
  await rm(directory, { recursive: true, force: true });
});
