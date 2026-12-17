import { InboundAudience } from "./messaging";

/**
 * Symbolic party identity used in flat per-run history entries.
 *
 * `audience` names a logical participant (e.g. `originator`, `supervisor`).
 * `ofRole` scopes a non-originator audience name to the agent role whose work
 * introduced that audience. Originator carries no `ofRole`.
 *
 * `role` identifies a specific agent role inside the run.
 *
 * `arcade` is the run-level Arcade sentinel used for inbound entries not
 * scoped to one role.
 */
export type HistoryParty =
  | ({ kind: "audience" } & InboundAudience)
  | { kind: "role"; role: string }
  | { kind: "arcade" };

/** A routed message before the host records its timestamp. */
export type HistoryMessage = {
  from: HistoryParty;
  to: HistoryParty;
  content: string;
};

/**
 * One entry in the flat per-run history log.
 *
 * Entries are append-only. Projection on read produces per-role `Dialog`
 * snapshots compatible with the arc runtime's `Dialog` shape.
 */
export type HistoryEntry = HistoryMessage & {
  at: string;
};
