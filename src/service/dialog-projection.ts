import type { Dialog, DialogTurn, ProjectDialog } from "@elem-app/arc/runtime";

import { DEFAULT_WORKER_ROLE } from "../constants.js";
import { roleFromHostParams } from "../instructions/worker-role.js";
import type { HistoryMessage, HistoryParty } from "../types/history.js";
import type { InboundAudience, InboundMessage } from "../types/messaging.js";

/** One immutable history boundary shared by runtime reads and the resulting tasks. */
export type DialogSnapshot = {
  readonly historyLength: number;
  readonly projectDialog: ProjectDialog;
  readonly forRole: (role: string) => Dialog;
};

export function bindDialogSnapshot(
  history: readonly HistoryMessage[],
): DialogSnapshot {
  // A live session appends to this array. Even a role first read later sees this boundary.
  const historyLength = history.length;
  const cache = new Map<string, Dialog>();
  const forRole = (role: string): Dialog => {
    let dialog = cache.get(role);
    if (!dialog) {
      dialog = projectDialog(history, { role }, historyLength);
      cache.set(role, dialog);
    }
    return dialog;
  };
  return {
    historyLength,
    projectDialog: (params) => forRole(roleFromHostParams(params)),
    forRole,
  };
}

/**
 * Project the flat per-run history log into a per-role `Dialog` snapshot
 * compatible with the arc runtime contract.
 *
 * Every history entry has a `from` and a `to` party. Visibility and role mapping
 * for a worker role `X` follow this table:
 *
 * | from                  | to                    | visible to | dialog role             |
 * | --------------------- | --------------------- | ---------- | ----------------------- |
 * | originator            | arcade                | all roles  | user                    |
 * | originator            | role R                | role R     | user                    |
 * | audience N (unscoped) | arcade                | all roles  | self (forwarded from N) |
 * | audience N (ofRole R) | role R                | role R     | self (forwarded from N) |
 * | role R                | originator            | role R     | self                    |
 * | role R                | audience N (ofRole R) | role R     | self                    |
 *
 * The rules behind the table:
 * - Anything addressed `to` the arcade sentinel is run-level and universally
 *   visible. The originator and an unscoped audience both speak to arcade, so
 *   their turns reach every role. This is the only source of universal
 *   visibility — being the originator party does not by itself grant it.
 * - Otherwise an entry is visible only to the role it names: a `role` party with
 *   `role === X`, or an `audience` party scoped to `X` via `ofRole`. A role's own
 *   outbound is therefore private to that role, so roles never see each other's
 *   replies — not even replies addressed to the originator.
 * - Only the originator maps to `user`; every other sender (a role's own
 *   utterances, audience replies, unscoped audiences) maps to `self`.
 * - A `self` turn whose `from` is a non-originator audience is that audience's
 *   words relayed into the run, not a role's own — whether scoped to a role or
 *   run-level to arcade. Its content is prefixed with `(forwarded from <audience>)`
 *   so the marker survives into the rendered prompt. The originator answering a
 *   worker question is instead routed to the asking role (the `originator -> role R`
 *   row) and stays `user` with no marker, since the principal speaks directly.
 *
 * The `user`/`self` split is authorship-only: it is driven by the entry's `from`
 * party alone, never its recipient, so an originator-sourced turn is always
 * `user` even if it were ever addressed straight to a role. Backends render these
 * turns as literal prompt text, not as LLM conversation roles, so the label is a
 * stable authorship marker rather than a transport-level `assistant`/`user` role.
 */
export function projectDialog(
  entries: readonly HistoryMessage[],
  view: { role: string },
  end = entries.length,
): Dialog {
  const turns: DialogTurn[] = [];
  for (let index = 0; index < end; index++) {
    const entry = entries[index]!;
    if (!isVisibleTo(entry, view.role)) continue;
    const forwardedFrom = forwardedAudienceName(entry);
    turns.push({
      role: isOriginatorSpeech(entry) ? "user" : "self",
      message:
        forwardedFrom === undefined
          ? entry.content
          : `(forwarded from ${forwardedFrom}) ${entry.content}`,
    });
  }
  return {
    lastTurns: turns,
    cursor: cursorForTurns(turns),
    // The default worker role's view is spelled as absence: cursors stamped
    // from it stay comparable with unstamped cursors persisted before views
    // existed, and the runtime never learns the default role's name.
    ...(view.role === DEFAULT_WORKER_ROLE ? {} : { view: view.role }),
  };
}

/**
 * The audience name to mark a relayed turn with, or `undefined` when the entry
 * is not from a non-originator audience. Such turns carry an audience's words
 * into the run rather than a role's own speech, so the projected `self` content
 * is tagged with the originating audience — whether the audience is scoped to a
 * role or speaks run-level to arcade.
 */
function forwardedAudienceName(entry: HistoryMessage): string | undefined {
  if (entry.from.kind === "audience" && entry.from.name !== "originator") {
    return entry.from.name;
  }
  return undefined;
}

function isVisibleTo(entry: HistoryMessage, role: string): boolean {
  return partyVisibleTo(entry.from, role) || partyVisibleTo(entry.to, role);
}

function partyVisibleTo(party: HistoryParty, role: string): boolean {
  // The arcade sentinel marks a run-level entry visible to every role.
  if (party.kind === "arcade") return true;
  if (party.kind === "role") return party.role === role;
  // Audiences are visible only to the role they are scoped to. An unscoped
  // audience (no `ofRole`, including the originator) names no role, so it reaches
  // a worker role only via the arcade sentinel on the entry's other party, never
  // through this branch.
  return party.ofRole === role;
}

function isOriginatorSpeech(entry: HistoryMessage): boolean {
  return (
    entry.from.kind === "audience" &&
    entry.from.name === "originator" &&
    entry.from.ofRole === undefined
  );
}

function cursorForTurns(turns: readonly DialogTurn[]): Dialog["cursor"] {
  let user = 0;
  let self = 0;
  for (const turn of turns) {
    if (turn.role === "user") user += 1;
    else self += 1;
  }
  return { user, self };
}

/**
 * Map an inbound message into a flat history entry.
 *
 * Originator speech carries no `ofRole` and addresses the run-level sentinel; a
 * non-originator audience is scoped to the role whose work introduced it.
 */
export function inboundHistoryMessage(message: InboundMessage): HistoryMessage {
  if (message.audience && message.audience.name !== "originator") {
    return {
      from: {
        kind: "audience",
        name: message.audience.name,
        ...(message.audience.ofRole ? { ofRole: message.audience.ofRole } : {}),
      },
      to: message.audience.ofRole
        ? { kind: "role", role: message.audience.ofRole }
        : { kind: "arcade" },
      content: message.content,
    };
  }
  return {
    from: { kind: "audience", name: "originator" },
    to: { kind: "arcade" },
    content: message.content,
  };
}

/**
 * Map an inbound answer to a pending question into a history entry addressed to
 * the asking role.
 *
 * An answer replies to whoever asked, so it is routed to `askerRole` rather than
 * the run-level sentinel: the originator's answer becomes `originator -> role`
 * (a `user` turn private to the asker) and an audience's answer becomes
 * `audience -> role` (a forwarded `self` turn).
 */
export function answerHistoryMessage(
  content: string,
  audience: InboundAudience,
  askerRole: string,
): HistoryMessage {
  return {
    from: { kind: "audience", ...audience },
    to: { kind: "role", role: askerRole },
    content,
  };
}
