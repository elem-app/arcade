import { lstat, mkdir, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const testRoot = join(tmpdir(), "arcade-tests");

/** Reclaim temporary directories left by workers that exited before teardown. */
export default async function setup(): Promise<void> {
  await mkdir(testRoot, { recursive: true, mode: 0o700 });
  const root = await lstat(testRoot);
  if (
    !root.isDirectory() ||
    (process.getuid &&
      (root.uid !== process.getuid() || (root.mode & 0o022) !== 0))
  ) {
    throw new Error(`Unsafe Arcade test directory: ${testRoot}`);
  }

  for (const entry of await readdir(testRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const match = /^worker-([1-9]\d*)-[A-Za-z0-9]{6}$/.exec(entry.name);
    if (!match) continue;
    try {
      process.kill(Number(match[1]), 0);
    } catch (error) {
      // Only ESRCH proves the owner is gone. Keep live or inaccessible workers.
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") continue;
      await rm(join(testRoot, entry.name), { recursive: true, force: true });
    }
  }
}
