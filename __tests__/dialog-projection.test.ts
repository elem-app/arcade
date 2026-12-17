import { mkdtemp, open, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { DEFAULT_WORKER_ROLE } from "../src/constants.js";
import {
  answerHistoryMessage,
  bindDialogSnapshot,
  inboundHistoryMessage,
  projectDialog,
} from "../src/service/dialog-projection.js";
import type { HistoryCursor } from "../src/storage/base.js";
import { InMemoryHistoryStore } from "../src/storage/in-memory.js";
import { JsonFileHistoryStore } from "../src/storage/json-file.js";
import type { HistoryEntry } from "../src/types/history.js";

const NOW = "2026-05-21T00:00:00.000Z";

function entry(partial: Partial<HistoryEntry>): HistoryEntry {
  return {
    at: NOW,
    content: "",
    from: { kind: "arcade" },
    to: { kind: "arcade" },
    ...partial,
  };
}

describe("projectDialog", () => {
  it("keeps a lazy role projection at the captured history end", () => {
    const log = [entry({ content: "first" })];
    const initial = bindDialogSnapshot(log);
    log.push(entry({ content: "later" }));
    expect(initial.historyLength).toBe(1);
    expect(initial.forRole("reviewer").lastTurns).toEqual([
      { role: "self", message: "first" },
    ]);
    expect(bindDialogSnapshot(log).forRole("reviewer").lastTurns).toHaveLength(
      2,
    );
  });

  it("maps originator-inbound entries to user-side dialog turns", () => {
    const entries: HistoryEntry[] = [
      entry({
        from: { kind: "audience", name: "originator" },
        to: { kind: "arcade" },
        content: "hi",
      }),
    ];

    const dialog = projectDialog(entries, { role: "researcher" });
    expect(dialog.lastTurns).toEqual([{ role: "user", message: "hi" }]);
    expect(dialog.cursor).toEqual({ user: 1, self: 0 });
  });

  it("routes a role's outbound to originator as self speech for that role", () => {
    const entries: HistoryEntry[] = [
      entry({
        from: { kind: "audience", name: "originator" },
        to: { kind: "arcade" },
        content: "go",
      }),
      entry({
        from: { kind: "role", role: "researcher" },
        to: { kind: "audience", name: "originator" },
        content: "doing it",
      }),
    ];

    const dialog = projectDialog(entries, { role: "researcher" });
    expect(dialog.lastTurns).toEqual([
      { role: "user", message: "go" },
      { role: "self", message: "doing it" },
    ]);
    expect(dialog.cursor).toEqual({ user: 1, self: 1 });
  });

  it("keeps a role's reply to the originator private to that role", () => {
    const entries = [
      entry({
        from: { kind: "audience", name: "originator" },
        to: { kind: "arcade" },
        content: "go",
      }),
      entry({
        from: { kind: "role", role: "researcher" },
        to: { kind: "audience", name: "originator" },
        content: "researcher reply",
      }),
    ];

    // Another role sees the principal's turn but not the researcher's reply —
    // roles do not interfere with each other's outbound.
    const otherDialog = projectDialog(entries, { role: "scribbler" });
    expect(otherDialog.lastTurns).toEqual([{ role: "user", message: "go" }]);
  });

  it("treats an unscoped audience reply to arcade as universally visible self speech", () => {
    const entries = [
      entry({
        from: { kind: "audience", name: "broadcast" },
        to: { kind: "arcade" },
        content: "run-level notice",
      }),
    ];

    for (const role of ["researcher", "scribbler"]) {
      expect(projectDialog(entries, { role }).lastTurns).toEqual([
        {
          role: "self",
          message: "(forwarded from broadcast) run-level notice",
        },
      ]);
    }
  });

  it("hides audience-scoped traffic from unrelated roles", () => {
    const entries = [
      entry({
        from: { kind: "audience", name: "originator" },
        to: { kind: "arcade" },
        content: "go",
      }),
      entry({
        from: { kind: "role", role: "scribbler" },
        to: { kind: "audience", name: "supervisor", ofRole: "scribbler" },
        content: "need sign-off",
      }),
      entry({
        from: { kind: "audience", name: "supervisor", ofRole: "scribbler" },
        to: { kind: "role", role: "scribbler" },
        content: "approved",
      }),
    ];

    const scribblerDialog = projectDialog(entries, { role: "scribbler" });
    expect(scribblerDialog.lastTurns).toEqual([
      { role: "user", message: "go" },
      { role: "self", message: "need sign-off" },
      { role: "self", message: "(forwarded from supervisor) approved" },
    ]);

    const otherDialog = projectDialog(entries, { role: "researcher" });
    expect(otherDialog.lastTurns).toEqual([{ role: "user", message: "go" }]);
  });

  it("treats originator speech as universally visible across roles", () => {
    const entries = [
      entry({
        from: { kind: "audience", name: "originator" },
        to: { kind: "arcade" },
        content: "hello",
      }),
    ];
    expect(projectDialog(entries, { role: "a" }).lastTurns).toHaveLength(1);
    expect(projectDialog(entries, { role: "b" }).lastTurns).toHaveLength(1);
  });

  it("marks an audience reply to a role as forwarded but leaves the role's own outbound unmarked", () => {
    const entries = [
      entry({
        from: { kind: "role", role: "scribbler" },
        to: { kind: "audience", name: "supervisor", ofRole: "scribbler" },
        content: "need sign-off",
      }),
      entry({
        from: { kind: "audience", name: "supervisor", ofRole: "scribbler" },
        to: { kind: "role", role: "scribbler" },
        content: "approved",
      }),
    ];

    const dialog = projectDialog(entries, { role: "scribbler" });
    expect(dialog.lastTurns).toEqual([
      { role: "self", message: "need sign-off" },
      { role: "self", message: "(forwarded from supervisor) approved" },
    ]);
  });

  it("routes an originator answer to the asking role as private user speech", () => {
    const entries = [
      answerHistoryMessage(
        "yes, proceed",
        { name: "originator" },
        "researcher",
      ),
    ];

    expect(projectDialog(entries, { role: "researcher" }).lastTurns).toEqual([
      { role: "user", message: "yes, proceed" },
    ]);
    // Another role does not see a reply directed at the asker.
    expect(
      projectDialog(entries, { role: "scribbler" }).lastTurns,
    ).toHaveLength(0);
  });

  it("forwards an audience answer to the asking role as marked self speech", () => {
    const entries = [
      answerHistoryMessage(
        "approved",
        { name: "supervisor", ofRole: "researcher" },
        "researcher",
      ),
    ];

    expect(projectDialog(entries, { role: "researcher" }).lastTurns).toEqual([
      { role: "self", message: "(forwarded from supervisor) approved" },
    ]);
  });

  it("keeps a role's private outbound and private answer out of another role's dialog", () => {
    const entries = [
      entry({
        from: { kind: "audience", name: "originator" },
        to: { kind: "arcade" },
        content: "go",
      }),
      entry({
        from: { kind: "role", role: "researcher" },
        to: { kind: "audience", name: "supervisor", ofRole: "researcher" },
        content: "researcher-private-outbound",
      }),
      answerHistoryMessage(
        "researcher-private-answer",
        { name: "supervisor", ofRole: "researcher" },
        "researcher",
      ),
    ];

    const researcher = projectDialog(entries, { role: "researcher" })
      .lastTurns.map((turn) => turn.message)
      .join("\n");
    expect(researcher).toContain("researcher-private-outbound");
    expect(researcher).toContain("researcher-private-answer");

    // The unrelated role sees only the shared originator turn — neither the
    // private outbound nor the private answer leaks across roles.
    expect(projectDialog(entries, { role: "scribbler" }).lastTurns).toEqual([
      { role: "user", message: "go" },
    ]);
  });
});

describe("InMemoryHistoryStore", () => {
  it("resumes in-memory history through its captured end after later appends", async () => {
    const store = new InMemoryHistoryStore();
    const run = "arc-run:memory";
    expect(await store.endCursor(run)).toEqual({ turn: 0 });
    await store.appendEntry(run, entry({ content: "one" }));
    const start = await store.endCursor(run);
    await store.appendEntry(run, entry({ content: "two" }));
    const end = await store.endCursor(run);
    await store.appendEntry(run, entry({ content: "later" }));
    const rows = [];
    for await (const row of store.readEntries(run, start, end)) rows.push(row);
    expect(rows).toEqual([{ entry: entry({ content: "two" }) }]);
  });

  it("returns entries in append order per Arc run", async () => {
    const store = new InMemoryHistoryStore();
    await store.appendEntry("arc-run:r1", entry({ content: "one" }));
    await store.appendEntry("arc-run:r1", entry({ content: "two" }));
    await store.appendEntry("arc-run:r2", entry({ content: "other" }));

    expect(
      (await store.listEntries("arc-run:r1")).map((e) => e.content),
    ).toEqual(["one", "two"]);
    expect(
      (await store.listEntries("arc-run:r2")).map((e) => e.content),
    ).toEqual(["other"]);
  });
});

it("seeks directly to saved file history cursors across formats after reopening", async () => {
  const dir = await mkdtemp(join(tmpdir(), "arcade-history-"));
  try {
    const run = "arc-run:file";
    const store = new JsonFileHistoryStore({ dir });
    expect(await store.endCursor(run)).toEqual({ byteOffset: 0 });
    const prefix = entry({ content: "prefix" });
    await store.appendEntry(run, prefix);
    const start = await store.endCursor(run);
    const middle = entry({ content: '🙂"\n'.repeat(6000) });
    const prefixBytes = Buffer.byteLength(JSON.stringify(prefix) + "\n");
    const endBytes =
      prefixBytes + Buffer.byteLength(JSON.stringify(middle) + "\n");
    const append = store.appendEntry(run, middle);
    const end = await store.endCursor(run);
    await append;
    await store.appendEntry(run, entry({ content: "tail" }));
    // Unreadable records outside the captured range must not be parsed.
    const [name] = await readdir(dir);
    const file = await open(join(dir, name!), "r+");
    try {
      await file.write(Buffer.from("!"), 0, 1, 0);
      await file.write(Buffer.from("!"), 0, 1, endBytes);
    } finally {
      await file.close();
    }
    const reopened = new JsonFileHistoryStore({ dir });
    const read = async (from: HistoryCursor | null, until: HistoryCursor) => {
      const rows = [];
      for await (const row of reopened.readEntries(run, from, until))
        rows.push(row);
      return rows;
    };
    expect(await read(start, end)).toEqual([{ entry: middle }]);
    expect(await read(prefixBytes, end)).toEqual([{ entry: middle }]);
    expect(await read(start, endBytes)).toEqual([{ entry: middle }]);
    expect(await read(end, end)).toEqual([]);
    await expect(read({ byteOffset: prefixBytes + 1 }, end)).rejects.toThrow(
      RangeError,
    );
    await expect(read(start, { byteOffset: endBytes - 1 })).rejects.toThrow(
      RangeError,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("view stamping", () => {
  it("stamps non-default projections with the worker role as the view", () => {
    const entries = [entry({ content: "hello" })];
    const projected = projectDialog(entries, { role: "reviewer" });
    expect(projected.view).toBe("reviewer");
  });

  it("spells the default worker role's view as absence", () => {
    const entries = [entry({ content: "hello" })];
    const projected = projectDialog(entries, { role: DEFAULT_WORKER_ROLE });
    expect(projected.view).toBeUndefined();
    expect("view" in projected).toBe(false);
  });

  it("stamps inbound projections the same way", () => {
    const inboundForReviewer = projectDialog(
      [inboundHistoryMessage({ content: "hi" })],
      { role: "reviewer" },
    );
    expect(inboundForReviewer.view).toBe("reviewer");
    const inboundForDefault = projectDialog(
      [inboundHistoryMessage({ content: "hi" })],
      { role: DEFAULT_WORKER_ROLE },
    );
    expect(inboundForDefault.view).toBeUndefined();
  });
});
