import type {
  ActionBrief,
  ActionReport,
  ArcRef,
  ArcTraversalSet,
  NodeRef,
  ProjectDialog,
  Runtime,
  TerminalBrief,
  TriggerBrief,
  TriggerReport,
} from "@elem-app/arc/runtime";
import { validateActionReport } from "@elem-app/arc/runtime";

import type { ReplayStore } from "../storage/base.js";
import type { ArcRunId } from "../types/core.js";
import type {
  HostModuleEffect,
  HostModuleState,
} from "../types/host-module.js";
import type {
  ActionReplayPosition,
  ActionReportStep,
  TriggerReplayPosition,
  TriggerReplayStep,
  TriggerReportStep,
} from "../types/replay.js";
import type { DialogSnapshot } from "./dialog-projection.js";
import { nodeInfo, type NodeInfo } from "./document-runtime.js";
import {
  recordActionOutput,
  recordActionSeed,
  recordReport,
  recordTriggerOutput,
  recordTriggerStart,
} from "./replay-recording.js";
import {
  advanceHostModuleState,
  matchingReplayCheckpoint,
  type HostModuleProjection,
} from "./replay-state.js";

/**
 * Per-run recording facade over a shared `Runtime`.
 *
 * Every recording site lives here instead of being sprinkled across the action
 * and trigger progression sites in `ArcHostService`. The facade returns and
 * forwards the exact brief object the underlying `Runtime` produced — live
 * execution never round-trips a brief through the store, because
 * `Runtime.progress`/`progressTrigger` validate their brief argument by object
 * identity. The stripped, serializable public payload is derived only as a
 * side effect for storage.
 *
 * Trigger steps are buffered in memory (the provisional trigger lifecycle is
 * not yet bound to a persisted run) and drained on activation; a trigger stage
 * that ends idle simply drops the buffer. Action steps are persisted as they
 * are produced.
 *
 * When `replayStore` is `undefined` the facade is a pass-through with zero
 * behavior change.
 */
export class RecordingRuntime {
  readonly #runtime: Runtime;
  readonly #replayStore: ReplayStore | undefined;
  readonly #arcRunId: ArcRunId;
  readonly #reactivationCount: number;

  // Each recorder drives one execution. Select the snapshot immediately before
  // the synchronous runtime call, using the same boundary for the replay record.
  #snapshot!: DialogSnapshot;
  readonly #projectDialog: ProjectDialog = (params) =>
    this.#snapshot.projectDialog(params);

  #hostModules: HostModuleState = { calls: [] };

  /** Bind canonical host module facts independently of optional replay history. */
  setHostModuleState(hostModules: HostModuleState): void {
    this.#hostModules = hostModules;
  }
  get hostModuleState(): HostModuleState {
    return this.#hostModules;
  }

  #triggerBuffer: TriggerReplayStep[] = [];
  #triggerIndex = 0;
  readonly #triggerBriefPosition = new WeakMap<
    TriggerBrief,
    TriggerReplayPosition
  >();
  readonly #actionBriefPosition = new WeakMap<
    ActionBrief | TerminalBrief,
    { position: ActionReplayPosition; historyLength: number }
  >();

  constructor(
    runtime: Runtime,
    replayStore: ReplayStore | undefined,
    arcRunId: ArcRunId,
    opts: { reactivationCount: number },
  ) {
    this.#runtime = runtime;
    this.#replayStore = replayStore;
    this.#arcRunId = arcRunId;
    this.#reactivationCount = opts.reactivationCount;
  }

  /** Read a node from the bound runtime without recording a replay step. */
  nodeInfoForRef(ref: ArcRef | NodeRef): NodeInfo {
    const node = this.#runtime.nodeForRef(ref);
    if (!node)
      throw new Error(`No Arc node for ref ${ref} in the recording runtime.`);
    return nodeInfo(node);
  }

  /** Begin a trigger probe; buffers its start inputs and first brief. */
  async startTrigger(
    traversals: ArcTraversalSet,
    snapshot: DialogSnapshot,
    opts: { arcRefs?: readonly ArcRef[] } = {},
  ): Promise<TriggerBrief> {
    this.#snapshot = snapshot;
    const brief = this.#runtime.startTrigger(
      traversals,
      this.#projectDialog,
      opts,
    );
    this.#triggerBuffer.push(
      recordTriggerStart(
        {
          stage: "trigger",
          index: 0,
          reactivationCount: this.#reactivationCount,
        },
        { start: 0, end: snapshot.historyLength },
        opts.arcRefs,
      ),
    );
    this.#triggerIndex += 1;
    const position: TriggerReplayPosition = {
      stage: "trigger",
      index: this.#triggerIndex,
      reactivationCount: this.#reactivationCount,
    };
    this.#triggerBriefPosition.set(brief, position);
    this.#triggerBuffer.push(
      recordTriggerOutput(position, brief, this.#hostModules),
    );
    return brief;
  }

  /** Progress a trigger probe; records the report then the next trigger brief. */
  async progressTrigger(
    brief: TriggerBrief,
    report: TriggerReport,
    snapshot: DialogSnapshot,
    origin: TriggerReportStep["origin"],
    moduleEffect?: HostModuleEffect,
  ): Promise<TriggerBrief> {
    const position = this.#triggerBriefPosition.get(brief);
    if (!position)
      throw new Error("Recording trigger progress for an unknown brief.");
    this.#snapshot = snapshot;
    const next = this.#runtime.progressTrigger(brief, report);
    const admitted = this.#advanceHostModules(next, moduleEffect);
    this.#triggerBuffer.push(
      recordReport({
        kind: "trigger-report",
        position,
        historyRange: { start: 0, end: snapshot.historyLength },
        report,
        origin,
        ...(admitted ? { moduleEffect } : {}),
      }),
    );
    {
      this.#triggerIndex += 1;
      const nextPosition: TriggerReplayPosition = {
        stage: "trigger",
        index: this.#triggerIndex,
        reactivationCount: this.#reactivationCount,
      };
      this.#triggerBriefPosition.set(next, nextPosition);
      this.#triggerBuffer.push(
        recordTriggerOutput(nextPosition, next, this.#hostModules),
      );
    }
    return next;
  }

  /**
   * Derive a trigger result for a candidate match WITHOUT recording it.
   *
   * Used to seed each matchable arc when one inbound activates several at once:
   * the recorded trigger stream (the resolution up to the settled brief) must be
   * left untouched so it can be replicated into every activated run, while these
   * probes only read the resulting traversals/deps and are discarded.
   */
  probeTrigger(
    brief: TriggerBrief,
    report: TriggerReport,
    snapshot: DialogSnapshot,
  ): TriggerBrief {
    this.#snapshot = snapshot;
    return this.#runtime.progressTrigger(brief, report);
  }

  /**
   * Drain the buffered trigger steps so the caller can flush them under the
   * minted run id at activation. Leaves the buffer empty.
   */
  drainTriggerBuffer(): TriggerReplayStep[] {
    const buffer = this.#triggerBuffer;
    this.#triggerBuffer = [];
    return buffer;
  }

  /**
   * Persist a set of buffered trigger steps under this run at activation.
   *
   * Action checkpoint 0 (the trigger stage's terminal traversals) is seeded by
   * the first `start` call, so this only flushes the trigger stream.
   */
  async flushTrigger(
    steps: readonly TriggerReplayStep[],
    base: number,
  ): Promise<void> {
    for (const record of [...steps]
      .reverse()
      .find((step) => step.kind === "trigger-brief")?.hostModules.calls ?? []) {
      if (
        !this.#hostModules.calls.some(
          (item) => item.call.hostCallId === record.call.hostCallId,
        )
      )
        this.#hostModules.calls.push(structuredClone(record));
    }
    if (!this.#replayStore) return;
    for (const step of steps) {
      // The buffer is probe-relative and may be shared by several selected runs.
      await this.#replayStore.appendStep(
        this.#arcRunId,
        step.kind === "trigger-brief"
          ? step
          : {
              ...step,
              historyRange: { start: base, end: base + step.historyRange.end },
            },
      );
    }
  }

  /**
   * Start action progression from `traversals`.
   *
   * A new activation seeds checkpoint 0 and records output 1. Reconstructing
   * a reportable frontier reuses its recorded output position. Continuing an
   * interrupted checkpoint records the next output under the same reactivation
   * count, without a report against the prior terminal output.
   */
  async start(
    traversals: ArcTraversalSet,
    snapshot: DialogSnapshot,
  ): Promise<ActionBrief | TerminalBrief> {
    this.#snapshot = snapshot;
    const brief = this.#runtime.start(traversals, this.#projectDialog);
    this.#advanceHostModules(brief, undefined, { reconstruct: true });
    if (!this.#replayStore) return brief;

    const matched = await this.#findCheckpointPosition(traversals);
    if (matched === undefined) {
      await this.#putCheckpoint(0, traversals, snapshot.historyLength);
      await this.#recordActionOutput(1, brief, snapshot.historyLength);
      return brief;
    }
    // Sleep start can update this checkpoint before the run commit succeeds.
    // Restore its authoritative host module state before trimming uncommitted replay.
    await this.#replayStore.updateCheckpointHostModules(
      this.#arcRunId,
      this.#actionPosition(matched),
      structuredClone(this.#hostModules),
    );
    await this.#replayStore.truncateAfterCheckpoint(
      this.#arcRunId,
      this.#actionPosition(matched),
    );
    // A successor at the activation seed has not recorded its first output yet.
    if (matched === 0) {
      await this.#recordActionOutput(1, brief, snapshot.historyLength);
      return brief;
    }
    if (
      traversals.some(
        (traversal) =>
          traversal.enteredBy === undefined &&
          traversal.state === "interrupted",
      )
    ) {
      const index = matched + 1;
      await this.#recordActionOutput(index, brief, snapshot.historyLength);
      return brief;
    }
    // Re-entry: the brief and its checkpoint at this position are already
    // recorded. Bind the freshly emitted brief object to its position without
    // re-recording — preserve the original checkpoint boundary.
    const index = matched;
    this.#actionBriefPosition.set(brief, {
      position: this.#actionPosition(index),
      historyLength: snapshot.historyLength,
    });
    return brief;
  }

  /**
   * Progress an action brief. Records the report at the brief's position, then
   * the next brief and its checkpoint at the following position.
   */
  async progress(
    brief: ActionBrief,
    report: ActionReport,
    snapshot: DialogSnapshot,
    origin: ActionReportStep["origin"],
    opts: {
      /** Checks execution admission immediately before runtime progress. */
      beforeProgress?: () => void;
      /** Runs after runtime progress, before recording the resulting checkpoint. */
      progressed?: (
        output: ActionBrief | TerminalBrief,
        moduleEffectAdmitted: boolean,
      ) => void;
      moduleEffect?: HostModuleEffect;
    } = {},
  ): Promise<ActionBrief | TerminalBrief> {
    const position = this.#replayStore
      ? (this.#actionBriefPosition.get(brief)?.position ??
        (await this.#derivePosition(brief.traversals)))
      : undefined;
    if (this.#replayStore && position === undefined)
      throw new Error("Recording action progress for an unknown brief.");
    opts.beforeProgress?.();
    const validation = validateActionReport(brief, report);
    this.#snapshot = snapshot;
    const next = this.#runtime.progress(brief, report);
    const admitted = this.#advanceHostModules(
      next,
      validation.rejected ? undefined : opts.moduleEffect,
      !validation.rejected && report.move === "deflect"
        ? { deflectedNode: brief.active }
        : undefined,
    );
    opts.progressed?.(next, admitted);
    if (position) {
      await this.#recordActionReport(
        position.index,
        report,
        origin,
        admitted ? opts.moduleEffect : undefined,
      );
      await this.#recordActionOutput(
        position.index + 1,
        next,
        snapshot.historyLength,
      );
    }
    return next;
  }

  /** Keep the canonical live state bound while sharing replay's pure projection. */
  #advanceHostModules(
    output: ActionBrief | TerminalBrief | TriggerBrief,
    effect?: HostModuleEffect,
    projection?: HostModuleProjection,
  ): boolean {
    const projected = advanceHostModuleState(
      this.#hostModules,
      output,
      effect,
      projection,
    );
    this.#hostModules.calls = projected.hostModules.calls;
    return projected.effectAdmitted;
  }

  /** Capture host module state changes made after the runtime output was recorded. */
  async captureHostModuleState(
    brief: ActionBrief | TerminalBrief | TriggerBrief,
  ): Promise<void> {
    const triggerPosition = this.#triggerBriefPosition.get(
      brief as TriggerBrief,
    );
    if (triggerPosition) {
      const step = [...this.#triggerBuffer]
        .reverse()
        .find(
          (step) =>
            step.kind === "trigger-brief" &&
            step.position.index === triggerPosition.index,
        );
      if (step?.kind === "trigger-brief")
        step.hostModules = structuredClone(this.#hostModules);
      return;
    }
    if (!("canProgress" in brief) || !this.#replayStore) return;
    const recorded = this.#actionBriefPosition.get(brief);
    if (!recorded)
      throw new Error("Capturing host module state for an unknown output.");
    const { position, historyLength } = recorded;
    if (brief.canProgress)
      await this.#replayStore.updateCheckpointHostModules(
        this.#arcRunId,
        position,
        structuredClone(this.#hostModules),
      );
    else
      await this.#putCheckpoint(
        position.index,
        brief.traversals,
        historyLength,
      );
  }

  async #recordActionOutput(
    index: number,
    brief: ActionBrief | TerminalBrief,
    historyLength: number,
  ): Promise<void> {
    if (!this.#replayStore) return;
    const position = this.#actionPosition(index);
    this.#actionBriefPosition.set(brief, { position, historyLength });
    await this.#replayStore.appendStep(
      this.#arcRunId,
      recordActionOutput(position, brief),
    );
    // Terminal host module retirement belongs to the host; it captures that checkpoint
    // after applying its lifecycle policy and before committing run state.
    if (brief.canProgress)
      await this.#putCheckpoint(index, brief.traversals, historyLength);
  }

  async #recordActionReport(
    index: number,
    report: ActionReport,
    origin: ActionReportStep["origin"],
    moduleEffect?: HostModuleEffect,
  ): Promise<void> {
    if (!this.#replayStore) return;
    await this.#replayStore.appendStep(
      this.#arcRunId,
      recordReport({
        kind: "action-report",
        position: this.#actionPosition(index),
        report,
        origin,
        ...(moduleEffect === undefined ? {} : { moduleEffect }),
      }),
    );
  }

  async #putCheckpoint(
    index: number,
    traversals: ArcTraversalSet,
    historyLength: number,
  ): Promise<void> {
    if (!this.#replayStore) return;
    await this.#replayStore.putCheckpoint(
      this.#arcRunId,
      recordActionSeed(
        this.#actionPosition(index),
        traversals,
        this.#hostModules,
        historyLength,
      ),
    );
  }

  /** Find the latest equivalent checkpoint in the current reactivation. */
  async #findCheckpointPosition(
    traversals: ArcTraversalSet,
  ): Promise<number | undefined> {
    if (!this.#replayStore) return undefined;
    const checkpoints = await this.#replayStore.listCheckpoints(this.#arcRunId);
    return matchingReplayCheckpoint(
      checkpoints,
      traversals,
      this.#hostModules,
      this.#reactivationCount,
    )?.position.index;
  }

  async #derivePosition(
    traversals: ArcTraversalSet,
  ): Promise<ActionReplayPosition | undefined> {
    const index = await this.#findCheckpointPosition(traversals);
    return index === undefined ? undefined : this.#actionPosition(index);
  }

  #actionPosition(index: number): ActionReplayPosition {
    return {
      stage: "action",
      index,
      reactivationCount: this.#reactivationCount,
    };
  }
}
