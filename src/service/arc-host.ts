import type {
  ActionBrief,
  ActionMove,
  ActionReport,
  ArcRef,
  ArcTraversalSet,
  BriefId,
  InstructionBrief,
  NodeRef,
  ObservationGroupReport,
  ObservationReport,
  PayloadValue,
  SemanticText,
  TerminalBrief,
  TriggerBrief,
  TriggerReport,
} from "@elem-app/arc/runtime";
import {
  isArtifactValue,
  pathOfArtifactValue,
  Runtime,
  toArcRef,
  toArcRefParts,
  toNodeRefParts,
  validateActionReport,
} from "@elem-app/arc/runtime";
import type {
  Node as ArcNode,
  Statement as ArcStatement,
  StructValue as ArcStructValue,
  CatchDeflectionStatement,
  Document,
  EffectStatement,
  HostModuleSpec,
} from "@elem-app/arc/types";
import { validateHostModuleSpec } from "@elem-app/arc/types";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { Dirent } from "node:fs";
import { readdir, rmdir } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";

import { DEFAULT_WORKER_ROLE } from "../constants.js";
import {
  buildInstructionTaskFromBriefs,
  instructionTaskSourceRef,
  readWorkerInstruction,
  roleFromHostParams,
  type WorkerInstruction,
} from "../instructions/worker-role.js";
import { createArcadeLogger, type ArcadeLogger } from "../logging.js";
import {
  arcRunKey,
  structurallyEqual,
  type ArcHostStore,
  type CreateWorkEventInput,
  type HistoryCursor,
  type HistoryStore,
  type ReplayStore,
  type WorkerHubStore,
} from "../storage/base.js";
import type {
  ArcDocumentSnapshotId,
  ArcRunId,
  ArcRunLifecycle,
} from "../types/core.js";
import type {
  HandshakeOutcome,
  HandshakeResolution,
  PendingHandshake,
  PendingReentrySelection,
  PendingTriggerSelection,
  RunChoiceCandidate,
} from "../types/handshake.js";
import type {
  HistoryEntry,
  HistoryMessage,
  HistoryParty,
} from "../types/history.js";
import type {
  HostCall,
  HostModule,
  HostModuleEffect,
  HostModuleState,
} from "../types/host-module.js";
import {
  assertHostModuleState,
  assertModuleEffect,
} from "../types/host-module.js";
import type {
  ActivationPolicy,
  AdvanceActionInput,
  AdvanceTriggerInput,
  ArcDocumentRecord,
  ArcDocumentRecordId,
  ArcDocumentSnapshot,
  ArcHostStep,
  ArcRunState,
  ArcRunView,
  BeginInput,
  FreezeRunResult,
  InstructionCoverage,
  RemoveRunResult,
  ResolvedDocumentSnapshot,
  ResolveHandshakeResult,
  RunFrontier,
  RunTransition,
  RunViewFilter,
} from "../types/host.js";
import { parseArcManifest, type ArcManifest } from "../types/manifest.js";
import {
  handoffCheckpoint,
  stripBrief,
  type ActionReplayPosition,
  type ActionReplayStep,
  type BareTriggerBrief,
  type CompatibleReplay,
  type FailedReplay,
  type JumpedReplay,
  type RegeneratedReplay,
  type TriggerReplayStep,
} from "../types/replay.js";
import type { RoutineContext, RoutineReport } from "../types/routine.js";
import type {
  ContextIsolation,
  InstructionIssue,
  InstructionTask,
  SemanticRequest,
  SemanticTask,
  TaskDisposition,
} from "../types/task.js";
import { taskId } from "../types/task.js";
import { KeyedSerializer } from "../utils/keyed-serializer.js";
import {
  readRetention,
  registerRetentionProbe,
  type ArcHostRetention,
  type HandshakeStoreRetention,
  type KeyedSerializerRetention,
} from "../utils/retention-registry.js";
import {
  bindDialogSnapshot,
  type DialogSnapshot,
} from "./dialog-projection.js";
import { migrateDocument } from "./document-migrations/index.js";
import {
  createDocumentRuntime,
  nodeInfo,
  type NodeInfo,
} from "./document-runtime.js";
import { HandshakeStore } from "./handshake.js";
import { audienceDeclaration } from "./host-module-declarations.js";
import {
  ModuleExecution,
  type ModuleWorkContext,
  type WaitForModuleAcknowledgments,
} from "./module-execution.js";
import {
  replayPrefixAt,
  requireReplayTarget,
  validateReplayPrefix,
} from "./replay-history.js";
import { RecordingRuntime } from "./replay-recorder.js";
import {
  advanceHostModuleState,
  matchingReplayCheckpoint,
} from "./replay-state.js";
import {
  alignActionReplay,
  alignTriggerReplay,
  createReplayIso,
  stageReplayIso,
} from "./replay-verify.js";
import {
  observationGroupResultSchema,
  observationResultSchema,
} from "./semantic-schema.js";
import type { WorkEventService } from "./work-events.js";
import {
  semanticTaskSourceRef,
  taskSourceRef,
  workerContextKeyForOwner,
} from "./worker-context.js";

const DEFAULT_ARC_MANIFEST: ArcManifest = {
  workspaceScope: "run",
  bundle: {},
  contextIsolation: "role",
};

/** One document update committed as part of an Arc registration transaction. */
export type ArcRegistrationInput =
  | {
      source: string;
      document: Document;
      manifest?: ArcManifest;
      workspacePath?: string;
      replace?: boolean;
      delete?: never;
    }
  | {
      source: string;
      delete: true;
      document?: never;
      manifest?: never;
      workspacePath?: never;
      replace?: never;
    };

export type { NodeInfo } from "./document-runtime.js";

type RegisteredArc = {
  availability: { available: boolean };
  source: string;
  identifier: string;
  document: Document;
  documentRecordId: string;
  manifest: ArcManifest;
  workspacePath?: string;
};

/** Detached immutable storage material shared by runtime and manifest reads. */
type SnapshotData = {
  snapshot: ArcDocumentSnapshot;
  recordsBySource: ReadonlyMap<string, ArcDocumentRecord>;
};

type ArcRunRuntimeState = {
  hostModules: HostModuleState;
  arcRef: ArcRef;
  deps: readonly ArcRef[];
  snapshotId: ArcDocumentSnapshotId;
  traversals: ArcTraversalSet;
  reactivationCount: number;
  workspacePath: string;
  contextIsolation: ContextIsolation;
  ownerPrincipal: string;
  artifactPaths: readonly string[];
};

/** One matched arc's seed, derived from a single trigger resolution. */
type TriggerMatch = {
  arcRef: ArcRef;
  deps: readonly ArcRef[];
  traversals: ArcTraversalSet;
};

type TriggerPlanResult =
  | { status: "idle" }
  | {
      status: "ready";
      deps: readonly ArcRef[];
      snapshotId: ArcDocumentSnapshotId;
      brief: TriggerBrief;
    }
  | {
      status: "matched";
      // Every matchable arc is seeded and activated (fan-out), not just one.
      matches: readonly TriggerMatch[];
      // One snapshot pinned over the union of all matches' deps.
      snapshotId: ArcDocumentSnapshotId;
    };

type TriggerProbeOrigin =
  | {
      kind: "fresh";
      recordIds: ReadonlyMap<string, string>;
      arcs: ReadonlyMap<ArcRef, RegisteredArc>;
    }
  | {
      kind: "deflected";
      state: ArcRunState;
      reactivationCount: number;
      order: number;
    };

type ActivationCandidateGroup = {
  arcRef: ArcRef;
  fresh?: PendingTriggerSelection;
  reentries: PendingReentrySelection[];
  order: number;
};

type ActivationBatch = {
  id: string;
  phase: "collecting" | "finalizing" | "settled";
  inbound: HistoryEntry;
  request: ActivationRequest;
  groups: Map<ArcRef, ActivationCandidateGroup>;
  pendingProbes: Set<ArcRunId>;
};

type PendingRun = {
  arcRunId: ArcRunId;
  released: boolean;
  claimed: boolean;
  operations: Set<AdmissionOperation>;
};

type AdmissionOperation = {
  cancelled: boolean;
  failure?: unknown;
  executions: Set<ModuleExecution>;
  owners: Set<PendingRun>;
  done: Promise<void>;
};

type LiveArcSession =
  | ActionSession
  | {
      kind: "preparing";
      ownerPrincipal: string;
      arcRef: ArcRef;
      workspacePath?: string;
    }
  | {
      kind: "triggering";
      history: HistoryEntry[];
      recorder: RecordingRuntime;
      deps: readonly ArcRef[];
      snapshotId: ArcDocumentSnapshotId;
      brief: TriggerBrief;
      workspacePath: string;
      // The activation request is captured on the live session so an id-addressed
      // advance can re-derive it (principal / clientId / activationPolicy /
      // signal) without the caller threading it back through.
      request: ActivationRequest;
      batchId?: string;
      origin?: TriggerProbeOrigin;
      /** Rendered frontier for `brief`, returned to no-op advances. */
      frontier?: RunFrontier;
    };

type TriggeringSession = Extract<LiveArcSession, { kind: "triggering" }>;

type ActionStep = Extract<ArcHostStep, { kind: "action" }>;

type PreparationOperation = {
  signal?: AbortSignal;
  entry?: Extract<LiveArcSession, { kind: "preparing" }>;
  arcRunId?: ArcRunId;
};

/** A captured fresh selection whose root registration has been removed. */
class FreshActivationUnavailable extends Error {}

class AdmissionCancelled extends Error {}

type RunEventCollection = {
  activation?: {
    start: Extract<CreateWorkEventInput, { kind: "run:started" }>;
    history: readonly HistoryEntry[];
    assertAvailable?: () => void;
  };
  staged: CreateWorkEventInput[];
  committed: CreateWorkEventInput[];
  onCommit: (() => void)[];
};

type LiveAction = {
  state: ArcRunRuntimeState;
  brief: ActionBrief;
  recorder: RecordingRuntime;
};

type ActionSession = {
  kind: "actioning";
  history: { entries: HistoryEntry[]; end: HistoryCursor | null };
  reactivationCount: number;
  generation: string;
  signal: AbortSignal;
  mayCreateState?: boolean;
  preparation?: Extract<LiveArcSession, { kind: "preparing" }>;
  admissionId?: string;
  frontier?: RunFrontier;
  phase:
    | { kind: "starting" }
    | { kind: "live"; live: LiveAction; settlement: "ready" | "pending" }
    | { kind: "ended" };
};

const MAX_SETTLE_STEPS = 32;
/**
 * Backstop on inline-acknowledged transitions per settle. Transitions are
 * cheap yield points and do not count toward `MAX_SETTLE_STEPS`; this bound
 * only guards a runaway loop.
 */
const MAX_SETTLE_TRANSITIONS = 256;
const MAX_TRIGGER_STEPS = 8;
const DEFAULT_SNAPSHOT_RUNTIME_CACHE_SIZE = 32;
const DEFAULT_DOCUMENT_RECORD_CACHE_SIZE = 32;

export type ArcHostServiceIssue =
  | {
      kind: "invalid-instruction";
      issues: InstructionIssue[];
      instructionId: string;
      text: string;
    }
  | { kind: "runtime"; reason: string };

/** Constructor options for `ArcHostService`. */
export type ArcHostServiceOptions = {
  /** Policy-neutral event publisher shared with the worker hub. */
  workEvents: WorkEventService;
  /** Durable store for registered sources, traversal state, and host events. */
  store: ArcHostStore;
  /** Read the same run execution-control state that the worker hub updates. */
  executionControl: Pick<WorkerHubStore, "getExecutionControl">;
  /** Root directory used to resolve run-scoped Arc workspaces. */
  artifactRoot?: string;
  /** Optional pending-handshake store for `workspaceScope: "arc"` activations. */
  handshakes?: HandshakeStore;
  /**
   * Maximum completed entries in each of the snapshot-data and runtime caches.
   *
   * Defaults to 32 per cache. Set to 0 to retain neither; concurrent reads of
   * one snapshot can still share their in-flight data load.
   */
  snapshotRuntimeCacheSize?: number;
  /** Maximum migrated document records retained by ID. Defaults to 32; 0 shares only pending loads. */
  documentRecordCacheSize?: number;
  /**
   * Optional replay store. When supplied, the host records the trigger/action
   * brief and report streams plus the action checkpoints for each run, enabling
   * replay verification and fork operations. When omitted, recording is off and
   * behavior is unchanged.
   */
  replayStore?: ReplayStore;
  /** Ordered conversation history for execution and rewind. */
  historyStore: HistoryStore;
  /** Optional logger. Defaults to a silent logger. */
  logger?: ArcadeLogger;
};

type ActivationRequest = {
  signal?: AbortSignal;
  arcRefs?: readonly ArcRef[];
  /** Connector-tagged client id recorded on staged handshakes. */
  clientId?: string;
  /** Opaque connector-supplied principal for this activation request. */
  principal: string;
  /** How many matchable arcs to activate; defaults to `first`. */
  activationPolicy: ActivationPolicy;
};

/**
 * Adapter-facing Arc host service with an explicit begin/advance lifecycle.
 *
 * Begin with an activation message or an existing run ID. The host buffers
 * each probe’s conversation until activation and projects run history by role.
 * Recording another message leaves execution at its current frontier.
 * Callers submit feedback through advanceTrigger or advanceAction and
 * release the corresponding execution when finished.
 *
 * Runtime briefs live in memory. ArcHostStore persists traversal state.
 */
export class ArcHostService {
  readonly #admission = new AsyncLocalStorage<AdmissionOperation>();
  readonly #admissionOperations = new Set<AdmissionOperation>();
  readonly #pendingRuns = new Map<ArcRunId, PendingRun>();
  readonly #triggerReleases = new Map<ArcRunId, Promise<void>>();
  readonly #actionReleases = new Map<
    ArcRunId,
    { execution: ActionSession; cleanup: Promise<void> }
  >();
  /** A step owns its place in this queue through host-module submission. */
  readonly #actionSteps = new KeyedSerializer<ArcRunId>();
  /** Freeze shares this lock with the portions of a step that advance the run. */
  readonly #actionMutations = new KeyedSerializer<ArcRunId>();
  readonly #moduleWaits = new Map<ArcRunId, WaitForModuleAcknowledgments>();
  readonly #frontierIds = new WeakMap<object, string>();
  readonly #moduleExecutions = new Map<ArcRunId, ModuleExecution>();
  #stopped = false;
  readonly #committedControlBriefs = new WeakSet<ActionBrief | TerminalBrief>();
  readonly #store: ArcHostStore;
  readonly #executionControl: Pick<WorkerHubStore, "getExecutionControl">;
  readonly #workEvents: WorkEventService;
  readonly #logger: ArcadeLogger;
  #latestRuntime = new Runtime().init();
  readonly #snapshotRuntimes = new Map<ArcDocumentSnapshotId, Runtime>();
  readonly #snapshotData = new Map<ArcDocumentSnapshotId, SnapshotData>();
  readonly #snapshotLoads = new Map<
    ArcDocumentSnapshotId,
    Promise<SnapshotData>
  >();
  /** Detached records shared read-only by private consumers. */
  readonly #documentRecords = new Map<ArcDocumentRecordId, ArcDocumentRecord>();
  readonly #documentLoads = new Map<
    ArcDocumentRecordId,
    Promise<ArcDocumentRecord | undefined>
  >();
  readonly #arcs = new Map<ArcRef, RegisteredArc>();
  readonly #hostModules = new Map<string, HostModule>();
  readonly #latestDocumentRecordIds = new Map<string, string>();
  readonly #registryMutations = new KeyedSerializer<"registry">();
  readonly #freshRegistrations = new WeakMap<
    PendingTriggerSelection,
    RegisteredArc
  >();
  readonly #liveSessions = new Map<string, LiveArcSession>();
  readonly #activationBatches = new Map<string, ActivationBatch>();
  readonly #finalizingBatches = new Map<string, ActivationBatch>();
  readonly #batchOperations = new Set<Promise<unknown>>();
  readonly #reentrySerializer = new KeyedSerializer<ArcRunId>();
  readonly #handshakeResolutions = new KeyedSerializer<string>();
  readonly #artifactRoot: string;
  readonly #handshakes: HandshakeStore;
  readonly #historyStore: HistoryStore;
  readonly #replayStore: ReplayStore | undefined;
  readonly #snapshotRuntimeCacheSize: number;
  readonly #documentRecordCacheSize: number;

  /** Create an Arc host bound to the supplied durable state store. */
  constructor(opts: ArcHostServiceOptions) {
    this.#store = opts.store;
    this.#executionControl = opts.executionControl;
    this.#workEvents = opts.workEvents;
    this.#logger = opts.logger ?? createArcadeLogger();
    this.#artifactRoot = opts.artifactRoot ?? ".arcade-artifacts";
    this.#handshakes =
      opts.handshakes ?? new HandshakeStore({ logger: this.#logger });
    this.#historyStore = opts.historyStore;
    this.#replayStore = opts.replayStore;
    this.#snapshotRuntimeCacheSize = Math.max(
      0,
      Math.trunc(
        opts.snapshotRuntimeCacheSize ?? DEFAULT_SNAPSHOT_RUNTIME_CACHE_SIZE,
      ),
    );
    this.#documentRecordCacheSize = Math.max(
      0,
      Math.trunc(
        opts.documentRecordCacheSize ?? DEFAULT_DOCUMENT_RECORD_CACHE_SIZE,
      ),
    );
    this.#hostModules.set("audience", {
      declaration: structuredClone(audienceDeclaration),
    });
    this.#latestRuntime = this.#buildRuntime(new Map());
    registerRetentionProbe(this, () => this.#retention());
  }

  /** Fence admission and abort resources synchronously; stop awaits their disposal. */
  beginStop(): void {
    if (this.#stopped) return;
    this.#stopped = true;
    this.#documentRecords.clear();
    const errors: unknown[] = [];
    try {
      this.#handshakes.stop();
    } catch (error) {
      errors.push(error);
    }
    for (const batch of this.#activationBatches.values()) {
      batch.groups.clear();
      batch.pendingProbes.clear();
    }
    this.#activationBatches.clear();
    for (const owner of this.#pendingRuns.values()) owner.released = true;
    for (const execution of this.#moduleExecutions.values()) {
      try {
        execution.abort();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length)
      throw new AggregateError(errors, "Host cancellation failed.");
  }

  /** Await all host cleanup after closing admission and cancelling resources. */
  async stop(): Promise<void> {
    const errors: unknown[] = [];
    try {
      this.beginStop();
    } catch (error) {
      errors.push(error);
    }
    const admissions = [...this.#admissionOperations];
    await Promise.all(admissions.map((operation) => operation.done));
    errors.push(
      ...admissions.flatMap((operation) =>
        operation.failure === undefined ? [] : [operation.failure],
      ),
    );
    const results = await Promise.allSettled(
      [...this.#moduleExecutions.keys()].map((arcRunId) =>
        this.#runActionStep(arcRunId, () => this.#retireExecution(arcRunId)),
      ),
    );
    errors.push(
      ...results.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
      ),
    );
    const batches = await Promise.allSettled([...this.#batchOperations]);
    errors.push(
      ...batches.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
      ),
    );
    const releases = await Promise.allSettled([
      ...this.#triggerReleases.values(),
      ...[...this.#actionReleases.values()].map((release) => release.cleanup),
    ]);
    errors.push(
      ...releases.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
      ),
    );
    this.#pendingRuns.clear();
    this.#liveSessions.clear();
    if (errors.length)
      throw new AggregateError(errors, "Host execution cleanup failed.");
  }

  /** Payload-free ownership counts grouped by retention gate. */
  #retention(): ArcHostRetention {
    const sessions = { preparing: 0, triggering: 0, actioning: 0 };
    for (const session of this.#liveSessions.values()) sessions[session.kind]++;
    return {
      transient: {
        ...sessions,
        pendingHandshakes: readRetention<HandshakeStoreRetention>(
          this.#handshakes,
        ).pending,
        collectingBatches: this.#activationBatches.size,
        finalizingBatches: this.#finalizingBatches.size,
        batchOperations: this.#batchOperations.size,
        pendingProbes: [...this.#activationBatches.values()].reduce(
          (count, batch) => count + batch.pendingProbes.size,
          0,
        ),
        triggerReleases: this.#triggerReleases.size,
        actionReleases: this.#actionReleases.size,
        pendingRuns: this.#pendingRuns.size,
        admissionOperations: this.#admissionOperations.size,
        moduleExecutions: this.#moduleExecutions.size,
        snapshotLoads: this.#snapshotLoads.size,
        documentLoads: this.#documentLoads.size,
        actionMutations: readRetention<KeyedSerializerRetention>(
          this.#actionMutations,
        ).keys,
        reentrySerializations: readRetention<KeyedSerializerRetention>(
          this.#reentrySerializer,
        ).keys,
        handshakeResolutions: readRetention<KeyedSerializerRetention>(
          this.#handshakeResolutions,
        ).keys,
        registryMutations: readRetention<KeyedSerializerRetention>(
          this.#registryMutations,
        ).keys,
      },
      registrations: {
        arcs: this.#arcs.size,
        hostModules: this.#hostModules.size,
        documentRecords: this.#latestDocumentRecordIds.size,
      },
      caches: {
        snapshotData: this.#snapshotData.size,
        snapshotRuntimes: this.#snapshotRuntimes.size,
        documentRecords: this.#documentRecords.size,
      },
    };
  }

  #trackBatchOperation<T>(operation: Promise<T>): Promise<T> {
    this.#batchOperations.add(operation);
    void operation.then(
      () => this.#batchOperations.delete(operation),
      () => this.#batchOperations.delete(operation),
    );
    return operation;
  }

  async #openModuleExecution(
    arcRunId: ArcRunId,
    action: boolean,
  ): Promise<ModuleExecution> {
    const previous = this.#moduleExecutions.get(arcRunId);
    if (previous) await previous.release();
    if (this.#stopped) throw new Error("The arc host has stopped.");
    const execution = new ModuleExecution(
      arcRunId,
      action,
      this.#hostModules,
      this.#logger,
    );
    this.#moduleExecutions.set(arcRunId, execution);
    if (!action) {
      const owner = this.#ownPending(arcRunId);
      const operation = this.#admission.getStore();
      operation?.executions.add(execution);
      if (owner.released || operation?.cancelled) {
        execution.abort();
        throw new AdmissionCancelled();
      }
    }
    return execution;
  }

  async #retireExecution(arcRunId: ArcRunId): Promise<void> {
    const execution = this.#moduleExecutions.get(arcRunId);
    execution?.abort();
    this.#liveSessions.delete(arcRunKey(arcRunId));
    try {
      await execution?.release();
    } finally {
      if (this.#moduleExecutions.get(arcRunId) === execution)
        this.#moduleExecutions.delete(arcRunId);
    }
  }

  /** Read run permission at each execution boundary, independently of hub dispatch. */
  async #canAdvance(arcRunId: ArcRunId): Promise<boolean> {
    if (this.#stopped) return false;
    this.#moduleExecutions.get(arcRunId)?.assertOpen();
    const control = await this.#executionControl.getExecutionControl(arcRunId);
    this.#moduleExecutions.get(arcRunId)?.assertOpen();
    return !this.#stopped && (control?.status ?? "running") === "running";
  }

  #frontierId(brief: object, arcRunId?: ArcRunId): string {
    let id = this.#frontierIds.get(brief);
    if (!id) {
      const generation = arcRunId && this.#actionSession(arcRunId)?.generation;
      id = generation ? `${generation}:${randomUUID()}` : randomUUID();
      this.#frontierIds.set(brief, id);
    }
    return id;
  }

  #actionSession(arcRunId: ArcRunId): ActionSession | undefined {
    const session = this.#liveSessions.get(arcRunKey(arcRunId));
    return session?.kind === "actioning" ? session : undefined;
  }

  async #newActionSession(
    arcRunId: ArcRunId,
    reactivationCount: number,
  ): Promise<ActionSession> {
    const previous = this.#liveSessions.get(arcRunKey(arcRunId));
    const execution = await this.#openModuleExecution(arcRunId, true);
    const session: ActionSession = {
      kind: "actioning",
      history: { entries: [], end: null },
      generation: randomUUID(),
      signal: execution.controller.signal,
      reactivationCount,
      phase: { kind: "starting" },
      preparation: previous?.kind === "preparing" ? previous : undefined,
    };
    this.#liveSessions.set(arcRunKey(arcRunId), session);
    return session;
  }

  async #retireAction(
    arcRunId: ArcRunId,
    execution: ActionSession,
  ): Promise<void> {
    if (this.#actionSession(arcRunId) !== execution) return;
    execution.admissionId = undefined;
    execution.frontier = undefined;
    execution.phase = { kind: "ended" };
    await this.#retireExecution(arcRunId);
  }

  /**
   * Commit a durable run to removal and retire its execution. Drivers coordinate
   * execution admission before freezing. Pass the observed view to detect a
   * concurrent re-entry, or null when retrying an ID with no visible run.
   */
  async freezeRun(
    arcRunId: ArcRunId,
    expected?: Pick<
      Extract<ArcRunView, { stage: "actioning" }>,
      "lifecycle" | "reactivationCount" | "updatedAt" | "generation"
    > | null,
  ): Promise<FreezeRunResult> {
    const key = arcRunKey(arcRunId);
    // Two advances can have the same wall-clock timestamp. An overlapping
    // handback still supersedes the observation used to authorize this freeze.
    const observedFrontier =
      this.#actionSession(arcRunId)?.frontier?.frontierId;
    const outcome = (
      state: ArcRunState | undefined,
    ): FreezeRunResult["outcome"] | undefined => {
      if (!state) return "missing";
      if (state.frozen) return "frozen";
      if (
        expected === null ||
        (expected &&
          (state.lifecycle !== expected.lifecycle ||
            state.reactivationCount !== expected.reactivationCount ||
            state.updatedAt !== expected.updatedAt ||
            this.#actionSession(arcRunId)?.generation !== expected.generation ||
            this.#actionSession(arcRunId)?.frontier?.frontierId !==
              observedFrontier))
      )
        return "changed";
    };
    const prior = outcome(await this.#store.getState(key));
    if (prior === "missing" || prior === "changed")
      return { outcome: prior, arcRunId };

    return this.#actionMutations.run(arcRunId, () =>
      this.#reentrySerializer.run(
        arcRunId,
        async (): Promise<FreezeRunResult> => {
          const current = await this.#store.getState(key);
          if (!current) return { outcome: "missing", arcRunId };
          const result = outcome(current);
          if (result) return { outcome: result, arcRunId };
          await this.#store.putState(key, { ...current, frozen: true });
          const session = this.#actionSession(arcRunId);
          if (session)
            void this.#retireAction(arcRunId, session).catch((error: unknown) =>
              this.#logger.info("arc_host.cleanup.failed", {
                arcRunId,
                message: String(error),
              }),
            );
          return { outcome: "frozen", arcRunId };
        },
      ),
    );
  }

  /** Delete a frozen run's history, replay and then its durable state. */
  async removeRun(arcRunId: ArcRunId): Promise<RemoveRunResult> {
    // Freeze has already fenced new messages and drained admitted writes.
    const frozen = await this.#store.getState(arcRunKey(arcRunId));
    if (!frozen) return { outcome: "missing", arcRunId };
    if (!frozen.frozen) return { outcome: "in-use", arcRunId };
    await this.#historyStore.deleteRunData(arcRunId);
    return this.#reentrySerializer.run(arcRunId, async () => {
      const key = arcRunKey(arcRunId);
      const state = await this.#store.getState(key);
      if (!state) return { outcome: "missing", arcRunId };
      if (!state.frozen) return { outcome: "in-use", arcRunId };
      await this.#replayStore?.deleteRunData(arcRunId);
      await this.#store.deleteState(key);
      return { outcome: "removed", arcRunId };
    });
  }

  /** Relinquish this execution while preserving its committed durable state. */
  releaseAction(arcRunId: ArcRunId, frontierId: string): Promise<void> {
    const retiring = this.#actionReleases.get(arcRunId);
    if (retiring && frontierId.startsWith(`${retiring.execution.generation}:`))
      return retiring.cleanup;
    const execution = this.#actionSession(arcRunId);
    if (!execution || !frontierId.startsWith(`${execution.generation}:`))
      return Promise.resolve();
    this.#moduleExecutions.get(arcRunId)?.abort();
    const cleanup = this.#runActionStep(arcRunId, () =>
      this.#retireAction(arcRunId, execution),
    ).finally(() => {
      if (this.#actionReleases.get(arcRunId)?.cleanup === cleanup)
        this.#actionReleases.delete(arcRunId);
    });
    this.#actionReleases.set(arcRunId, { execution, cleanup });
    return cleanup;
  }

  /** Abandon pending trigger, preparation, or handshake work and await cleanup. */
  releaseTrigger(arcRunId: ArcRunId): Promise<void> {
    const retiring = this.#triggerReleases.get(arcRunId);
    if (retiring) return retiring;
    const owner = this.#pendingRuns.get(arcRunId);
    if (!owner || owner.claimed) return Promise.resolve();
    owner.released = true;
    for (const operation of owner.operations) {
      operation.cancelled = true;
      for (const execution of operation.executions) execution.abort();
    }
    this.#moduleExecutions.get(arcRunId)?.abort();
    this.#removePendingHandshakes(arcRunId);
    this.#dropProbe(arcRunId);
    const operations = [...owner.operations];
    const cleanup = (async () => {
      await Promise.all(operations.map((operation) => operation.done));
      const errors: unknown[] = operations.flatMap((operation) =>
        operation.failure === undefined ? [] : [operation.failure],
      );
      try {
        await this.#actionMutations.run(arcRunId, () =>
          this.#retirePending(owner),
        );
      } catch (error) {
        errors.push(error);
      }
      if (errors.length === 1) throw errors[0];
      if (errors.length)
        throw new AggregateError(errors, "Pending run cleanup failed.");
    })().finally(() => {
      if (this.#triggerReleases.get(arcRunId) === cleanup)
        this.#triggerReleases.delete(arcRunId);
    });
    this.#triggerReleases.set(arcRunId, cleanup);
    return cleanup;
  }

  #removePendingHandshakes(arcRunId: ArcRunId): void {
    for (const handshake of this.#handshakes.listPending())
      if (handshake.triggerSelection.arcRunId === arcRunId)
        this.#handshakes.invalidate(handshake.id);
  }

  #dropProbe(arcRunId: ArcRunId): void {
    for (const batch of this.#activationBatches.values()) {
      if (!batch.pendingProbes.delete(arcRunId)) continue;
      if (batch.pendingProbes.size === 0) {
        this.#activationBatches.delete(batch.id);
        this.#settleActivationBatch(batch);
      }
    }
  }

  async #retirePending(owner: PendingRun): Promise<void> {
    if (owner.claimed || this.#pendingRuns.get(owner.arcRunId) !== owner)
      return;
    owner.released = true;
    this.#removePendingHandshakes(owner.arcRunId);
    this.#dropProbe(owner.arcRunId);
    try {
      await this.#retireExecution(owner.arcRunId);
    } finally {
      this.#pendingRuns.delete(owner.arcRunId);
    }
  }

  #ownPending(arcRunId: ArcRunId): PendingRun {
    let owner = this.#pendingRuns.get(arcRunId);
    if (!owner) {
      owner = {
        arcRunId,
        released: false,
        claimed: false,
        operations: new Set(),
      };
      this.#pendingRuns.set(arcRunId, owner);
    }
    const operation = this.#admission.getStore();
    if (operation) {
      owner.operations.add(operation);
      operation.owners.add(owner);
      if (operation.cancelled) owner.released = true;
    }
    if (owner.released || this.#stopped) throw new AdmissionCancelled();
    return owner;
  }

  #claimPending(arcRunId: ArcRunId): void {
    const owner = this.#ownPending(arcRunId);
    owner.claimed = true;
    this.#pendingRuns.delete(arcRunId);
    const execution = this.#moduleExecutions.get(arcRunId);
    if (execution) this.#admission.getStore()?.executions.delete(execution);
  }

  async #withAdmission<T>(
    signal: AbortSignal | undefined,
    run: () => Promise<T>,
  ): Promise<T> {
    let finish!: () => void;
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const operation: AdmissionOperation = {
      cancelled: false,
      executions: new Set(),
      owners: new Set(),
      done,
    };
    const abort = () => {
      operation.cancelled = true;
      for (const owner of operation.owners)
        if (!owner.claimed) owner.released = true;
      for (const execution of operation.executions) execution.abort();
    };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    this.#admissionOperations.add(operation);
    let failed = false;
    try {
      return await this.#admission.run(operation, run);
    } catch (error) {
      failed = true;
      const abortedExecution =
        (operation.cancelled || this.#stopped) &&
        error instanceof Error &&
        error.name === "AbortError";
      if (
        abortedExecution &&
        ![...operation.owners].some((owner) => owner.claimed)
      )
        throw new AdmissionCancelled();
      if (!abortedExecution && !(error instanceof AdmissionCancelled))
        operation.failure = error;
      throw error;
    } finally {
      try {
        const results = await Promise.allSettled(
          [...operation.owners]
            .filter(
              (owner) =>
                !owner.claimed &&
                (failed ||
                  operation.cancelled ||
                  owner.released ||
                  this.#stopped),
            )
            .map((owner) => this.#retirePending(owner)),
        );
        const errors = results.flatMap((result) =>
          result.status === "rejected" ? [result.reason] : [],
        );
        if (errors.length) {
          operation.failure = new AggregateError(
            errors,
            "Admission cleanup failed.",
          );
          throw operation.failure;
        }
      } finally {
        signal?.removeEventListener("abort", abort);
        for (const owner of operation.owners) {
          owner.operations.delete(operation);
          if (
            this.#pendingRuns.get(owner.arcRunId) === owner &&
            !this.#liveSessions.has(arcRunKey(owner.arcRunId)) &&
            !this.#handshakes.findPendingByRunId(owner.arcRunId) &&
            ![...this.#activationBatches.values()].some((batch) =>
              batch.pendingProbes.has(owner.arcRunId),
            )
          )
            this.#pendingRuns.delete(owner.arcRunId);
        }
        operation.executions.clear();
        operation.owners.clear();
        this.#admissionOperations.delete(operation);
        finish();
      }
    }
  }

  #liveAction(arcRunId: ArcRunId): LiveAction | undefined {
    const phase = this.#actionSession(arcRunId)?.phase;
    return phase?.kind === "live" ? phase.live : undefined;
  }

  #installFrontier(execution: ActionSession, frontier: RunFrontier): void {
    execution.frontier = frontier;
    execution.admissionId = frontier.frontierId;
    if (!frontier.canProgress) {
      execution.history = { entries: [], end: null };
      execution.phase = { kind: "ended" };
    }
  }

  /** Keep ordinary steps ordered across submission. Freeze can take the run
   * after the pending call commits and before the acknowledgment is applied. */
  #runActionStep<T>(
    arcRunId: ArcRunId,
    task: () => Promise<T>,
    reentry = false,
  ): Promise<T> {
    return this.#actionSteps.run(arcRunId, async () => {
      const acquire = async () => {
        const releaseAction = await this.#actionMutations.acquire(arcRunId);
        if (!reentry) return releaseAction;
        const releaseReentry = await this.#reentrySerializer.acquire(arcRunId);
        return () => {
          releaseReentry();
          releaseAction();
        };
      };
      let release = await acquire();
      const waitForModule: WaitForModuleAcknowledgments = async (
        submission,
      ) => {
        release();
        try {
          return await submission;
        } finally {
          release = await acquire();
        }
      };
      this.#moduleWaits.set(arcRunId, waitForModule);
      try {
        return await task();
      } finally {
        this.#moduleWaits.delete(arcRunId);
        release();
      }
    });
  }

  #mutateAction(
    arcRunId: ArcRunId,
    frontierId: string,
    operation: () => Promise<RunFrontier>,
  ): Promise<Extract<ArcHostStep, { kind: "action" }>> {
    return this.#runActionStep(arcRunId, async () => {
      const session = this.#actionSession(arcRunId);
      if (!frontierId)
        throw new TypeError(
          "Action advancement requires its originating frontierId.",
        );
      if (
        !session?.frontier ||
        !frontierId.startsWith(`${session.generation}:`)
      )
        throw new Error(
          "Begin action execution before advancing its frontier.",
        );
      const frontier = await this.#mutateActionLocked(arcRunId, operation);
      return {
        kind: "action",
        arcRunId,
        frontier,
        reactivationCount: session.reactivationCount,
        signal: session.signal,
      };
    });
  }

  /** Each caller mutation owns its returned frontier and cleanup on failure. */
  async #mutateActionLocked(
    arcRunId: ArcRunId,
    operation: () => Promise<RunFrontier>,
  ): Promise<RunFrontier> {
    const execution = this.#actionSession(arcRunId);
    if (!execution)
      throw new Error("Begin action execution before advancing its frontier.");
    try {
      this.#moduleExecutions.get(arcRunId)?.assertOpen();
      const frontier = await operation();
      this.#moduleExecutions.get(arcRunId)?.assertOpen();
      if (this.#actionSession(arcRunId) === execution)
        this.#installFrontier(execution, frontier);
      return frontier;
    } catch (error) {
      try {
        await this.#retireAction(arcRunId, execution);
      } catch (cleanupError) {
        this.#logger.info("arc_host.cleanup.failed", {
          arcRunId,
          message: String(cleanupError),
        });
      }
      throw error;
    }
  }

  /**
   * Register the declaration and implementer of one `host:*` module. The host
   * owns the host-module registry; embedders and connectors register a module
   * here rather than intercepting frontiers. At most one registration per
   * module. Duplicate registration rejects. Registration and the returned
   * unregister callback share the source registry's asynchronous mutation queue.
   */
  registerHostModule(
    module: string,
    impl: HostModule,
  ): Promise<() => Promise<void>> {
    return this.#registryMutations.run("registry", async () =>
      this.#registerHostModule(module, impl),
    );
  }

  #registerHostModule(module: string, impl: HostModule): () => Promise<void> {
    if (this.#hostModules.has(module)) {
      throw new Error(`Host module "${module}" already has an implementer.`);
    }

    const nextModules = new Map(this.#hostModules);
    nextModules.set(module, impl);
    const latestDocuments = this.#latestDocuments();
    const nextRuntime = this.#buildRuntime(
      latestDocuments,
      this.#hostModuleSpecs(nextModules),
    );
    assertHostDispatcherContracts(latestDocuments, nextModules);

    const ownedImplementation: HostModule = {
      ...impl,
      declaration: structuredClone(impl.declaration),
    };
    this.#hostModules.set(module, ownedImplementation);
    this.#latestRuntime = nextRuntime;
    this.#snapshotRuntimes.clear();
    return () =>
      this.#registryMutations.run("registry", async () => {
        if (this.#hostModules.get(module) !== ownedImplementation) return;

        const remainingModules = new Map(this.#hostModules);
        remainingModules.delete(module);
        const remainingDocuments = this.#latestDocuments();
        const remainingRuntime = this.#buildRuntime(
          remainingDocuments,
          this.#hostModuleSpecs(remainingModules),
        );
        assertHostDispatcherContracts(remainingDocuments, remainingModules);

        this.#hostModules.delete(module);
        this.#latestRuntime = remainingRuntime;
        this.#snapshotRuntimes.clear();
      });
  }

  #hostModuleSpecs(
    modules: ReadonlyMap<string, HostModule> = this.#hostModules,
  ): ReadonlyMap<string, HostModuleSpec> {
    return new Map(
      [...modules].map(([module, implementation]) => [
        module,
        implementation.declaration,
      ]),
    );
  }

  #latestDocuments(): ReadonlyMap<string, Document> {
    const documents = new Map<string, Document>();
    for (const registered of this.#arcs.values()) {
      if (!documents.has(registered.source)) {
        documents.set(registered.source, registered.document);
      }
    }
    return documents;
  }

  /** Detached declarations visible to a private draft, including modules it alone imports. */
  captureHostModuleDeclarations(): ReadonlyMap<string, HostModuleSpec> {
    return structuredClone(this.#hostModuleSpecs());
  }

  /** Capture detached published definitions for the selected roots and their imports. */
  async captureDocumentSnapshot(
    roots: readonly ArcRef[],
  ): Promise<ResolvedDocumentSnapshot> {
    const ids = new Map(this.#latestDocumentRecordIds);
    const modules = this.#hostModuleSpecs();
    const pending = roots.map((ref) => {
      if (!this.#arcs.has(ref)) throw new Error(`Unknown Arc root: ${ref}.`);
      return toArcRefParts(ref).source;
    });
    const documents = new Map<string, Document>();
    const hostModules = new Map<string, HostModuleSpec>();
    for (const source of pending) {
      if (documents.has(source)) continue;
      const id = ids.get(source);
      const record = id && (await this.#loadDocumentRecord(id));
      if (!record) throw new Error(`Missing document for ${source}.`);
      const document = structuredClone(record.document);
      documents.set(source, document);
      for (const binding of document.imports) pending.push(binding.source);
      for (const binding of document.hostModules) {
        const declaration = modules.get(binding.module);
        if (!declaration)
          throw new Error(`Missing host module ${binding.module}.`);
        hostModules.set(binding.module, structuredClone(declaration));
      }
    }
    return {
      documents: [...documents].map(([source, document]) => ({
        source,
        document,
      })),
      hostModules,
    };
  }

  #buildRuntime(
    documents: ReadonlyMap<string, Document>,
    hostModules: ReadonlyMap<string, HostModuleSpec> = this.#hostModuleSpecs(),
  ): Runtime {
    return createDocumentRuntime({
      documents: Array.from(documents, ([source, document]) => ({
        source,
        document,
      })),
      hostModules,
    });
  }

  /**
   * Register every root Arc in a parsed Arc document.
   *
   * `source` must match the source name used by imports and persisted Arc
   * refs. Registration adds the document to the latest in-process runtime,
   * stores the latest source for diagnostics, and stores an immutable document
   * record that future activation snapshots can reference. A dry run validates
   * the change without persisting or changing the live registry.
   */
  async registerArc(
    source: string,
    document: Document,
    manifest: ArcManifest = DEFAULT_ARC_MANIFEST,
    opts: { workspacePath?: string; replace?: boolean; dryRun?: boolean } = {},
  ): Promise<void> {
    const { dryRun, ...registrationOptions } = opts;
    return this.registerArcs(
      [{ source, document, manifest, ...registrationOptions }],
      { dryRun },
    );
  }

  /**
   * Validate and commit a complete Arc document update as one registry batch.
   * A dry run validates without persisting or changing the live registry.
   */
  async registerArcs(
    registrations: readonly ArcRegistrationInput[],
    { dryRun = false }: { dryRun?: boolean } = {},
  ): Promise<void> {
    return this.#registryMutations.run("registry", () =>
      this.#registerArcs(registrations, dryRun),
    );
  }

  async #registerArcs(
    registrations: readonly ArcRegistrationInput[],
    dryRun: boolean,
  ): Promise<void> {
    if (registrations.length === 0) return;
    const batchSources = new Set<string>();
    const prepared = registrations.flatMap((registration) => {
      const { source } = registration;
      if (batchSources.has(source)) {
        throw new Error(
          `Duplicate Arc source in registration batch: ${source}`,
        );
      }
      batchSources.add(source);
      if ("delete" in registration) {
        if (
          registration.delete !== true ||
          Object.keys(registration).some(
            (key) => key !== "source" && key !== "delete",
          )
        ) {
          throw new TypeError(
            "Arc deletion accepts only source and delete: true.",
          );
        }
        return [];
      }
      const document = structuredClone(registration.document);
      if (document.roots.length === 0) {
        throw new Error(`Document for source "${source}" has no arc roots.`);
      }
      assertWorkerRoleContracts(source, document);
      const manifest = parseArcManifest(
        registration.manifest ?? DEFAULT_ARC_MANIFEST,
      );
      const workspacePath =
        manifest.workspaceScope === "arc" &&
        registration.workspacePath !== undefined
          ? resolve(registration.workspacePath)
          : undefined;
      if (!registration.replace) {
        for (const root of document.roots) {
          const arc = toArcRef(source, root.identifier);
          if (this.#arcs.has(arc)) {
            throw new Error(
              `Duplicate registered ArcRef: ${source}/${root.identifier} (${arc})`,
            );
          }
        }
        if (this.#latestDocumentRecordIds.has(source)) {
          throw new Error(`Arc source already registered: ${source}`);
        }
      }
      return [{ source, document, manifest, workspacePath }];
    });

    // Build the prospective latest runtime before committing any registration
    // state. Existing runs remain pinned to their immutable document snapshots;
    // only future trigger evaluation sees this replacement.
    const latestDocuments = new Map(this.#latestDocuments());
    for (const source of batchSources) latestDocuments.delete(source);
    for (const registration of prepared) {
      latestDocuments.set(registration.source, registration.document);
    }
    const nextRuntime = this.#buildRuntime(latestDocuments);
    assertHostDispatcherContracts(latestDocuments, this.#hostModules);
    if (dryRun) return;

    const at = new Date().toISOString();
    const commits = prepared.map((registration) => ({
      ...registration,
      documentRecordId: `arc-doc:${randomUUID()}`,
    }));
    for (const commit of commits) {
      await this.#store.putArcDocumentRecord({
        id: commit.documentRecordId,
        source: commit.source,
        document: commit.document,
        manifest: commit.manifest,
        createdAt: at,
      });
      await this.#store.putArcSource(commit.source, commit.document);
    }
    const retainedAvailability = new Map<
      ArcRef,
      RegisteredArc["availability"]
    >();
    const nextRoots = new Set(
      commits.flatMap((commit) =>
        commit.document.roots.map((root) =>
          toArcRef(commit.source, root.identifier),
        ),
      ),
    );
    for (const [arcRef, registered] of this.#arcs) {
      if (!batchSources.has(registered.source)) continue;
      if (nextRoots.has(arcRef))
        retainedAvailability.set(arcRef, registered.availability);
      else registered.availability.available = false;
      this.#arcs.delete(arcRef);
    }
    for (const source of batchSources)
      this.#latestDocumentRecordIds.delete(source);
    this.#latestRuntime = nextRuntime;
    for (const commit of commits) {
      this.#latestDocumentRecordIds.set(commit.source, commit.documentRecordId);
      for (const root of commit.document.roots) {
        const arc = toArcRef(commit.source, root.identifier);
        this.#arcs.set(arc, {
          availability: retainedAvailability.get(arc) ?? { available: true },
          source: commit.source,
          identifier: root.identifier,
          document: commit.document,
          documentRecordId: commit.documentRecordId,
          manifest: commit.manifest,
          workspacePath: commit.workspacePath,
        });
        this.#logger.info("arc_host.registered", {
          source: commit.source,
          root: root.identifier,
          manifest: commit.manifest,
          workspacePath: commit.workspacePath,
        });
      }
    }
  }

  /** Read latest node metadata, or pinned metadata for a supplied run/probe ID. */
  async nodeInfoForRef(ref: NodeRef, arcRunId?: ArcRunId): Promise<NodeInfo> {
    let runtime = this.#latestRuntime;
    if (arcRunId !== undefined) {
      const live = this.#liveSessions.get(arcRunKey(arcRunId));
      const liveSnapshotId =
        live?.kind === "triggering"
          ? live.snapshotId
          : this.#liveAction(arcRunId)?.state.snapshotId;
      const snapshotId =
        liveSnapshotId ?? (await this.#stateFor(arcRunId))?.snapshotId;
      if (!snapshotId) throw new Error(`Unknown Arc run ${arcRunId}.`);
      runtime = await this.#runtimeForSnapshot(snapshotId);
    }
    const node = runtime.nodeForRef(ref);
    if (!node) {
      throw new Error(
        arcRunId === undefined
          ? `No registered Arc node for source ref ${ref}.`
          : `Arc run ${arcRunId} snapshot has no node for source ref ${ref}.`,
      );
    }
    return nodeInfo(node);
  }

  /**
   * Set of worker roles referenced by any registered arc document.
   *
   * Includes `DEFAULT_WORKER_ROLE` because any instruction without a declared
   * worker role falls back to it at dispatch time. Used by transport connectors
   * to expand wildcard delivery rules against the actual roles present in the
   * deployment.
   */
  knownWorkerRoles(): Set<string> {
    const roles = new Set<string>([DEFAULT_WORKER_ROLE]);
    for (const arc of this.#arcs.values()) {
      visitWorkerParams(arc.document, (params) =>
        roles.add(roleFromHostParams(params)),
      );
    }
    return roles;
  }

  /**
   * Returns a view of current live preparation or persisted execution.
   * Returns undefined when neither exists for the identity. Persisted execution
   * takes precedence. At run:started, the selected run has an actioning view.
   * Reads capture live preparation before awaiting storage and never persist it.
   */
  async getRunView(arcRunId: ArcRunId): Promise<ArcRunView | undefined> {
    const preparation = this.#readPreparationView(arcRunId);
    const state = await this.#store.getState(arcRunKey(arcRunId));
    if (state?.frozen) return undefined;
    return state
      ? arcRunView(state, this.#actionSession(arcRunId)?.generation)
      : preparation;
  }

  /** Validate a module's issued route and return its pinned execution environment. */
  getModuleWorkContext(
    arcRunId: ArcRunId,
    hostCallId: string,
    role: string,
    contextKey: string,
    signal: AbortSignal,
  ): ModuleWorkContext {
    const execution = this.#moduleExecutions.get(arcRunId);
    if (!execution) throw new Error("Module execution is no longer live.");
    return execution.workContext(hostCallId, role, contextKey, signal);
  }

  #assertModuleExecution(arcRunId: ArcRunId, execution: ModuleExecution): void {
    if (this.#moduleExecutions.get(arcRunId) !== execution)
      throw new Error("Module execution was replaced.");
    execution.assertOpen();
  }

  async #prepareActionModuleWork(
    arcRunId: ArcRunId,
    execution: ModuleExecution,
    state: ArcRunRuntimeState,
  ): Promise<(call: HostCall) => Promise<ModuleWorkContext>> {
    const environment = await this.#actionWorkspaceContext(state);
    const runtime = await this.#runtimeForSnapshot(state.snapshotId);
    this.#assertModuleExecution(arcRunId, execution);
    return async (call) => {
      const role = roleFromHostParams(call.hostParams);
      const isolation = this.#effectiveContextIsolation(
        state,
        runtime,
        call.sourceRef,
      );
      this.#assertModuleExecution(arcRunId, execution);
      return {
        ...environment,
        role,
        contextKey: this.#actionContextKey(
          arcRunId,
          state,
          role,
          call.sourceRef,
          isolation,
        ),
      };
    };
  }

  #actionContextKey(
    arcRunId: ArcRunId,
    state: ArcRunRuntimeState,
    role: string,
    sourceRef: NodeRef,
    isolation: ContextIsolation,
  ): string {
    return workerContextKeyForOwner(
      arcRunId,
      state.reactivationCount,
      isolation === "role"
        ? { kind: "role", role }
        : { kind: "node", role, sourceRef },
    );
  }

  async #actionWorkspaceContext(
    state: ArcRunRuntimeState,
  ): Promise<RoutineContext> {
    const { manifest } = await this.#sourceRecordForSnapshot(
      state.snapshotId,
      state.arcRef,
    );
    return {
      workspacePath: state.workspacePath,
      workspaceBundle: { ...manifest.bundle },
    };
  }

  async getRunWorkspaceContext(arcRunId: ArcRunId): Promise<{
    workspacePath: string;
    workspaceBundle: Record<string, string>;
    reactivationCount: number;
  }> {
    const action = this.#liveAction(arcRunId);
    const live = this.#liveSessions.get(arcRunKey(arcRunId));
    if (action) {
      return {
        ...(await this.#actionWorkspaceContext(action.state)),
        reactivationCount: action.state.reactivationCount,
      };
    }
    if (live?.kind === "triggering") {
      return {
        ...(await this.#triggerWorkspaceContext(live.brief, {
          snapshotId: live.snapshotId,
          root:
            live.origin?.kind === "deflected"
              ? live.origin.state.arcRef
              : undefined,
        })),
        reactivationCount: 0,
      };
    }

    const state = await this.#store.getState(arcRunKey(arcRunId));
    if (!state || state.frozen) {
      throw new Error(`Arc run ${arcRunId} has no workspace context.`);
    }
    return {
      ...(await this.#actionWorkspaceContext(state)),
      reactivationCount: state.reactivationCount,
    };
  }

  /**
   * Delete abandoned run workspaces under the artifact root, returning the count.
   *
   * Until trigger-stage semantic work was exempted from workspace
   * materialization, every trigger probe created a run workspace under its
   * provisional probe id — an id that is not a run and never becomes one — so a
   * deployment accumulates one empty directory per probe. This removes those
   * leftovers.
   *
   * Three gates keep it from touching live data, and the last makes loss
   * structurally impossible:
   *
   * 1. Only directories named exactly as `defaultRunWorkspaceRoot` writes them
   *    are considered, so an arc-scoped or discovered workspace that happens to
   *    sit under the artifact root is never a candidate.
   * 2. Only ids with no persisted run state are considered.
   * 3. Removal uses `rmdir`, which fails on a non-empty directory. A probe
   *    workspace is empty by construction because nothing ever wrote to it, so
   *    anything holding content survives even if the first two gates are wrong.
   */
  async pruneOrphanedRunWorkspaces(): Promise<number> {
    const root = resolve(this.#artifactRoot);
    let entries: Dirent[];
    try {
      entries = await readdir(root, { withFileTypes: true });
    } catch {
      // No artifact root yet: nothing was ever materialized.
      return 0;
    }

    let removed = 0;
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const arcRunId = runIdFromWorkspaceDirName(entry.name);
      if (arcRunId === undefined) continue;
      if (await this.#store.getState(arcRunKey(arcRunId))) continue;
      try {
        await rmdir(join(root, entry.name));
      } catch {
        // Non-empty, or removed concurrently. Either way, leave it alone.
        continue;
      }
      removed += 1;
      this.#logger.info("arc_host.workspace.orphan_pruned", {
        arcRunId,
        workspacePath: join(root, entry.name),
      });
    }
    if (removed > 0) {
      this.#logger.info("arc_host.workspace.orphans_pruned", {
        artifactRoot: root,
        removed,
      });
    }
    return removed;
  }

  /** List runs by owner and freeze status. Ordinary lists hide frozen runs. */
  async listRunViews(
    filter: RunViewFilter | string = {},
  ): Promise<ArcRunView[]> {
    const { ownerPrincipal, frozen = false } =
      typeof filter === "string" ? { ownerPrincipal: filter } : filter;
    const runs: ArcRunView[] = [];
    const liveIds = new Set<ArcRunId>();
    const generations = new Map<ArcRunId, string>();
    if (frozen !== true) {
      for (const [key, session] of this.#liveSessions) {
        const id = decodeURIComponent(key);
        liveIds.add(id);
        if (session.kind === "actioning")
          generations.set(id, session.generation);
      }
      for (const handshake of this.#handshakes.listPending())
        liveIds.add(handshake.triggerSelection.arcRunId);
    }
    for await (const [, state] of this.#store.listStates()) {
      liveIds.delete(state.arcRunId);
      if (
        (frozen === "all" || Boolean(state.frozen) === frozen) &&
        (ownerPrincipal === undefined ||
          state.ownerPrincipal === ownerPrincipal)
      )
        runs.push(arcRunView(state, generations.get(state.arcRunId)));
    }
    for (const id of liveIds) {
      const view = this.#readPreparationView(id);
      if (
        view &&
        (ownerPrincipal === undefined || view.ownerPrincipal === ownerPrincipal)
      )
        runs.push(view);
    }
    return runs.sort((a, b) => {
      if (a.stage === "actioning" && b.stage === "actioning")
        return (
          b.updatedAt.localeCompare(a.updatedAt) ||
          a.arcRunId.localeCompare(b.arcRunId)
        );
      if (a.stage === "actioning") return 1;
      if (b.stage === "actioning") return -1;
      return a.arcRunId.localeCompare(b.arcRunId);
    });
  }

  #readPreparationView(arcRunId: ArcRunId): ArcRunView | undefined {
    const handshake = this.#handshakes.findPendingByRunId(arcRunId);
    if (handshake)
      return {
        stage: "handshaking",
        arcRunId,
        ownerPrincipal: handshake.principal,
        arcRef: handshake.arcRef,
        handshakeId: handshake.id,
      };
    const live = this.#liveSessions.get(arcRunKey(arcRunId));
    if (live?.kind === "triggering")
      return {
        stage: "triggering",
        arcRunId,
        ownerPrincipal: live.request.principal,
        ...(live.origin?.kind === "deflected"
          ? { arcRef: live.origin.state.arcRef }
          : {}),
        workspacePath: live.workspacePath,
      };
    const preparation = live?.kind === "actioning" ? live.preparation : live;
    if (preparation?.kind === "preparing")
      return {
        stage: "preparing",
        arcRunId,
        ownerPrincipal: preparation.ownerPrincipal,
        arcRef: preparation.arcRef,
        ...(preparation.workspacePath !== undefined
          ? { workspacePath: preparation.workspacePath }
          : {}),
      };
    return undefined;
  }

  #prepare(id: ArcRunId, ownerPrincipal: string, arcRef: ArcRef) {
    this.#ownPending(id);
    const key = arcRunKey(id);
    const current = this.#liveSessions.get(key);
    if (current?.kind === "preparing") return current;
    const entry = {
      kind: "preparing" as const,
      ownerPrincipal,
      arcRef,
      workspacePath: undefined as string | undefined,
    };
    this.#liveSessions.set(key, entry);
    return entry;
  }

  #releasePreparation(id: ArcRunId, entry: LiveArcSession): void {
    const key = arcRunKey(id);
    if (this.#liveSessions.get(key) === entry) this.#liveSessions.delete(key);
  }

  /** Append a routed message without starting or advancing execution. */
  async recordMessage(
    arcRunId: ArcRunId,
    message: HistoryMessage,
  ): Promise<void> {
    const entry = historyEntry(message);
    const live = this.#liveSessions.get(arcRunKey(arcRunId));
    if (live?.kind === "triggering") {
      live.history.push(entry);
      return;
    }
    // Order writes with reentry and freeze. An in-flight message must not
    // block an interruption from advancing on the last committed snapshot.
    await this.#reentrySerializer.run(arcRunId, async () => {
      const state = await this.#store.getState(arcRunKey(arcRunId));
      if (!state || state.frozen)
        throw new Error(
          "Cannot record a message on a missing or frozen Arc run.",
        );
      await this.#historyStore.appendEntry(arcRunId, entry);
    });
  }

  /**
   * Activate from a message or continue an existing run and return its steps.
   *
   * With `input.arcRunId`, continues an active run and returns its `action` step,
   * or `[]` for inactive executions and entries with no work. Without it,
   * evaluates registered arc triggers and returns the activation fork —
   * `action`/`handshake`/`rejected` steps, or a single still-resolving `trigger`
   * step for a semantic trigger. An empty array means this entry produced no
   * work. Each step carries at most one run identity; plurality lives in the array.
   */
  async begin(input: BeginInput): Promise<ArcHostStep[]> {
    if (this.#stopped) return [];
    if (input.arcRunId !== undefined) {
      const arcRunId = input.arcRunId;
      return this.#runActionStep(arcRunId, async () => {
        const state = await this.#store.getState(arcRunKey(arcRunId));
        if (state && (state.frozen || state.lifecycle !== "active")) return [];
        const live = this.#liveSessions.get(arcRunKey(arcRunId));
        if (live?.kind === "triggering")
          return [
            {
              kind: "trigger",
              arcRunId,
              frontier: live.frontier!,
            },
          ];
        if (!state) return [];
        const retained = this.#actionSession(arcRunId);
        if (
          retained?.frontier &&
          (retained.phase.kind !== "ended" ||
            !(await this.#canAdvance(arcRunId)))
        ) {
          const frontier = await this.#mutateActionLocked(arcRunId, () =>
            this.#resumeRetainedAction(arcRunId, retained),
          );
          return [
            {
              kind: "action",
              arcRunId,
              frontier,
              reactivationCount: retained.reactivationCount,
              signal: retained.signal,
            },
          ];
        }
        const session = await this.#newActionSession(
          arcRunId,
          state.reactivationCount,
        );
        try {
          const frontier = await this.#mutateActionLocked(arcRunId, () =>
            this.#beginActioning(arcRunId),
          );
          if (frontier.status === "idle") {
            await this.#retireAction(arcRunId, session);
            return [];
          }
          return [
            {
              kind: "action",
              arcRunId,
              frontier,
              reactivationCount: session.reactivationCount,
              signal: session.signal,
            },
          ];
        } catch (error) {
          await this.#retireAction(arcRunId, session);
          throw error;
        }
      });
    }

    try {
      return await this.#withAdmission(input.signal, () =>
        this.#beginTriggering(input),
      );
    } catch (error) {
      if (error instanceof AdmissionCancelled) return [];
      throw error;
    }
  }

  /**
   * Advance a run's trigger frontier with semantic reports. Returns the next
   * steps: `[trigger]` for another round, the fan-out set once it settles, or
   * `[]` when idle. Each round sees the probe’s conversation so far.
   */
  advanceTrigger(
    arcRunId: ArcRunId,
    input: AdvanceTriggerInput,
  ): Promise<ArcHostStep[]> {
    assertAdvanceTriggerInput(input);
    const live = this.#liveSessions.get(arcRunKey(arcRunId));
    if (live?.kind !== "triggering") return Promise.resolve([]);
    return this.#withAdmission(live.request.signal, () =>
      this.#actionMutations.run(arcRunId, async () => {
        const owner = this.#pendingRuns.get(arcRunId);
        if (!owner || owner.released) return [];
        this.#ownPending(arcRunId);
        const steps = await this.#advanceTriggering(arcRunId, input);
        if (this.#liveSessions.get(arcRunKey(arcRunId))?.kind !== "triggering")
          this.#pendingRuns.delete(arcRunId);
        return steps;
      }),
    ).catch((error) => {
      if (error instanceof AdmissionCancelled) return [];
      throw error;
    });
  }

  /** Admit worker feedback or one host module outcome against the current execution. */
  async advanceAction(
    arcRunId: ArcRunId,
    frontierId: string,
    input: AdvanceActionInput,
  ): Promise<ArcHostStep> {
    assertAdvanceActionInput(input);
    return this.#mutateAction(arcRunId, frontierId, async () => {
      const execution = this.#actionSession(arcRunId)!;
      if (
        !execution.frontier!.canProgress ||
        execution.admissionId !== frontierId
      )
        return execution.frontier!;
      return this.#advanceActioning(arcRunId, input);
    });
  }

  /** Under the action lock, extend the session's committed prefix through one captured end. */
  async #refreshActionHistory(
    arcRunId: ArcRunId,
  ): Promise<readonly HistoryEntry[]> {
    const history = this.#actionSession(arcRunId)!.history;
    const end = await this.#historyStore.endCursor(arcRunId);
    if (!structurallyEqual(history.end, end)) {
      // A failed read retires this execution along with its partial prefix.
      for await (const { entry } of this.#historyStore.readEntries(
        arcRunId,
        history.end,
        end,
      ))
        history.entries.push(entry);
      history.end = end;
    }
    return history.entries;
  }

  async #resumeRetainedAction(
    arcRunId: ArcRunId,
    execution: ActionSession,
  ): Promise<RunFrontier> {
    const phase = execution.phase;
    if (phase.kind !== "live" || !(await this.#canAdvance(arcRunId)))
      return execution.frontier!;
    const live = phase.live;
    if (phase.settlement !== "pending") return execution.frontier!;
    const runtime = await this.#runtimeForSnapshot(live.state.snapshotId);
    const history = await this.#refreshActionHistory(arcRunId);
    const snapshot = bindDialogSnapshot(history);
    if (!(await this.#canAdvance(arcRunId))) return execution.frontier!;
    return this.#settleActioningAdvance(
      runtime,
      arcRunKey(arcRunId),
      live.recorder,
      arcRunId,
      live.state,
      live.brief,
      snapshot,
    );
  }

  async #beginTriggering(
    input: Extract<BeginInput, { arcRunId?: undefined }>,
  ): Promise<ArcHostStep[]> {
    if (input.signal?.aborted || this.#stopped) return [];
    const request = activationRequestFrom(input);
    const runtime = this.#latestRuntime;
    const origin: Extract<TriggerProbeOrigin, { kind: "fresh" }> = {
      kind: "fresh",
      recordIds: new Map(this.#latestDocumentRecordIds),
      arcs: new Map(this.#arcs),
    };
    runtime.init();
    if (input.signal?.aborted || this.#stopped) return [];
    const batchId = `activation-batch:${randomUUID()}`;
    const batch: ActivationBatch = {
      id: batchId,
      phase: "collecting",
      inbound: historyEntry(input.message),
      request,
      groups: new Map(),
      pendingProbes: new Set(),
    };
    this.#activationBatches.set(batch.id, batch);

    try {
      const steps: ArcHostStep[] = [];
      steps.push(
        ...(await this.#startActivationProbe(batch, origin, runtime, [])),
      );
      const deflectedStates: ArcRunState[] = [];
      if (request.signal?.aborted) throw new AdmissionCancelled();
      for await (const [, state] of this.#store.listStates()) {
        if (request.signal?.aborted) throw new AdmissionCancelled();
        if (
          state.frozen ||
          state.ownerPrincipal !== request.principal ||
          state.lifecycle !== "deflected" ||
          (request.arcRefs !== undefined &&
            !request.arcRefs.includes(state.arcRef))
        ) {
          continue;
        }
        deflectedStates.push(state);
      }
      deflectedStates.sort(
        (a, b) =>
          a.arcRef.localeCompare(b.arcRef) ||
          a.createdAt.localeCompare(b.createdAt) ||
          a.arcRunId.localeCompare(b.arcRunId),
      );
      for (const [order, state] of deflectedStates.entries()) {
        if (request.signal?.aborted) throw new AdmissionCancelled();
        const runtime = await this.#runtimeForSnapshot(state.snapshotId);
        const reactivationCount = state.reactivationCount + 1;
        steps.push(
          ...(await this.#startActivationProbe(
            batch,
            { kind: "deflected", state, reactivationCount, order },
            runtime,
            state.traversals,
          )),
        );
      }

      if (request.signal?.aborted) throw new AdmissionCancelled();

      if (batch.pendingProbes.size > 0) return steps;
      return await this.#finalizeActivationBatch(batch);
    } catch (error) {
      this.#activationBatches.delete(batch.id);
      const cleanup = await Promise.allSettled(
        [...batch.pendingProbes.keys()].map((probeId) =>
          this.#actionMutations.run(probeId, () =>
            this.#retireExecution(probeId),
          ),
        ),
      );
      const errors = cleanup.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
      );
      if (errors.length)
        throw new AggregateError(
          [error, ...errors],
          "Activation cleanup failed.",
        );
      if (error instanceof AdmissionCancelled) return [];
      throw error;
    }
  }

  async #startActivationProbe(
    batch: ActivationBatch,
    origin: TriggerProbeOrigin,
    runtime: Runtime,
    traversals: ArcTraversalSet,
  ): Promise<ArcHostStep[]> {
    const probeId: ArcRunId = `arc-run:${randomUUID()}`;
    if (batch.request.signal?.aborted) throw new AdmissionCancelled();
    this.#ownPending(probeId);
    batch.pendingProbes.add(probeId);
    return this.#actionMutations.run(probeId, async () => {
      const recorder = this.#newRecorder(
        runtime,
        origin.kind === "deflected" ? origin.state.arcRunId : probeId,
        {
          reactivationCount:
            origin.kind === "deflected" ? origin.reactivationCount : 0,
        },
      );
      await this.#openModuleExecution(probeId, false);
      let handedOff = false;
      let failed = false;
      let failure: unknown;
      try {
        const history = [batch.inbound];
        const snapshot = bindDialogSnapshot(history);
        const planned = await this.#planTrigger(probeId, snapshot, recorder, {
          traversals,
          arcRefs:
            origin.kind === "deflected"
              ? [origin.state.arcRef]
              : batch.request.arcRefs,
          snapshotId:
            origin.kind === "deflected" ? origin.state.snapshotId : undefined,
          recordIds: origin.kind === "fresh" ? origin.recordIds : undefined,
          root: origin.kind === "deflected" ? origin.state.arcRef : undefined,
        });
        if (batch.request.signal?.aborted) throw new AdmissionCancelled();
        if (planned.status === "idle") return [];
        if (planned.status === "matched") {
          this.#collectProbeMatches(batch, origin, planned, recorder, history);
          return [];
        }

        const started = await this.#startTriggeringFromReadyPlan(
          probeId,
          planned,
          history,
          snapshot,
          { request: batch.request },
          recorder,
        );
        const live = this.#liveSessions.get(arcRunKey(probeId));
        if (live?.kind === "triggering") {
          this.#liveSessions.set(arcRunKey(probeId), {
            ...live,
            batchId: batch.id,
            origin,
          });
        }
        handedOff = true;
        return [
          {
            kind: "trigger",
            arcRunId: started.arcRunId,
            frontier: started.frontier,
          },
        ];
      } catch (error) {
        failed = true;
        failure = error;
        throw error;
      } finally {
        if (!handedOff) {
          batch.pendingProbes.delete(probeId);
          try {
            await this.#retireExecution(probeId);
            this.#pendingRuns.delete(probeId);
          } catch (error) {
            if (!failed) throw error;
            throw new AggregateError(
              [failure, error],
              "Trigger probe cleanup failed.",
            );
          }
        }
      }
    });
  }

  #collectProbeMatches(
    batch: ActivationBatch,
    origin: TriggerProbeOrigin,
    planned: Extract<TriggerPlanResult, { status: "matched" }>,
    recorder: RecordingRuntime,
    triggerHistory: readonly HistoryEntry[],
    recordedSteps?: readonly TriggerReplayStep[],
  ): void {
    if (batch.phase !== "collecting") return;
    const triggerSteps = recordedSteps ?? recorder.drainTriggerBuffer();
    for (const [matchOrder, match] of planned.matches.entries()) {
      const originOrder =
        origin.kind === "fresh" ? matchOrder : 1_000_000 + origin.order;
      const group = batch.groups.get(match.arcRef) ?? {
        arcRef: match.arcRef,
        reentries: [],
        order: originOrder,
      };
      group.order = Math.min(group.order, originOrder);
      if (origin.kind === "fresh") {
        const registration = origin.arcs.get(match.arcRef);
        if (!registration)
          throw new Error(`Missing captured registration for ${match.arcRef}.`);
        const arcDescription = recorder.nodeInfoForRef(
          match.arcRef,
        ).description;
        const selection: PendingTriggerSelection = {
          ...pendingTriggerSelection(
            `arc-run:${randomUUID()}`,
            match,
            planned.snapshotId,
            triggerHistory,
          ),
          ...(arcDescription !== undefined ? { arcDescription } : {}),
          triggerSteps: [...triggerSteps],
        };
        this.#freshRegistrations.set(selection, registration);
        group.fresh = selection;
      } else if (match.arcRef === origin.state.arcRef) {
        const arcDescription = recorder.nodeInfoForRef(
          match.arcRef,
        ).description;
        group.reentries.push({
          arcRunId: origin.state.arcRunId,
          arcRef: origin.state.arcRef,
          ...(arcDescription !== undefined ? { arcDescription } : {}),
          deps: [...match.deps],
          snapshotId: origin.state.snapshotId,
          traversals: structuredClone(match.traversals),
          triggerHistory,
          triggerSteps: [...triggerSteps],
          expectedUpdatedAt: origin.state.updatedAt,
          reactivationCount: origin.reactivationCount,
        });
      }
      batch.groups.set(match.arcRef, group);
    }
  }

  #claimActivationBatch(batch: ActivationBatch): boolean {
    if (
      batch.phase !== "collecting" ||
      this.#activationBatches.get(batch.id) !== batch
    )
      return false;
    batch.phase = "finalizing";
    this.#activationBatches.delete(batch.id);
    this.#finalizingBatches.set(batch.id, batch);
    return true;
  }

  #finalizeActivationBatch(batch: ActivationBatch): Promise<ArcHostStep[]> {
    if (!this.#claimActivationBatch(batch)) return Promise.resolve([]);
    return this.#trackBatchOperation(this.#finishActivationBatch(batch));
  }

  async #finishActivationBatch(batch: ActivationBatch): Promise<ArcHostStep[]> {
    const groups = [...batch.groups.values()].sort(
      (a, b) => a.order - b.order || a.arcRef.localeCompare(b.arcRef),
    );
    const selected =
      batch.request.activationPolicy === "first" ? groups.slice(0, 1) : groups;
    const steps: ArcHostStep[] = [];

    try {
      for (const group of selected) {
        if (
          batch.request.signal?.aborted ||
          this.#admission.getStore()?.cancelled ||
          this.#stopped
        )
          break;
        const placeholder =
          group.fresh ?? this.#placeholderSelection(group.reentries[0]!);
        if (batch.request.activationPolicy === "choose") {
          steps.push(
            this.#handshakeStep(
              this.#stageArcChoiceHandshake(
                group.arcRef,
                batch.request,
                placeholder,
                {
                  reentrySelections: group.reentries,
                  freshAvailable: group.fresh !== undefined,
                },
              ),
            ),
          );
          continue;
        }

        const activeCandidates = group.fresh
          ? await this.#findRunChoiceCandidates(
              batch.request.principal,
              group.arcRef,
            )
          : [];
        const reentryCandidates = await this.#runChoiceViews(group.reentries);
        if (
          batch.request.signal?.aborted ||
          this.#admission.getStore()?.cancelled ||
          this.#stopped
        )
          break;
        const candidates = [...activeCandidates, ...reentryCandidates].sort(
          (a, b) => b.updatedAt.localeCompare(a.updatedAt),
        );
        if (candidates.length > 0) {
          steps.push(
            this.#handshakeStep(
              this.#stageRunChoiceHandshake(
                group.arcRef,
                candidates,
                batch.request,
                placeholder,
                {
                  reentrySelections: group.reentries,
                  freshAvailable: group.fresh !== undefined,
                },
              ),
            ),
          );
        } else if (group.fresh) {
          const handshake = await this.#stageHandshakeForTriggerSelection(
            group.fresh,
            batch.request.principal,
            batch.request,
          );
          if (
            batch.request.signal?.aborted ||
            this.#admission.getStore()?.cancelled ||
            this.#stopped
          ) {
            if (handshake) this.#handshakes.invalidate(handshake.id);
            break;
          }
          if (handshake) {
            steps.push(this.#handshakeStep(handshake));
            continue;
          }
          const started = await this.#activateFromTriggerSelection(
            group.fresh,
            {
              ownerPrincipal: batch.request.principal,
            },
          );
          steps.push(
            started.kind === "invalid"
              ? {
                  kind: "rejected",
                  arcRef: group.arcRef,
                  reason: started.reason,
                }
              : started,
          );
        }
      }
    } catch (error) {
      if (error instanceof AdmissionCancelled) return steps;
      await Promise.allSettled(
        steps.map((step) =>
          step.kind === "action"
            ? this.releaseAction(step.arcRunId, step.frontier.frontierId)
            : step.kind === "handshake"
              ? this.#handshakes.invalidate(step.handshakeId)
              : undefined,
        ),
      );
      throw error;
    } finally {
      this.#settleActivationBatch(batch);
    }
    return steps;
  }

  #settleActivationBatch(batch: ActivationBatch): void {
    batch.phase = "settled";
    batch.groups.clear();
    batch.pendingProbes.clear();
    if (this.#finalizingBatches.get(batch.id) === batch)
      this.#finalizingBatches.delete(batch.id);
  }

  #placeholderSelection(
    selection: PendingReentrySelection,
  ): PendingTriggerSelection {
    const { arcDescription } = selection;
    return {
      arcRunId: `arc-run:${randomUUID()}`,
      arcRef: selection.arcRef,
      ...(arcDescription !== undefined ? { arcDescription } : {}),
      deps: selection.deps,
      snapshotId: selection.snapshotId,
      traversals: selection.traversals,
      triggerHistory: selection.triggerHistory,
      triggerSteps: selection.triggerSteps,
    };
  }

  async #beginActioning(arcRunId: ArcRunId): Promise<RunFrontier> {
    const events: RunEventCollection = {
      staged: [],
      committed: [],
      onCommit: [],
    };
    try {
      const key = arcRunKey(arcRunId);
      const state = await this.#stateFor(arcRunId);
      if (!state) {
        const frontier = idleFrontier(arcRunId);
        this.#logger.info("arc_host.run.begun", {
          arcRunId,
          phase: "actioning",
          arcStatus: frontier.status,
          work: workSummary(frontier),
        });
        return frontier;
      }

      const runtime = await this.#runtimeForSnapshot(state.snapshotId);
      const history = await this.#refreshActionHistory(arcRunId);
      const snapshot = bindDialogSnapshot(history);
      const recorder = this.#newRecorder(runtime, arcRunId, {
        reactivationCount: state.reactivationCount,
      });
      recorder.setHostModuleState(state.hostModules);
      const brief = await recorder.start(state.traversals, snapshot);
      const settled = await this.#settle(
        runtime,
        recorder,
        arcRunId,
        state,
        brief,
        snapshot,
        { events },
      );
      this.#trackActioningSession(key, settled, recorder);
      this.#logger.info("arc_host.run.begun", {
        arcRunId,
        arcRef: state.arcRef,
        phase: "actioning",
        arcStatus: settled.frontier.status,
        work: workSummary(settled.frontier),
      });
      return settled.frontier;
    } finally {
      this.#enqueueRunEvents(events);
    }
  }

  /**
   * Resolve a previously staged activation handshake.
   *
   * Validates the supplied values and produces the next step — a fresh
   * activation's `action` step, a next-round `handshake` step, or a `rejected`
   * step — or a `joined` outcome naming a validated active run for worker hub
   * to publish as attachment. The submission input is not
   * delivered to that run. An activation commits the held message once.
   */
  async resolveHandshake(
    id: string,
    values: HandshakeResolution,
    opts: {
      clientId?: string;
      signal?: AbortSignal;
    } = {},
  ): Promise<ResolveHandshakeResult> {
    return this.#withAdmission(opts.signal, () =>
      this.#handshakeResolutions.run(id, async () => {
        const operation: PreparationOperation = { signal: opts.signal };
        try {
          const result = await this.#resolveHandshaking(
            id,
            values,
            opts,
            operation,
          );
          if (result.status === "invalid" && !this.#handshakes.get(id))
            return { status: "missing" };
          return result;
        } catch (error) {
          if (error instanceof AdmissionCancelled) return { status: "missing" };
          if (!(error instanceof FreshActivationUnavailable)) throw error;
          return this.#missingFreshHandshake(id, error.message);
        } finally {
          if (operation.arcRunId && operation.entry)
            this.#releasePreparation(operation.arcRunId, operation.entry);
        }
      }),
    );
  }

  async #resolveHandshaking(
    id: string,
    values: HandshakeResolution,
    opts: {
      clientId?: string;
    },
    operation: PreparationOperation,
  ): Promise<ResolveHandshakeResult> {
    const clientId = opts.clientId;
    const handshake = this.#handshakes.get(id);
    if (!handshake) return { status: "missing" };
    this.#ownPending(handshake.triggerSelection.arcRunId);
    if (
      clientId !== undefined &&
      handshake.clientId !== "" &&
      handshake.clientId !== clientId
    ) {
      this.#logger.info("arc_host.handshake.cross_client_resolve", {
        handshakeId: id,
        stagedClientId: handshake.clientId,
        resolvingClientId: clientId,
      });
    }

    if ("decline" in values) {
      if (
        values.decline !== true ||
        "workspace" in values ||
        "runChoice" in values ||
        "arcChoice" in values
      ) {
        return {
          status: "invalid",
          reason:
            "Decline must be true and cannot include handshake answer fields.",
        };
      }
      return this.#declineHandshake(handshake, operation);
    }

    const requirement = handshake.requirements[0];
    if (!requirement) {
      return { status: "invalid", reason: "Handshake has no requirements." };
    }

    if (
      requirement.kind === "workspace" ||
      (requirement.kind === "run-choice" &&
        values.runChoice?.action === "fresh" &&
        (handshake.freshAvailable ?? requirement.freshAvailable)) ||
      (requirement.kind === "arc-choice" &&
        !handshake.reentrySelections?.length)
    ) {
      this.#assertFreshAvailable(handshake.triggerSelection);
    }

    if (requirement.kind === "arc-choice") {
      const choice = values.arcChoice;
      if (!choice) {
        return {
          status: "invalid",
          reason: "This handshake requires arcChoice: { activate }.",
        };
      }
      if (!choice.activate) {
        return this.#declineHandshake(handshake, operation);
      }
      if (!this.#consumeHandshake(handshake, { kind: "proceed" }, operation))
        return { status: "missing" };
      // Activating: the arc may still need run-choice/workspace — stage that as
      // the next-round handshake — otherwise activate now.
      const request: ActivationRequest = {
        clientId: handshake.clientId === "" ? undefined : handshake.clientId,
        principal: handshake.principal,
        activationPolicy: "all",
      };
      if ((handshake.reentrySelections?.length ?? 0) > 0) {
        const reentryCandidates = await this.#runChoiceViews(
          handshake.reentrySelections ?? [],
        );
        const activeCandidates = handshake.freshAvailable
          ? await this.#findRunChoiceCandidates(
              handshake.principal,
              handshake.arcRef,
            )
          : [];
        const candidates = [
          ...new Map(
            [...activeCandidates, ...reentryCandidates].map((candidate) => [
              candidate.arcRunId,
              candidate,
            ]),
          ).values(),
        ].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
        if (candidates.length > 0) {
          const next = this.#stageRunChoiceHandshake(
            handshake.arcRef,
            candidates,
            request,
            handshake.triggerSelection,
            {
              reentrySelections: handshake.reentrySelections,
              freshAvailable:
                (handshake.freshAvailable ?? false) &&
                (this.#freshRegistrations.get(handshake.triggerSelection)
                  ?.availability.available ??
                  false),
            },
          );
          return { status: "ok", step: this.#handshakeStep(next) };
        }
        if (!handshake.freshAvailable) {
          return {
            status: "ok",
            step: {
              kind: "rejected",
              arcRef: handshake.arcRef,
              reason:
                "Matching existing runs changed before activation was selected.",
            },
          };
        }
      }
      const next = await this.#stageHandshakeForTriggerSelection(
        handshake.triggerSelection,
        handshake.principal,
        request,
      );
      if (next) return { status: "ok", step: this.#handshakeStep(next) };
      return this.#activateFreshFromHandshake(handshake, undefined);
    }

    if (requirement.kind === "run-choice") {
      const choice = values.runChoice;
      if (!choice) {
        return {
          status: "invalid",
          reason:
            "This handshake requires runChoice: { action: 'join', arcRunId } or { action: 'fresh' }.",
        };
      }
      if (choice.action === "join") {
        const candidate = requirement.candidates.find(
          (item) => item.arcRunId === choice.arcRunId,
        );
        if (!candidate) {
          this.#logger.info("arc_host.resolve.run_choice_mismatch", {
            handshakeId: id,
            receivedArcRunId: choice.arcRunId,
            candidateArcRunIds: requirement.candidates.map(
              (item) => item.arcRunId,
            ),
          });
          const candidateIds = requirement.candidates
            .map((item) => item.arcRunId)
            .join(", ");
          return {
            status: "invalid",
            reason: `Run ${JSON.stringify(choice.arcRunId)} is not a candidate for this handshake. Valid candidates: ${candidateIds || "(none)"}.`,
          };
        }
        const reentrySelection = handshake.reentrySelections?.find(
          (item) => item.arcRunId === choice.arcRunId,
        );
        if (reentrySelection) {
          return this.#runActionStep(
            choice.arcRunId,
            async () => {
              const state = await this.#store.getState(
                arcRunKey(choice.arcRunId),
              );
              if (
                !state ||
                state.frozen ||
                state.lifecycle !== "deflected" ||
                state.ownerPrincipal !== handshake.principal ||
                state.arcRef !== reentrySelection.arcRef ||
                state.snapshotId !== reentrySelection.snapshotId ||
                state.updatedAt !== reentrySelection.expectedUpdatedAt ||
                state.reactivationCount + 1 !==
                  reentrySelection.reactivationCount
              ) {
                return {
                  status: "invalid",
                  reason: `Run ${choice.arcRunId} changed after trigger planning.`,
                };
              }
              if (
                !this.#consumeHandshake(
                  handshake,
                  { kind: "reentry", arcRunId: choice.arcRunId },
                  operation,
                )
              )
                return { status: "missing" };
              this.#claimPending(handshake.triggerSelection.arcRunId);
              const step = await this.#activateDeflectedReentry(
                state,
                reentrySelection,
              );
              return {
                status: "ok",
                step,
              };
            },
            true,
          );
        }
        return this.#reentrySerializer.run(choice.arcRunId, async () => {
          const state = await this.#store.getState(arcRunKey(choice.arcRunId));
          if (
            !state ||
            !this.#isRunChoiceCandidateState(
              state,
              handshake.arcRef,
              handshake.principal,
            )
          ) {
            return {
              status: "invalid",
              reason: `Run ${choice.arcRunId} cannot be advanced.`,
            };
          }
          if (
            !this.#consumeHandshake(
              handshake,
              { kind: "join", arcRunId: choice.arcRunId },
              operation,
            )
          )
            return { status: "missing" };
          // Validated active run: worker hub publishes additive attachment without
          // scheduling or mutating the selected run.
          return {
            status: "joined",
            arcRunId: choice.arcRunId,
            reactivationCount: state.reactivationCount,
          };
        });
      }

      if (!(handshake.freshAvailable ?? requirement.freshAvailable)) {
        return {
          status: "invalid",
          reason: "This run-choice has no matching fresh activation.",
        };
      }

      const registration = this.#freshRegistrations.get(
        handshake.triggerSelection,
      )!;
      const { manifest } = await this.#sourceRecordForSnapshot(
        handshake.triggerSelection.snapshotId,
        handshake.arcRef,
      );
      this.#assertFreshAvailable(handshake.triggerSelection);
      let workspace: string | undefined;
      if (manifest.workspaceScope === "arc") {
        workspace = registration.workspacePath;
        if (workspace === undefined) {
          const resolvedWorkspace = this.#validatedWorkspace(values.workspace);
          if (resolvedWorkspace.status === "invalid") return resolvedWorkspace;
          workspace = resolvedWorkspace.value;
        }
      }
      if (!this.#consumeHandshake(handshake, { kind: "proceed" }, operation))
        return { status: "missing" };
      return this.#activateFreshFromHandshake(handshake, workspace);
    }

    const workspace = this.#validatedWorkspace(values.workspace);
    if (workspace.status === "invalid") {
      return workspace;
    }
    if (!this.#consumeHandshake(handshake, { kind: "proceed" }, operation))
      return { status: "missing" };
    return this.#activateFreshFromHandshake(handshake, workspace.value);
  }

  #declineHandshake(
    handshake: PendingHandshake,
    operation: PreparationOperation,
  ): ResolveHandshakeResult {
    if (!this.#consumeHandshake(handshake, { kind: "declined" }, operation))
      return { status: "missing" };
    return {
      status: "ok",
      step: {
        kind: "rejected",
        arcRef: handshake.arcRef,
        reason: "Arc activation declined by client.",
      },
    };
  }

  async #activateFreshFromHandshake(
    handshake: PendingHandshake,
    workspace: string | undefined,
  ): Promise<ResolveHandshakeResult> {
    const started = await this.#activateFromTriggerSelection(
      handshake.triggerSelection,
      {
        workspacePath: workspace,
        ownerPrincipal: handshake.principal,
      },
    );
    if (started.kind === "invalid") {
      if (started.unavailable)
        return this.#missingFreshHandshake(handshake.id, started.reason);
      return { status: "invalid", reason: started.reason };
    }
    this.#logger.info("arc_host.handshake.resolved", {
      handshakeId: handshake.id,
      arcRef: handshake.arcRef,
      arcRunId: started.arcRunId,
      workspacePath: workspace,
      continuedTriggerArcRunId: handshake.triggerSelection.arcRunId,
    });
    return {
      status: "ok",
      step: started,
    };
  }

  async #stageHandshakeForTriggerSelection(
    selection: PendingTriggerSelection,
    ownerPrincipal: string,
    request: ActivationRequest,
    opts: { excludeArcRunId?: ArcRunId } = {},
  ): Promise<PendingHandshake | undefined> {
    const registration = this.#freshRegistrations.get(selection);
    if (!registration?.availability.available) return undefined;
    const { manifest } = await this.#sourceRecordForSnapshot(
      selection.snapshotId,
      selection.arcRef,
    );
    const candidates = await this.#findRunChoiceCandidates(
      ownerPrincipal,
      selection.arcRef,
      opts,
    );
    if (!registration.availability.available) return undefined;
    if (candidates.length > 0) {
      return this.#stageRunChoiceHandshake(
        selection.arcRef,
        candidates,
        request,
        selection,
      );
    } else if (
      manifest.workspaceScope === "arc" &&
      registration.workspacePath === undefined
    ) {
      return this.#stageWorkspaceHandshake(
        selection.arcRef,
        request,
        selection,
      );
    }
  }

  async #startTriggeringFromReadyPlan(
    arcRunId: ArcRunId,
    planned: Extract<TriggerPlanResult, { status: "ready" }>,
    history: HistoryEntry[],
    snapshot: DialogSnapshot,
    opts: {
      request: ActivationRequest;
    },
    recorder: RecordingRuntime,
  ): Promise<Extract<ArcHostStep, { kind: "trigger" }>> {
    const key = arcRunKey(arcRunId);
    const workspacePath = defaultRunWorkspaceRoot(this.#artifactRoot, arcRunId);
    const session: TriggeringSession = {
      kind: "triggering",
      history,
      recorder,
      deps: planned.deps,
      snapshotId: planned.snapshotId,
      brief: planned.brief,
      workspacePath,
      request: opts.request,
    };
    this.#liveSessions.set(key, session);
    this.#logger.info("arc_host.run.begun", {
      arcRunId,
      phase: "triggering",
    });
    const frontier = await this.#frontierFromTriggerBrief(
      arcRunId,
      planned.deps,
      planned.snapshotId,
      planned.brief,
      snapshot,
    );
    session.frontier = frontier;
    return {
      kind: "trigger",
      arcRunId,
      frontier,
    };
  }

  async #activateFromTriggerSelection(
    selection: PendingTriggerSelection,
    opts: {
      workspacePath?: string;
      ownerPrincipal: string;
    },
  ): Promise<
    ActionStep | { kind: "invalid"; reason: string; unavailable?: boolean }
  > {
    const preparing = this.#prepare(
      selection.arcRunId,
      opts.ownerPrincipal,
      selection.arcRef,
    );
    try {
      this.#assertFreshAvailable(selection);
      const registration = this.#freshRegistrations.get(selection)!;
      const { manifest } = await this.#sourceRecordForSnapshot(
        selection.snapshotId,
        selection.arcRef,
      );
      this.#assertFreshAvailable(selection);
      const workspacePath =
        manifest.workspaceScope === "arc"
          ? (opts.workspacePath ?? registration.workspacePath)
          : defaultRunWorkspaceRoot(this.#artifactRoot, selection.arcRunId);
      if (workspacePath === undefined) {
        return {
          kind: "invalid",
          reason:
            "Starting a fresh run for this arc requires an absolute workspace path.",
        };
      }
      preparing.workspacePath = workspacePath;
      const existing = await this.#store.getState(
        arcRunKey(selection.arcRunId),
      );
      this.#claimPending(selection.arcRunId);
      return await this.#runActionStep(selection.arcRunId, () =>
        this.#activateMatchedRun(
          selection.arcRunId,
          {
            arcRef: selection.arcRef,
            deps: selection.deps,
            snapshotId: selection.snapshotId,
            traversals: selection.traversals,
            reactivationCount: 0,
            workspacePath,
            contextIsolation: manifest.contextIsolation,
            ownerPrincipal: opts.ownerPrincipal,
            artifactPaths: existing?.artifactPaths ?? [],
            hostModules: { calls: [] },
          },
          selection.triggerHistory,
          {
            route: "fresh",
            appendBegun: !existing,
            triggerSteps: selection.triggerSteps,
            assertAvailable: () => this.#assertFreshAvailable(selection),
          },
        ),
      );
    } catch (error) {
      if (!(error instanceof FreshActivationUnavailable)) throw error;
      return { kind: "invalid", reason: error.message, unavailable: true };
    } finally {
      this.#releasePreparation(selection.arcRunId, preparing);
    }
  }

  #triggerRootGroups(brief: BareTriggerBrief): (readonly ArcRef[])[] {
    const root = (item: { sourceRef: NodeRef }) => {
      const { source, path } = toNodeRefParts(item.sourceRef);
      return toArcRef(source, path[0] ?? "");
    };
    return [
      brief.matchableArcs,
      brief.judgments.map(root),
      brief.observations.map(root),
      brief.hostCalls.map(root),
    ];
  }

  async #activateMatchedRun(
    arcRunId: ArcRunId,
    activated: ArcRunRuntimeState,
    triggerHistory: readonly HistoryEntry[],
    opts: {
      route: "fresh" | "reentry";
      appendBegun?: boolean;
      triggerSteps?: readonly TriggerReplayStep[];
      assertAvailable?: () => void;
    },
  ): Promise<ActionStep> {
    const session = await this.#newActionSession(
      arcRunId,
      activated.reactivationCount,
    );
    session.mayCreateState = opts.route === "fresh";
    try {
      const frontier = await this.#mutateActionLocked(arcRunId, () =>
        this.#activateMatchedRunUnderMutation(
          arcRunId,
          activated,
          triggerHistory,
          opts,
        ),
      );
      return {
        kind: "action",
        arcRunId,
        frontier,
        reactivationCount: session.reactivationCount,
        signal: session.signal,
      };
    } catch (error) {
      await this.#retireAction(arcRunId, session);
      throw error;
    } finally {
      session.preparation = undefined;
    }
  }

  async #activateMatchedRunUnderMutation(
    arcRunId: ArcRunId,
    activated: ArcRunRuntimeState,
    triggerHistory: readonly HistoryEntry[],
    opts: {
      route: "fresh" | "reentry";
      appendBegun?: boolean;
      triggerSteps?: readonly TriggerReplayStep[];
      assertAvailable?: () => void;
    },
  ): Promise<RunFrontier> {
    const events: RunEventCollection = {
      staged: [],
      committed: [],
      onCommit: [],
    };
    try {
      const key = arcRunKey(arcRunId);
      const runtime = await this.#runtimeForSnapshot(activated.snapshotId);
      opts.assertAvailable?.();
      const recorder = this.#newRecorder(runtime, arcRunId, {
        reactivationCount: activated.reactivationCount,
      });
      recorder.setHostModuleState(activated.hostModules);
      const committed = await this.#refreshActionHistory(arcRunId);
      if (opts.triggerSteps)
        await recorder.flushTrigger(opts.triggerSteps, committed.length);
      const snapshot = bindDialogSnapshot([...committed, ...triggerHistory]);
      events.activation = {
        start: { kind: "run:started", arcRunId, route: opts.route },
        history: triggerHistory,
        assertAvailable: opts.assertAvailable,
      };
      opts.assertAvailable?.();
      const brief = await recorder.start(activated.traversals, snapshot);
      const settled = await this.#settle(
        runtime,
        recorder,
        arcRunId,
        activated,
        brief,
        snapshot,
        { deferStatePublish: true, events },
      );
      if (opts.appendBegun ?? true) {
        this.#logger.info("arc_host.run.begun", {
          arcRunId,
          arcRef: activated.arcRef,
          phase: "actioning",
        });
      }
      await this.#putState(arcRunId, settled.state, events, settled.frontier);
      this.#trackActioningSession(key, settled, recorder);
      return settled.frontier;
    } finally {
      this.#enqueueRunEvents(events);
    }
  }

  async #activateDeflectedReentry(
    existing: ArcRunState,
    selection: PendingReentrySelection,
  ): Promise<ActionStep> {
    await this.#replayStore?.truncateAfterReactivationCount(
      existing.arcRunId,
      existing.reactivationCount,
    );
    return this.#activateMatchedRun(
      existing.arcRunId,
      {
        arcRef: existing.arcRef,
        deps: selection.deps,
        snapshotId: selection.snapshotId,
        traversals: selection.traversals,
        reactivationCount: selection.reactivationCount,
        workspacePath: existing.workspacePath,
        contextIsolation: existing.contextIsolation,
        ownerPrincipal: existing.ownerPrincipal,
        artifactPaths: existing.artifactPaths,
        hostModules: structuredClone(existing.hostModules),
      },
      selection.triggerHistory,
      {
        route: "reentry",
        appendBegun: false,
        triggerSteps: selection.triggerSteps,
      },
    );
  }

  async #runChoiceViews(
    selections: readonly PendingReentrySelection[],
  ): Promise<RunChoiceCandidate[]> {
    const candidates: RunChoiceCandidate[] = [];
    for (const selection of selections) {
      const state = await this.#store.getState(arcRunKey(selection.arcRunId));
      if (!state || state.frozen || state.lifecycle !== "deflected") continue;
      candidates.push({
        arcRunId: state.arcRunId,
        arcRef: state.arcRef,
        lifecycle: "deflected",
        createdAt: state.createdAt,
        updatedAt: state.updatedAt,
        workspacePath: state.workspacePath,
      });
    }
    candidates.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return candidates;
  }

  async #advanceTriggering(
    arcRunId: ArcRunId,
    input: AdvanceTriggerInput,
  ): Promise<ArcHostStep[]> {
    const key = arcRunKey(arcRunId);
    const live = this.#liveSessions.get(key);
    if (live?.kind !== "triggering") {
      return [];
    }
    const owner = this.#pendingRuns.get(arcRunId);
    const operation = this.#admission.getStore();
    // A sibling can keep the batch alive after this probe has been released.
    const ownsProbe = () =>
      owner !== undefined &&
      !owner.released &&
      !operation?.cancelled &&
      (!live.batchId || this.#activationBatches.has(live.batchId)) &&
      !live.request?.signal?.aborted &&
      !this.#stopped;
    if (!ownsProbe()) return [];
    // No-op inputs have no effects, including projection.
    if (
      input.skip !== undefined &&
      this.#frontierId(live.brief) !== input.skip.frontierId
    )
      return [];
    let pendingCallId: BriefId | undefined;
    if ("hostCallId" in input) {
      assertModuleEffect(input);
      const record = live.recorder.hostModuleState.calls.find(
        (item) => item.call.hostCallId === input.hostCallId,
      );
      if (!record) throw new Error("Unknown host call occurrence.");
      pendingCallId = live.brief.hostCalls.find(
        (call) => call.id === record.runtimeCallId,
      )?.id;
      if (
        pendingCallId === undefined ||
        record.effects.some(
          (item) =>
            item.hostCallOutcome.kind === "resolution" ||
            item.hostCallOutcome.kind === "failure",
        )
      )
        return [{ kind: "trigger", arcRunId, frontier: live.frontier! }];
      if (input.hostCallOutcome.kind === "interruption")
        throw new TypeError("Interruption requires an action execution.");
    }
    const history = live.history.slice();
    const snapshot = bindDialogSnapshot(history);
    if (!ownsProbe()) return [];

    if (input.skip !== undefined) {
      const batch = live.batchId
        ? this.#activationBatches.get(live.batchId)
        : undefined;
      if (batch && live.origin) {
        const buffered = live.recorder.drainTriggerBuffer();
        for (const arcRef of live.brief.matchableArcs) {
          const selected = live.recorder.probeTrigger(
            live.brief,
            { preferredMatch: arcRef },
            snapshot,
          );
          if (selected.matched !== arcRef)
            throw new Error(
              "Skipping a trigger failed to preserve an established match.",
            );
          // Each selected match keeps its own truthful selection report in the buffered stream.
          const selectionSteps: TriggerReplayStep[] = [...buffered];
          const last = buffered.at(-1);
          if (last?.kind === "trigger-brief") {
            selectionSteps.push({
              kind: "trigger-report",
              position: last.position,
              historyRange: { start: 0, end: snapshot.historyLength },
              report: { preferredMatch: arcRef },
              origin: "host-preferred-match",
            });
            selectionSteps.push({
              kind: "trigger-brief",
              position: { ...last.position, index: last.position.index + 1 },
              brief: stripBrief(selected),
              hostModules: advanceHostModuleState(
                live.recorder.hostModuleState,
                selected,
              ).hostModules,
            });
          }
          this.#collectProbeMatches(
            batch,
            live.origin,
            {
              status: "matched",
              snapshotId: live.snapshotId,
              matches: [
                {
                  arcRef,
                  deps: [...selected.deps],
                  traversals: structuredClone(selected.traversals),
                },
              ],
            },
            live.recorder,
            history,
            selectionSteps,
          );
        }
      }
      await this.#retireExecution(arcRunId);
      if (!ownsProbe()) return [];
      batch?.pendingProbes.delete(arcRunId);
      return batch && batch.pendingProbes.size === 0
        ? this.#finalizeActivationBatch(batch)
        : [];
    }

    let effect: HostModuleEffect | undefined;
    let report: TriggerReport | undefined;
    if ("hostCallId" in input) {
      effect = {
        hostCallId: input.hostCallId,
        hostCallOutcome: input.hostCallOutcome,
      };
      if (input.hostCallOutcome.kind === "resolution")
        report = {
          hostCalls: {
            [pendingCallId!]: {
              status: "resolved",
              value: input.hostCallOutcome.value,
            },
          },
        };
    } else {
      report = buildTriggerReport(input.reports);
    }
    if (
      hasFailedTriggerFeedback(input) ||
      effect?.hostCallOutcome.kind === "failure"
    ) {
      await this.#retireExecution(arcRunId);
      if (!ownsProbe()) return [];
      const batch = live.batchId
        ? this.#activationBatches.get(live.batchId)
        : undefined;
      batch?.pendingProbes.delete(arcRunId);
      this.#logger.info("arc_host.run.committed", {
        arcRunId,
        phase: "triggering",
        outcome: "failed-feedback",
      });
      if (batch && batch.pendingProbes.size === 0) {
        return this.#finalizeActivationBatch(batch);
      }
      return [];
    }

    const next = await live.recorder.progressTrigger(
      live.brief,
      report!,
      snapshot,
      effect ? "host-module" : "worker",
      effect,
    );
    if (!ownsProbe()) {
      await this.#retireExecution(arcRunId);
      return [];
    }
    const planned = await this.#planTriggerFromBrief(
      arcRunId,
      live.recorder,
      next,
      snapshot,
      {
        snapshotId:
          live.origin?.kind === "deflected"
            ? live.origin.state.snapshotId
            : undefined,
        recordIds:
          live.origin?.kind === "fresh" ? live.origin.recordIds : undefined,
        root:
          live.origin?.kind === "deflected"
            ? live.origin.state.arcRef
            : undefined,
      },
    );
    if (!ownsProbe()) {
      await this.#retireExecution(arcRunId);
      return [];
    }
    if (planned.status === "ready") {
      const session: TriggeringSession = {
        kind: "triggering",
        history: live.history,
        recorder: live.recorder,
        deps: planned.deps,
        snapshotId: planned.snapshotId,
        brief: planned.brief,
        workspacePath: live.workspacePath,
        request: live.request,
        batchId: live.batchId,
        origin: live.origin,
      };
      this.#liveSessions.set(key, session);
      const frontier = await this.#frontierFromTriggerBrief(
        arcRunId,
        planned.deps,
        planned.snapshotId,
        planned.brief,
        snapshot,
      );
      session.frontier = frontier;
      if (!ownsProbe()) {
        await this.#retireExecution(arcRunId);
        return [];
      }
      this.#logger.info("arc_host.run.committed", {
        arcRunId,
        phase: "triggering",
        outcome: "ready",
      });
      return [
        {
          kind: "trigger",
          arcRunId,
          frontier,
        },
      ];
    }

    await this.#retireExecution(arcRunId);
    if (!ownsProbe()) return [];
    const batch = live.batchId
      ? this.#activationBatches.get(live.batchId)
      : undefined;
    if (batch) {
      batch.pendingProbes.delete(arcRunId);
      if (planned.status === "matched") {
        if (!live.origin) {
          throw new Error(`Activation probe ${arcRunId} has no origin.`);
        }
        this.#collectProbeMatches(
          batch,
          live.origin,
          planned,
          live.recorder,
          live.history,
        );
      }
      this.#logger.info("arc_host.run.committed", {
        arcRunId,
        phase: "triggering",
        outcome: planned.status,
      });
      if (batch.pendingProbes.size > 0) return [];
      return this.#finalizeActivationBatch(batch);
    }
    return [];
  }

  async #advanceActioning(
    arcRunId: ArcRunId,
    input: AdvanceActionInput,
  ): Promise<RunFrontier> {
    const execution = this.#actionSession(arcRunId)!;
    const live = this.#liveAction(arcRunId);
    if (!live) return execution.frontier!;
    const { state, brief, recorder } = live;
    let report: ActionReport;
    let effect: HostModuleEffect | undefined;
    if ("hostCallId" in input) {
      assertModuleEffect(input);
      const record = state.hostModules.calls.find(
        (item) => item.call.hostCallId === input.hostCallId,
      );
      if (!record) throw new Error("Unknown host call occurrence.");
      const outcome = input.hostCallOutcome;
      const pending = brief.hostCalls.find(
        (call) => call.id === record.runtimeCallId,
      );
      if (!(await this.#canAdvance(arcRunId))) return execution.frontier!;
      if (outcome.kind === "interruption") {
        if (
          !brief.allowedMoves.includes("interrupt") ||
          record.effects.some(
            (item) =>
              item.hostCallOutcome.kind === "interruption" &&
              structurallyEqual(item.hostCallOutcome, outcome),
          )
        )
          return execution.frontier!;
        report = { move: "interrupt", interruption: outcome.interruption };
      } else if (outcome.kind === "failure") {
        if (
          !brief.allowedMoves.includes("poison") ||
          record.effects.some(
            (item) => item.hostCallOutcome.kind === "failure",
          ) ||
          (!pending &&
            !record.effects.some(
              (item) => item.hostCallOutcome.kind === "resolution",
            ))
        )
          return execution.frontier!;
        report = {
          move: "poison",
          poisonReason: {
            reasonCode: "host-call-failed",
            reason: `Host call ${[record.call.module, ...record.call.target, record.call.operation].join(".")} failed: ${outcome.reason}`,
          },
        };
      } else {
        if (
          !pending ||
          record.effects.some(
            (item) =>
              item.hostCallOutcome.kind === "resolution" ||
              item.hostCallOutcome.kind === "failure",
          )
        )
          return execution.frontier!;
        report = {
          move: "proceed",
          hostCalls: {
            [pending.id]: { status: "resolved", value: outcome.value },
          },
        };
      }
      effect = { hostCallId: input.hostCallId, hostCallOutcome: outcome };
    } else {
      const built = this.#buildReport(
        brief,
        input.reports,
        input.instructionCoverage,
      );
      report = built.report;
      const { briefIds, failures } = built.unacknowledged;
      if (briefIds.length > 0 || failures.length > 0)
        this.#logger.info("arc_host.feedback.unacknowledged", {
          arcRunId,
          move: report.move,
          briefIds,
          failures,
        });
    }
    const runtime = await this.#runtimeForSnapshot(state.snapshotId);
    const history = await this.#refreshActionHistory(arcRunId);
    const snapshot = bindDialogSnapshot(history);
    if (effect && !(await this.#canAdvance(arcRunId)))
      return execution.frontier!;
    recorder.setHostModuleState(state.hostModules);
    return this.#settleActioningAdvance(
      runtime,
      arcRunKey(arcRunId),
      recorder,
      arcRunId,
      state,
      brief,
      snapshot,
      report,
      effect,
    );
  }

  async #settleActioningAdvance(
    runtime: Runtime,
    key: string,
    recorder: RecordingRuntime,
    arcRunId: ArcRunId,
    state: ArcRunRuntimeState,
    initial: ActionBrief | TerminalBrief,
    snapshot: DialogSnapshot,
    report?: ActionReport,
    effect?: HostModuleEffect,
  ): Promise<RunFrontier> {
    const events: RunEventCollection = {
      staged: [],
      committed: [],
      onCommit: [],
    };
    try {
      if (report && initial.canProgress)
        initial = await this.#progressAction(
          recorder,
          arcRunId,
          state,
          events,
          initial,
          report,
          snapshot,
          effect ? "host-module" : "worker",
          effect,
        );
      const settled = await this.#settle(
        runtime,
        recorder,
        arcRunId,
        state,
        initial,
        snapshot,
        { events },
      );
      this.#trackActioningSession(key, settled, recorder);
      this.#logger.info("arc_host.run.committed", {
        arcRunId,
        arcRef: state.arcRef,
        phase: "actioning",
        arcStatus: settled.frontier.status,
        work: workSummary(settled.frontier),
      });
      return settled.frontier;
    } finally {
      this.#enqueueRunEvents(events);
    }
  }

  async #stateFor(arcRunId: ArcRunId): Promise<ArcRunRuntimeState | undefined> {
    const existing = await this.#store.getState(arcRunKey(arcRunId));
    if (!existing || existing.frozen) return undefined;
    assertHostModuleState(existing.hostModules);
    return {
      arcRef: existing.arcRef,
      deps: existing.deps,
      snapshotId: existing.snapshotId,
      traversals: existing.traversals,
      reactivationCount: existing.reactivationCount,
      workspacePath: existing.workspacePath,
      contextIsolation: existing.contextIsolation,
      ownerPrincipal: existing.ownerPrincipal,
      artifactPaths: existing.artifactPaths,
      hostModules: structuredClone(existing.hostModules),
    };
  }

  async #planTrigger(
    arcRunId: ArcRunId,
    snapshot: DialogSnapshot,
    recorder: RecordingRuntime,
    opts: {
      traversals?: ArcTraversalSet;
      arcRefs?: readonly ArcRef[];
      snapshotId?: ArcDocumentSnapshotId;
      recordIds?: ReadonlyMap<string, string>;
      root?: ArcRef;
    } = {},
  ): Promise<TriggerPlanResult> {
    return this.#planTriggerFromBrief(
      arcRunId,
      recorder,
      await recorder.startTrigger(opts.traversals ?? [], snapshot, {
        arcRefs: opts.arcRefs,
      }),
      snapshot,
      {
        snapshotId: opts.snapshotId,
        recordIds: opts.recordIds,
        root: opts.root,
      },
    );
  }

  async #triggerWorkspaceContext(
    brief: BareTriggerBrief,
    opts: {
      snapshotId?: ArcDocumentSnapshotId;
      recordIds?: ReadonlyMap<string, string>;
      root?: ArcRef;
    },
  ): Promise<RoutineContext> {
    const roots = opts.root
      ? [opts.root]
      : [...new Set(this.#triggerRootGroups(brief).flat())];
    let bundle: Readonly<Record<string, string>> = {};
    if (roots.length === 1) {
      const root = roots[0]!;
      if (opts.snapshotId)
        bundle = (await this.#sourceRecordForSnapshot(opts.snapshotId, root))
          .manifest.bundle;
      else {
        const recordId = opts.recordIds?.get(toArcRefParts(root).source);
        const record = recordId
          ? await this.#loadDocumentRecord(recordId)
          : undefined;
        if (!record) throw new Error("Trigger source record is unavailable.");
        bundle = record.manifest.bundle;
      }
    }
    return {
      workspacePath: process.cwd(),
      workspaceBundle: { ...bundle },
    };
  }

  #triggerContextKey(
    arcRunId: ArcRunId,
    role: string,
    batchId: string,
  ): string {
    return workerContextKeyForOwner(arcRunId, 0, {
      kind: "trigger",
      role,
      batchId,
    });
  }

  #triggerSemanticBatches(arcRunId: ArcRunId, brief: TriggerBrief) {
    const byRole = new Map<string, SemanticRequest[]>();
    for (const request of semanticRequestsFromBrief(brief)) {
      const requests = byRole.get(request.role) ?? [];
      requests.push(request);
      byRole.set(request.role, requests);
    }
    return [...byRole].map(([role, requests]) => {
      const batchId = semanticBatchId(
        arcRunId,
        "trigger",
        role,
        requests.map((request) => request.briefId),
      );
      return {
        role,
        requests,
        batchId,
        contextKey: this.#triggerContextKey(arcRunId, role, batchId),
      };
    });
  }

  async #prepareTriggerModuleWork(
    arcRunId: ArcRunId,
    execution: ModuleExecution,
    brief: TriggerBrief,
    opts: {
      snapshotId?: ArcDocumentSnapshotId;
      recordIds?: ReadonlyMap<string, string>;
      root?: ArcRef;
    },
  ): Promise<(call: HostCall) => Promise<ModuleWorkContext>> {
    const environment = await this.#triggerWorkspaceContext(brief, opts);
    this.#assertModuleExecution(arcRunId, execution);
    const batches = this.#triggerSemanticBatches(arcRunId, brief);
    const frontierId = this.#frontierId(brief);
    return async (call) => {
      const role = roleFromHostParams(call.hostParams);
      const contextKey =
        batches.find((batch) => batch.role === role)?.contextKey ??
        this.#triggerContextKey(
          arcRunId,
          role,
          moduleBatchId(frontierId, role),
        );
      return {
        ...environment,
        role,
        contextKey,
      };
    };
  }

  async #planTriggerFromBrief(
    arcRunId: ArcRunId,
    recorder: RecordingRuntime,
    initial: TriggerBrief,
    snapshot: DialogSnapshot,
    opts: {
      snapshotId?: ArcDocumentSnapshotId;
      recordIds?: ReadonlyMap<string, string>;
      root?: ArcRef;
    } = {},
  ): Promise<TriggerPlanResult> {
    let brief: TriggerBrief = initial;
    for (let step = 0; step <= MAX_TRIGGER_STEPS; step += 1) {
      if (brief.hostCalls.length > 0) {
        const execution = this.#moduleExecutions.get(arcRunId)!;
        const prepareWork = await this.#prepareTriggerModuleWork(
          arcRunId,
          execution,
          brief,
          opts,
        );
        const failure = await execution.submit(
          recorder.hostModuleState,
          brief.hostCalls,
          {},
          brief.traversals,
          () => recorder.captureHostModuleState(brief),
          prepareWork,
        );
        if (failure) {
          this.#logger.info("arc_host.host_module.submission_failed", {
            arcRunId,
            ...failure,
          });
          return { status: "idle" };
        }
        return {
          status: "ready",
          deps: [...brief.deps],
          snapshotId:
            opts.snapshotId ??
            (await this.#pinSnapshot(brief.deps, opts.recordIds)),
          brief,
        };
      }

      if (brief.matched) {
        const snapshotId =
          opts.snapshotId ??
          (await this.#pinSnapshot(brief.deps, opts.recordIds));
        return {
          status: "matched",
          matches: [
            {
              arcRef: brief.matched,
              deps: [...brief.deps],
              traversals: structuredClone(brief.traversals),
            },
          ],
          snapshotId,
        };
      }

      if (hasTriggerFrontierWork(brief)) {
        const snapshotId =
          opts.snapshotId ??
          (await this.#pinSnapshot(brief.deps, opts.recordIds));
        return {
          status: "ready",
          deps: [...brief.deps],
          snapshotId,
          brief,
        };
      }

      if (brief.matchableArcs.length > 1) {
        // Every matchable arc activates. Seed each by replaying the settled brief
        // with its own preferred match; the probes are not recorded (the captured
        // trigger stream is replicated into each run at activation), and each
        // probe yields an independent traversal set for its arc.
        const matches: TriggerMatch[] = [];
        const depUnion = new Set<ArcRef>();
        for (const arcRef of brief.matchableArcs) {
          const probe = recorder.probeTrigger(
            brief,
            { preferredMatch: arcRef },
            snapshot,
          );
          const deps = [...probe.deps];
          for (const dep of deps) depUnion.add(dep);
          matches.push({
            arcRef,
            deps,
            traversals: structuredClone(probe.traversals),
          });
        }
        return {
          status: "matched",
          matches,
          snapshotId:
            opts.snapshotId ??
            (await this.#pinSnapshot([...depUnion], opts.recordIds)),
        };
      }

      return { status: "idle" };
    }

    return { status: "idle" };
  }

  /** Recover untargeted participants in the order observable in the recorded trigger episode. */
  #recordedTriggerRoots(prefix: RegeneratedReplay): ArcRef[] | undefined {
    if (
      prefix.triggerSteps[0]?.kind === "trigger-start" &&
      prefix.triggerSteps[0].arcRefs !== undefined
    )
      return undefined;
    const predecessors = new Map<ArcRef, Set<ArcRef>>();
    const remember = (ref: ArcRef) => {
      if (!predecessors.has(ref)) predecessors.set(ref, new Set());
    };
    for (const step of prefix.triggerSteps) {
      if (step.position.reactivationCount !== 0) break;
      if (step.kind !== "trigger-brief") continue;
      if (step.brief.matched) remember(step.brief.matched);
      // Each kind of work preserves evaluation order within its own array.
      // Later briefs can establish the order between roots that initially
      // asked for different kinds of work.
      for (const group of this.#triggerRootGroups(step.brief)) {
        let previous: ArcRef | undefined;
        for (const ref of group) {
          remember(ref);
          if (previous !== undefined && previous !== ref)
            predecessors.get(ref)!.add(previous);
          previous = ref;
        }
      }
    }
    for (const traversal of prefix.checkpoints[0]!.traversals)
      remember(traversal.ref);

    // Start in registry order where the recording leaves roots unordered.
    // Emit recorded predecessors before their successor, including renamed
    // roots that are no longer registered under their original ref.
    const roots: ArcRef[] = [];
    const pending: ArcRef[] = [];
    for (const root of new Set([
      ...this.#arcs.keys(),
      ...predecessors.keys(),
    ])) {
      if (!predecessors.has(root)) continue;
      pending.push(root);
      while (pending.length) {
        const ref = pending.at(-1)!;
        const before = predecessors.get(ref);
        const earlier = before?.values().next().value;
        if (before && earlier !== undefined) {
          before.delete(earlier);
          pending.push(earlier);
        } else {
          pending.pop();
          if (predecessors.delete(ref)) roots.push(ref);
        }
      }
    }
    return roots;
  }

  async #pinSnapshot(
    deps: readonly ArcRef[],
    recordIds: ReadonlyMap<string, string> = this.#latestDocumentRecordIds,
    capturedModules?: ReadonlyMap<string, HostModuleSpec>,
  ): Promise<ArcDocumentSnapshotId> {
    const sources = new Set<string>();
    for (const dep of deps) sources.add(toArcRefParts(dep).source);
    const documents: string[] = [];
    const capturedDocuments: Document[] = [];
    for (const source of sources) {
      const recordId = recordIds.get(source);
      if (!recordId) {
        throw new Error(
          `No document record registered for Arc source "${source}".`,
        );
      }
      documents.push(recordId);
      const record = await this.#loadDocumentRecord(recordId);
      if (!record) {
        throw new Error(`Arc document record not found: ${recordId}`);
      }
      capturedDocuments.push(record.document);
    }
    const hostModuleSpecs = this.#captureHostModuleSpecs(
      capturedDocuments,
      capturedModules,
    );
    const snapshotId = `arc-snapshot:${randomUUID()}`;
    await this.#store.putArcDocumentSnapshot({
      id: snapshotId,
      documents,
      hostModuleSpecs,
      createdAt: new Date().toISOString(),
    });
    return snapshotId;
  }

  #captureHostModuleSpecs(
    documents: readonly Document[],
    declarations = this.#hostModuleSpecs(),
  ): Readonly<Record<string, HostModuleSpec>> {
    const modules = new Set<string>();
    for (const document of documents) {
      for (const binding of document.hostModules) modules.add(binding.module);
    }
    return Object.fromEntries(
      [...modules].sort().map((module) => {
        const declaration = declarations.get(module);
        if (!declaration) {
          throw new Error(
            `Cannot snapshot unregistered host module ${JSON.stringify(module)}.`,
          );
        }
        return [module, structuredClone(declaration)];
      }),
    );
  }

  async #sourceRecordForSnapshot(
    snapshotId: ArcDocumentSnapshotId,
    arcRef: ArcRef,
  ): Promise<ArcDocumentRecord> {
    const data = await this.#dataForSnapshot(snapshotId);
    const source = toArcRefParts(arcRef).source;
    const record = data.recordsBySource.get(source);
    if (record) return record;
    throw new Error(
      `Arc snapshot ${snapshotId} has no document for source ${source}.`,
    );
  }

  #touchSnapshotData(
    snapshotId: ArcDocumentSnapshotId,
  ): SnapshotData | undefined {
    const data = this.#snapshotData.get(snapshotId);
    if (data) {
      this.#snapshotData.delete(snapshotId);
      this.#snapshotData.set(snapshotId, data);
    }
    return data;
  }

  async #dataForSnapshot(
    snapshotId: ArcDocumentSnapshotId,
  ): Promise<SnapshotData> {
    const cached = this.#touchSnapshotData(snapshotId);
    if (cached) return cached;
    const pending = this.#snapshotLoads.get(snapshotId);
    if (pending) return pending;

    const loading = this.#loadSnapshotData(snapshotId);
    this.#snapshotLoads.set(snapshotId, loading);
    try {
      const data = await loading;
      if (this.#snapshotRuntimeCacheSize > 0) {
        this.#snapshotData.set(snapshotId, data);
        while (this.#snapshotData.size > this.#snapshotRuntimeCacheSize) {
          const oldest = this.#snapshotData.keys().next().value;
          if (oldest === undefined) break;
          this.#snapshotData.delete(oldest);
        }
      }
      return data;
    } finally {
      if (this.#snapshotLoads.get(snapshotId) === loading)
        this.#snapshotLoads.delete(snapshotId);
    }
  }

  async #loadDocumentRecord(
    id: ArcDocumentRecordId,
  ): Promise<ArcDocumentRecord | undefined> {
    const cached = this.#documentRecords.get(id);
    if (cached) {
      this.#documentRecords.delete(id);
      this.#documentRecords.set(id, cached);
      return cached;
    }
    const pending = this.#documentLoads.get(id);
    if (pending) return pending;

    const loading = this.#readDocumentRecord(id);
    this.#documentLoads.set(id, loading);
    try {
      const record = await loading;
      if (record && !this.#stopped && this.#documentRecordCacheSize > 0) {
        this.#documentRecords.set(id, record);
        while (this.#documentRecords.size > this.#documentRecordCacheSize) {
          const oldest = this.#documentRecords.keys().next().value;
          if (oldest === undefined) break;
          this.#documentRecords.delete(oldest);
        }
      }
      return record;
    } finally {
      if (this.#documentLoads.get(id) === loading)
        this.#documentLoads.delete(id);
    }
  }

  async #readDocumentRecord(
    id: ArcDocumentRecordId,
  ): Promise<ArcDocumentRecord | undefined> {
    const stored = await this.#store.getArcDocumentRecord(id);
    if (stored === undefined) return undefined;
    try {
      const { document, ...metadata } = stored;
      return {
        ...structuredClone(metadata),
        manifest: parseArcManifest(stored.manifest),
        document: migrateDocument(document),
      };
    } catch (cause) {
      throw new Error(
        `Cannot load Arc document record ${id} for source ${JSON.stringify(stored.source)}: ${cause instanceof Error ? cause.message : String(cause)}`,
        { cause },
      );
    }
  }

  async #loadSnapshotData(
    snapshotId: ArcDocumentSnapshotId,
  ): Promise<SnapshotData> {
    const stored = await this.#store.getArcDocumentSnapshot(snapshotId);
    if (!stored)
      throw new Error(`Arc document snapshot not found: ${snapshotId}`);
    const snapshot = structuredClone(stored);
    const recordsBySource = new Map<string, ArcDocumentRecord>();
    for (const id of snapshot.documents) {
      const record = await this.#loadDocumentRecord(id);
      if (!record) throw new Error(`Arc document record not found: ${id}`);
      recordsBySource.set(record.source, record);
    }
    return { snapshot, recordsBySource };
  }

  async #runtimeForSnapshot(
    snapshotId: ArcDocumentSnapshotId,
  ): Promise<Runtime> {
    const cached = this.#snapshotRuntimes.get(snapshotId);
    if (cached) {
      this.#snapshotRuntimes.delete(snapshotId);
      this.#snapshotRuntimes.set(snapshotId, cached);
      this.#touchSnapshotData(snapshotId);
      return cached;
    }
    const { snapshot, recordsBySource } =
      await this.#dataForSnapshot(snapshotId);
    const completed = this.#snapshotRuntimes.get(snapshotId);
    if (completed) {
      this.#snapshotRuntimes.delete(snapshotId);
      this.#snapshotRuntimes.set(snapshotId, completed);
      this.#touchSnapshotData(snapshotId);
      return completed;
    }
    const documents = new Map(
      [...recordsBySource].map(([source, record]) => [source, record.document]),
    );
    const hostModules = this.#hostModulesForSnapshot(snapshot, documents);
    const runtime = this.#buildRuntime(documents, hostModules);
    this.#cacheSnapshotRuntime(snapshotId, runtime);
    return runtime;
  }

  #hostModulesForSnapshot(
    snapshot: ArcDocumentSnapshot,
    documents: ReadonlyMap<string, Document>,
  ): ReadonlyMap<string, HostModuleSpec> {
    const stored = snapshot.hostModuleSpecs;
    if (
      stored === null ||
      typeof stored !== "object" ||
      Array.isArray(stored)
    ) {
      throw new Error(
        `Arc document snapshot ${snapshot.id} has invalid host-module declarations.`,
      );
    }

    const required = new Set<string>();
    for (const document of documents.values()) {
      for (const binding of document.hostModules) required.add(binding.module);
    }
    const storedModules = Object.keys(stored);
    if (
      storedModules.length !== required.size ||
      storedModules.some((module) => !required.has(module))
    ) {
      throw new Error(
        `Arc document snapshot ${snapshot.id} host-module declarations do not match its document imports.`,
      );
    }

    const current = new Map<string, HostModuleSpec>();
    for (const module of [...required].sort()) {
      const persisted = stored[module];
      const issue = validateHostModuleSpec(persisted)[0];
      if (issue) {
        throw new Error(
          `Arc document snapshot ${snapshot.id} has an invalid declaration for host module ${JSON.stringify(module)} at ${issue.path}: ${issue.detail}`,
        );
      }
      const registered = this.#hostModules.get(module)?.declaration;
      if (!registered) {
        throw new Error(
          `Arc document snapshot ${snapshot.id} requires host module ${JSON.stringify(module)}, which is not currently registered.`,
        );
      }
      if (!structurallyEqual(persisted, registered)) {
        throw new Error(
          `Arc document snapshot ${snapshot.id} host module ${JSON.stringify(module)} declaration does not match the current registration.`,
        );
      }
      current.set(module, registered);
    }
    return current;
  }

  #cacheSnapshotRuntime(
    snapshotId: ArcDocumentSnapshotId,
    runtime: Runtime,
  ): void {
    if (this.#snapshotRuntimeCacheSize === 0) return;
    this.#snapshotRuntimes.set(snapshotId, runtime);
    while (this.#snapshotRuntimes.size > this.#snapshotRuntimeCacheSize) {
      const oldest = this.#snapshotRuntimes.keys().next().value;
      if (oldest === undefined) return;
      this.#snapshotRuntimes.delete(oldest);
    }
  }

  #newRecorder(
    runtime: Runtime,
    arcRunId: ArcRunId,
    opts: { reactivationCount: number },
  ): RecordingRuntime {
    return new RecordingRuntime(runtime, this.#replayStore, arcRunId, opts);
  }

  /**
   * Replay an in-flight run against a candidate script and report how the
   * candidate behaves — a read-only probe that forks no run and leaves all
   * state intact. Pass `untilPosition` to stop at a given action position.
   */
  async verifyReplay(
    sourceArcRunId: ArcRunId,
    candidateArcRef: ArcRef,
    opts: { untilPosition?: ActionReplayPosition } = {},
  ): Promise<CompatibleReplay | FailedReplay> {
    return this.#verifyReplay(
      await this.#captureForkSource(sourceArcRunId),
      candidateArcRef,
      opts,
    );
  }

  /**
   * Move an in-flight run onto a candidate script by forking: verify the
   * candidate, then install a new run at the handoff point, ready to advance.
   * Forks only on a verified candidate, and the source run stays intact.
   */
  async jump(
    sourceArcRunId: ArcRunId,
    candidateArcRef: ArcRef,
    opts: { untilPosition?: ActionReplayPosition } = {},
  ): Promise<JumpedReplay | FailedReplay> {
    const source = await this.#captureForkSource(sourceArcRunId);
    const alignment = await this.#verifyReplay(source, candidateArcRef, opts);
    if (alignment.status === "incompatible") return alignment;
    const arcRunId = await this.#materializeFork(
      {
        arcRef: alignment.arcRef,
        deps: alignment.deps,
        snapshotId: alignment.snapshotId,
      },
      source.run,
      alignment.regenerated,
      "jump",
      source.history,
    );
    return { ...alignment, arcRunId };
  }

  /**
   * Rewind a run to an earlier recorded checkpoint, producing a new run
   * installed at that checkpoint under the same script, ready to advance. The
   * source run is left untouched. Returns the new run's id.
   */
  async rewind(
    sourceArcRunId: ArcRunId,
    atPosition: ActionReplayPosition,
  ): Promise<{ arcRunId: ArcRunId }> {
    const source = await this.#captureForkSource(sourceArcRunId, atPosition);
    const arcRunId = await this.#materializeFork(
      {
        arcRef: source.run.arcRef,
        deps: source.run.deps,
        snapshotId: source.run.snapshotId,
      },
      source.run,
      source.prefix,
      "rewind",
      source.history,
    );
    return { arcRunId };
  }

  /**
   * Drive verification purely on an in-memory runtime (no outbound, no host
   * work): align the recorded trigger stream to produce the activation target,
   * then align the recorded action stream from the activation seed, comparing
   * each regenerated brief and checkpoint modulo a typed-ref isomorphism.
   */
  async #verifyReplay(
    source: {
      run: ArcRunState;
      prefix: RegeneratedReplay;
      history: readonly HistoryEntry[];
    },
    candidateArcRef: ArcRef,
    opts: { untilPosition?: ActionReplayPosition },
  ): Promise<CompatibleReplay | FailedReplay> {
    const { run: sourceRun, prefix } = source;
    const steps = [...prefix.triggerSteps, ...prefix.actionSteps];
    const checkpoints = prefix.checkpoints;
    if (opts.untilPosition) requireReplayTarget(prefix, opts.untilPosition);
    const targetCount =
      opts.untilPosition?.reactivationCount ?? sourceRun.reactivationCount;
    const iso = createReplayIso();
    iso.arcs.set(sourceRun.arcRef, candidateArcRef);
    const recordIds = new Map(this.#latestDocumentRecordIds);
    const participatingRoots = this.#recordedTriggerRoots(prefix);
    let triggerRuntime = this.#latestRuntime;
    const declarations = this.#hostModuleSpecs();
    let snapshotId: ArcDocumentSnapshotId | undefined;
    let snapshotRuntime: Runtime | undefined;
    let binding: { arcRef: ArcRef; deps: readonly ArcRef[] } | undefined;
    let seedTraversals: ArcTraversalSet | undefined;
    let hostModules: HostModuleState = { calls: [] };
    let regenerated: RegeneratedReplay | undefined;
    let handoff: CompatibleReplay["handoff"] = "reproduced";
    for (
      let reactivationCount = 0;
      reactivationCount <= targetCount;
      reactivationCount++
    ) {
      const episode = stageReplayIso(iso);
      const trigger = alignTriggerReplay({
        history: source.history,
        triggerRuntime,
        participatingRoots:
          reactivationCount === 0 ? participatingRoots : undefined,
        steps,
        candidateArcRef,
        iso: episode.iso,
        reactivationCount,
        seedTraversals,
        hostModules,
      });
      if (trigger.status === "incompatible") {
        if (!regenerated) return trigger;
        handoff = "diverged";
        break;
      }
      if (!snapshotRuntime) {
        snapshotId = await this.#pinSnapshot(
          trigger.deps,
          recordIds,
          declarations,
        );
        snapshotRuntime = await this.#runtimeForSnapshot(snapshotId);
      }
      const action = alignActionReplay({
        history: source.history,
        snapshotRuntime,
        steps,
        checkpoints,
        seedTraversals: trigger.activationTraversals,
        hostModules: trigger.hostModules,
        iso: episode.iso,
        reactivationCount,
        untilPosition:
          reactivationCount === targetCount ? opts.untilPosition : undefined,
      });
      if (action.status === "incompatible") {
        if (!regenerated) return action;
        handoff = "diverged";
        break;
      }
      episode.commit();
      binding = { arcRef: trigger.arcRef, deps: trigger.deps };
      regenerated = {
        triggerSteps: [
          ...(regenerated?.triggerSteps ?? []),
          ...trigger.regenerated,
        ],
        actionSteps: [
          ...(regenerated?.actionSteps ?? []),
          ...action.regeneratedSteps,
        ],
        checkpoints: [
          ...(regenerated?.checkpoints ?? []),
          ...action.regeneratedCheckpoints,
        ],
      };
      handoff = action.handoff;
      if (handoff === "diverged") break;
      const continuation = handoffCheckpoint(regenerated);
      seedTraversals = continuation.traversals;
      hostModules = continuation.hostModules;
      triggerRuntime = snapshotRuntime;
    }
    if (!regenerated || !binding || !snapshotId)
      throw new Error("Replay produced no activation.");
    validateReplayPrefix(regenerated, source.history.length);
    return {
      status: "compatible",
      iso,
      ...binding,
      snapshotId,
      handoff,
      regenerated,
    };
  }

  /** Capture the source conversation and replay prefix together before alignment. */
  async #captureForkSource(
    arcRunId: ArcRunId,
    rewindTo?: ActionReplayPosition,
  ) {
    return this.#runActionStep(arcRunId, async () => {
      const history = await this.#historyStore.listEntries(arcRunId);
      const source = await this.#readReplaySource(
        arcRunId,
        history.length,
        rewindTo,
      );
      return { ...source, history };
    });
  }

  /** Read the replay prefix under the source run's step lock. */
  async #readReplaySource(
    arcRunId: ArcRunId,
    historyLength: number,
    rewindTo?: ActionReplayPosition,
  ): Promise<{ run: ArcRunState; prefix: RegeneratedReplay }> {
    const replayStore = this.#requireReplayStore();
    const run = await this.#requireRunState(arcRunId);
    const steps = await replayStore.listSteps(arcRunId);
    const checkpoints = await replayStore.listCheckpoints(arcRunId);
    const matched = matchingReplayCheckpoint(
      checkpoints,
      run.traversals,
      run.hostModules,
      run.reactivationCount,
    );
    if (!matched)
      throw new Error(
        `No replay checkpoint matches the authoritative state of run ${arcRunId}.`,
      );
    const continuation = {
      ...matched,
      hostModules: structuredClone(run.hostModules),
    };
    const prefix = replayPrefixAt(steps, checkpoints, continuation);
    validateReplayPrefix(prefix, historyLength);
    if (!rewindTo) return { run, prefix };
    const target = requireReplayTarget(prefix, rewindTo);
    return { run, prefix: replayPrefixAt(steps, checkpoints, target) };
  }

  /**
   * Install a new run materialized from a fork or rewind. Creates a fresh run
   * id, persists run state with the seed traversals, inherits the source run's
   * owner/workspace/artifacts, and writes the supplied replay prefix as the new
   * run's own replay data so it stays replayable from its origin. Does not call
   * `start`/`#settle`; the source run is left untouched.
   */
  async #materializeFork(
    binding: {
      arcRef: ArcRef;
      deps: readonly ArcRef[];
      snapshotId: ArcDocumentSnapshotId;
    },
    sourceRun: ArcRunState,
    replayPrefix: RegeneratedReplay,
    route: "jump" | "rewind",
    history: readonly HistoryEntry[],
  ): Promise<ArcRunId> {
    validateReplayPrefix(replayPrefix, history.length);
    const {
      traversals: seedTraversals,
      hostModules,
      position,
      historyLength,
    } = handoffCheckpoint(replayPrefix);
    const arcRunId: ArcRunId = `arc-run:${randomUUID()}`;
    const now = new Date().toISOString();
    const reactivationCount = position.reactivationCount;
    const replayStore = this.#replayStore;
    try {
      await this.#appendHistory(arcRunId, history.slice(0, historyLength));
      if (replayStore) {
        for (const step of replayPrefix.triggerSteps) {
          await replayStore.appendStep(arcRunId, step);
        }
        for (const step of replayPrefix.actionSteps) {
          await replayStore.appendStep(arcRunId, step);
        }
        for (const checkpoint of replayPrefix.checkpoints)
          await replayStore.putCheckpoint(arcRunId, checkpoint);
      }
      await this.#store.putState(arcRunKey(arcRunId), {
        arcRunId,
        ownerPrincipal: sourceRun.ownerPrincipal,
        arcRef: binding.arcRef,
        deps: [...binding.deps],
        snapshotId: binding.snapshotId,
        traversals: structuredClone(seedTraversals),
        reactivationCount,
        lifecycle: lifecycleFromTraversals(binding.arcRef, seedTraversals),
        createdAt: now,
        updatedAt: now,
        workspacePath: sourceRun.workspacePath,
        contextIsolation: sourceRun.contextIsolation,
        artifactPaths: [...sourceRun.artifactPaths],
        hostModules: structuredClone(hostModules),
      });
    } catch (error) {
      await Promise.allSettled([
        this.#historyStore.deleteRunData(arcRunId),
        replayStore?.deleteRunData(arcRunId),
        this.#store.deleteState(arcRunKey(arcRunId)),
      ]);
      throw error;
    }
    this.#workEvents.publish(() => ({ kind: "run:started", arcRunId, route }));
    const lifecycle = lifecycleFromTraversals(binding.arcRef, seedTraversals);
    if (lifecycle !== "active") {
      this.#workEvents.publish(() =>
        lifecycle === "poisoned"
          ? {
              kind: "run:poisoned",
              arcRunId,
              issues:
                replayPrefix.actionSteps
                  .filter(
                    (step) =>
                      step.kind === "terminal-brief" ||
                      step.kind === "action-brief",
                  )
                  .at(-1)?.brief.issues ?? [],
              instructionIssues: [],
            }
          : {
              kind:
                lifecycle === "completed" ? "run:completed" : "run:deflected",
              arcRunId,
            },
      );
    }
    return arcRunId;
  }

  #requireReplayStore(): ReplayStore {
    if (!this.#replayStore) {
      throw new Error("Replay operations require a configured replayStore.");
    }
    return this.#replayStore;
  }

  async #requireRunState(arcRunId: ArcRunId): Promise<ArcRunState> {
    const state = await this.#store.getState(arcRunKey(arcRunId));
    if (!state || state.frozen) throw new Error(`Unknown Arc run ${arcRunId}.`);
    assertHostModuleState(state.hostModules);
    return state;
  }

  async #progressAction(
    recorder: RecordingRuntime,
    arcRunId: ArcRunId,
    state: ArcRunRuntimeState,
    events: RunEventCollection,
    brief: ActionBrief,
    report: ActionReport,
    snapshot: DialogSnapshot,
    origin: Extract<ActionReplayStep, { kind: "action-report" }>["origin"],
    effect?: HostModuleEffect,
  ): Promise<ActionBrief | TerminalBrief> {
    const validation = validateActionReport(brief, report);
    if (!validation.rejected && validation.accepted.move === "interrupt") {
      this.#captureRunEvent(events.committed, () => ({
        kind: "run:interruption-occurred",
        arcRunId,
        origin: brief.active,
        interruption: {
          id: validation.accepted.interruption!.id,
          reason: validation.accepted.interruption!.reason ?? "",
        },
      }));
      this.#enqueueRunEvents(events);
    }
    return recorder.progress(brief, report, snapshot, origin, {
      moduleEffect: effect,
      beforeProgress: () => this.#moduleExecutions.get(arcRunId)?.assertOpen(),
      progressed: (_output, moduleEffectAdmitted) => {
        if (
          moduleEffectAdmitted &&
          effect &&
          this.#moduleExecutions
            .get(arcRunId)
            ?.hasPublishedCall(effect.hostCallId)
        ) {
          this.#captureRunEvent(events.staged, () => ({
            kind: "host-module:effect",
            arcRunId,
            hostCallId: effect.hostCallId,
            outcome: effect.hostCallOutcome.kind,
          }));
        }
        if (
          validation.rejected ||
          this.#committedControlBriefs.has(brief) ||
          validation.accepted.move !== "deflect"
        )
          return;
        this.#captureRunEvent(events.staged, () => ({
          kind: "run:deflection-occurred",
          arcRunId,
          reactivationCount: state.reactivationCount,
          origin: brief.deflection?.origin ?? brief.active,
        }));
        events.onCommit.push(() => {
          this.#committedControlBriefs.add(brief);
        });
      },
    });
  }

  async #settle(
    runtime: Runtime,
    recorder: RecordingRuntime,
    arcRunId: ArcRunId,
    initialState: ArcRunRuntimeState,
    initial: ActionBrief | TerminalBrief,
    snapshot: DialogSnapshot,
    opts: { deferStatePublish?: boolean; events: RunEventCollection },
  ): Promise<{
    frontier: RunFrontier;
    brief: ActionBrief | TerminalBrief;
    state: ArcRunRuntimeState;
  }> {
    // Host module submission and required deflection establish durable boundaries.
    const publishState = async (next: ArcRunRuntimeState): Promise<void> => {
      if (!brief.canProgress) {
        await recorder.captureHostModuleState(brief);
        if (
          brief.outcome === "interrupted" &&
          !this.#committedControlBriefs.has(brief)
        ) {
          const interrupted = brief;
          this.#captureRunEvent(opts.events.staged, () => ({
            kind: "run:interrupted",
            arcRunId,
          }));
          opts.events.onCommit.push(() => {
            this.#committedControlBriefs.add(interrupted);
          });
        }
      }
      if (opts.events.onCommit.length > 0) opts.deferStatePublish = false;
      if (!opts.deferStatePublish) {
        await this.#putState(arcRunId, next, opts.events, {
          issues: brief.issues,
          instructionIssues,
        });
        this.#trackActionState(arcRunId, next, brief, recorder);
        this.#enqueueRunEvents(opts.events);
      }
    };
    let brief = initial;
    const instructionIssues: InstructionIssue[] = [];
    let state = initialState;
    const execution = this.#actionSession(arcRunId);
    this.#trackActionState(arcRunId, state, brief, recorder, "ready");
    recorder.setHostModuleState(state.hostModules);
    // Acknowledgements and host-generated reports are separate runtime calls.
    // Until activation publishes, the inbound is still outside the store.
    const refresh = async (): Promise<DialogSnapshot> => {
      const entries = await this.#refreshActionHistory(arcRunId);
      const pending = opts.events.activation?.history;
      snapshot = bindDialogSnapshot(
        pending ? [...entries, ...pending] : entries,
      );
      return snapshot;
    };
    const transitions: RunTransition[] = [];
    let steps = 0;
    let transitionCount = 0;
    while (steps < MAX_SETTLE_STEPS) {
      state = {
        ...state,
        traversals: brief.traversals,
      };

      if (!brief.canProgress) {
        await publishState(state);
        return {
          frontier: this.#frontierFromHandback(
            arcRunId,
            state,
            brief,
            transitions,
          ),
          brief,
          state,
        };
      }
      state = {
        ...state,
        artifactPaths: unionArtifactPaths(state.artifactPaths, brief),
      };
      await publishState(state);

      if (!(await this.#canAdvance(arcRunId))) {
        if (execution?.phase.kind === "live")
          execution.phase.settlement = "pending";
        return {
          frontier: await this.#frontierFromBrief(
            arcRunId,
            state,
            brief,
            snapshot,
            transitions,
          ),
          brief,
          state,
        };
      }

      // Transition briefs are exclusive (runtime-asserted empty frontier), so
      // the acknowledgment is a bare proceed, and these iterations do not count
      // toward `MAX_SETTLE_STEPS`.
      if (brief.transition) {
        transitionCount += 1;
        if (transitionCount > MAX_SETTLE_TRANSITIONS) {
          brief = await recorder.progress(
            brief,
            {
              move: "poison",
              poisonReason: {
                reasonCode: "transition-limit-exceeded",
                reason: `Settle exceeded ${MAX_SETTLE_TRANSITIONS} transitions.`,
              },
            },
            await refresh(),
            "host-poison",
          );
          continue;
        }
        const role = roleFromHostParams(brief.transition.hostParams);
        const transition: RunTransition = {
          exited: [...brief.transition.exited],
          entered: [...brief.transition.entered],
          position: brief.transition.position,
          role,
        };
        brief = await recorder.progress(
          brief,
          { move: "proceed" },
          await refresh(),
          "host-transition",
        );
        transitions.push(transition);
        for (const [kind, refs] of [
          ["node:entered", transition.entered],
          ["node:exited", transition.exited],
        ] as const)
          for (const ref of refs)
            this.#captureRunEvent(opts.events.staged, () =>
              this.#nodeTransitionEvent(
                arcRunId,
                kind,
                ref,
                transition.role,
                runtime,
              ),
            );
        continue;
      }
      const moduleExecution = this.#moduleExecutions.get(arcRunId)!;
      const prepareWork = await this.#prepareActionModuleWork(
        arcRunId,
        moduleExecution,
        state,
      );
      const failure = await moduleExecution.submit(
        state.hostModules,
        brief.hostCalls,
        { arcRunId, arcRef: state.arcRef },
        brief.traversals,
        async (publications = []) => {
          opts.deferStatePublish = false;
          await recorder.captureHostModuleState(brief);
          for (const publication of publications) {
            this.#captureRunEvent(opts.events.staged, () => ({
              kind: "host-module:call",
              arcRunId,
              ...publication,
            }));
          }
          await publishState(state);
        },
        prepareWork,
        this.#moduleWaits.get(arcRunId),
      );

      if (failure) {
        brief = await recorder.progress(
          brief,
          { move: "poison", poisonReason: failure },
          await refresh(),
          "host-poison",
        );
        continue;
      }
      steps += 1;
      if (brief.deflection) {
        if (opts.deferStatePublish) {
          opts.deferStatePublish = false;
          await publishState(state);
        }
        brief = await this.#progressAction(
          recorder,
          arcRunId,
          state,
          opts.events,
          brief,
          { move: "deflect" },
          await refresh(),
          "host-deflection",
        );
        continue;
      }
      if (brief.hostCalls.length > 0) {
        return {
          frontier: await this.#frontierFromBrief(
            arcRunId,
            state,
            brief,
            snapshot,
            transitions,
          ),
          brief,
          state,
        };
      }

      if (!hasReturnableFrontier(brief)) {
        // A brief with nothing dispatchable and no legal proceed rests here;
        // auto-proceeding would be an illegal move and spin on re-briefs.
        if (!brief.allowedMoves.includes("proceed")) {
          return {
            frontier: await this.#frontierFromBrief(
              arcRunId,
              state,
              brief,
              snapshot,
              transitions,
            ),
            brief,
            state,
          };
        }
        brief = await recorder.progress(
          brief,
          { move: "proceed" },
          await refresh(),
          "host-proceed",
        );
        continue;
      }

      const frontier = await this.#frontierFromBrief(
        arcRunId,
        state,
        brief,
        snapshot,
        transitions,
      );
      if (
        frontier.instructionIssues.length === 0 ||
        !brief.allowedMoves.includes("poison")
      ) {
        return { frontier: frontier, brief, state };
      }
      instructionIssues.push(...frontier.instructionIssues);
      const issue = frontier.instructionIssues[0]!;
      brief = await recorder.progress(
        brief,
        {
          move: "poison",
          poisonReason: { reasonCode: issue.code, reason: issue.message },
        },
        await refresh(),
        "host-poison",
      );
      state = {
        ...state,
        traversals: brief.traversals,
      };
      if (brief.canProgress) {
        state = {
          ...state,
          artifactPaths: unionArtifactPaths(state.artifactPaths, brief),
        };
      }
      await publishState(state);
      return {
        frontier: {
          ...(await this.#frontierFromOutput(
            arcRunId,
            state,
            brief,
            snapshot,
            transitions,
          )),
          instructionIssues,
        },
        brief,
        state,
      };
    }
    state = { ...state, traversals: brief.traversals };
    await publishState(state);
    return {
      frontier: await this.#frontierFromOutput(
        arcRunId,
        state,
        brief,
        snapshot,
        transitions,
      ),
      brief,
      state,
    };
  }

  #trackActioningSession(
    key: string,
    settled: {
      frontier: RunFrontier;
      brief: ActionBrief | TerminalBrief;
      state: ArcRunRuntimeState;
    },
    recorder: RecordingRuntime,
  ): void {
    this.#trackActionState(
      decodeURIComponent(key),
      { ...settled.state, traversals: settled.frontier.traversals },
      settled.brief,
      recorder,
    );
  }

  #trackActionState(
    arcRunId: ArcRunId,
    state: ArcRunRuntimeState,
    brief: ActionBrief | TerminalBrief,
    recorder: RecordingRuntime,
    settlement?: "ready" | "pending",
  ): void {
    const execution = this.#actionSession(arcRunId);
    if (!execution) return;
    const previous = execution.phase;
    execution.phase = brief.canProgress
      ? {
          kind: "live",
          live: { state, brief, recorder },
          settlement:
            settlement ??
            (previous.kind === "live" ? previous.settlement : "ready"),
        }
      : { kind: "ended" };
  }

  async #frontierFromOutput(
    arcRunId: ArcRunId,
    state: ArcRunRuntimeState,
    brief: ActionBrief | TerminalBrief,
    snapshot: DialogSnapshot,
    transitions: readonly RunTransition[] = [],
  ): Promise<RunFrontier> {
    return brief.canProgress
      ? this.#frontierFromBrief(arcRunId, state, brief, snapshot, transitions)
      : this.#frontierFromHandback(arcRunId, state, brief, transitions);
  }

  #frontierFromHandback(
    arcRunId: ArcRunId,
    state: ArcRunRuntimeState,
    brief: TerminalBrief,
    transitions: readonly RunTransition[] = [],
  ): RunFrontier {
    const interruption =
      brief.outcome === "interrupted" ? rootInterruption(brief) : undefined;
    return {
      status:
        brief.outcome === "covered"
          ? "completed"
          : brief.outcome === "poisoned"
            ? "poisoned"
            : "idle",
      frontierId: this.#frontierId(brief, arcRunId),
      arcRunId,
      arcRef: state.arcRef,
      deps: [...state.deps],
      snapshotId: state.snapshotId,
      traversals: structuredClone(brief.traversals),
      canProgress: false,
      allowedMoves: [],
      issues: brief.issues,
      instructionIssues: [],
      briefs: {
        judgments: [],
        observations: [],
        instructions: [],
      },
      tasks: [],
      taskContextKeys: {},
      ...(interruption ? { interruption } : {}),
      transitions: [...transitions],
    };
  }

  async #frontierFromBrief(
    arcRunId: ArcRunId,
    state: ArcRunRuntimeState,
    brief: ActionBrief,
    snapshot: DialogSnapshot,
    transitions: readonly RunTransition[] = [],
  ): Promise<RunFrontier> {
    const runtime = await this.#runtimeForSnapshot(state.snapshotId);
    const allowedDispositions = allowedDispositionsFromMoves(
      brief.allowedMoves,
    );
    const { instruction, instructionIssues, postcheckingInstructions } =
      this.#agentInstructionFromActionBrief(
        arcRunId,
        state,
        runtime,
        brief,
        snapshot,
        allowedDispositions,
      );
    // Arcade waits for instruction application before dispatching these checks,
    // so they use the updated dialog, including any awaited reply.
    // This is Arcade's scheduling policy; Arc also accepts check evidence before
    // or alongside application. This policy ensures that $instructLoop would not
    // prematurely start a new lap to deliver the same instruction while the
    // previous one is still being applied.
    const deferredPostcheckIds = new Set(
      brief.instructions
        .filter((item) => item.phase === "apply")
        .flatMap((item) => [
          ...(item.postcheck?.judgmentIds ?? []),
          ...(item.postcheck?.observationIds ?? []),
        ]),
    );
    const requests = semanticRequestsFromBrief({
      judgments: brief.judgments.filter(
        (item) => !deferredPostcheckIds.has(item.id),
      ),
      observations: brief.observations.filter(
        (item) => !deferredPostcheckIds.has(item.id),
      ),
    });
    const byRole = new Map<string, SemanticTaskGroup[]>();
    for (const request of requests) {
      const activeInstruction = postcheckingInstructions.get(request.briefId);
      const groups = byRole.get(request.role) ?? [];
      const current = groups.find(
        (group) => group.activeInstruction === activeInstruction,
      );
      if (current) current.requests.push(request);
      else
        groups.push({
          role: request.role,
          activeInstruction,
          requests: [request],
        });
      byRole.set(request.role, groups);
    }
    const semanticTasks: SemanticTask[] = [...byRole.values()]
      .flat()
      .map((group) => {
        const batchId = semanticBatchId(
          arcRunId,
          "action",
          group.role,
          group.requests.map((request) => request.briefId),
        );
        const sourceRef = semanticTaskSourceRef({
          ...group,
          stage: "action",
          batchId,
        });
        return {
          role: group.role,
          requests: group.requests,
          ...(group.activeInstruction?.role === group.role
            ? { activeInstruction: group.activeInstruction }
            : {}),
          kind: "semantic",
          stage: "action",
          batchId,
          arcRunId,
          dialog: snapshot.forRole(group.role),
          contextIsolation: this.#effectiveContextIsolation(
            state,
            runtime,
            sourceRef,
          ),
          allowedDispositions,
        };
      });
    const status = statusFromBrief(state.arcRef, brief);
    const tasks = instruction ? [...semanticTasks, instruction] : semanticTasks;
    return {
      status,
      frontierId: this.#frontierId(brief, arcRunId),
      arcRunId,
      arcRef: state.arcRef,
      deps: [...state.deps],
      snapshotId: state.snapshotId,
      traversals: structuredClone(brief.traversals),
      active: brief.active,
      canProgress: brief.canProgress,
      allowedMoves: [...brief.allowedMoves],
      issues: brief.issues,
      instructionIssues,
      briefs: {
        judgments: brief.judgments,
        observations: brief.observations,
        instructions: brief.instructions,
      },
      tasks,
      taskContextKeys: Object.fromEntries(
        tasks.map((task) => [
          taskId(task),
          this.#actionContextKey(
            arcRunId,
            state,
            task.role,
            taskSourceRef(task),
            task.contextIsolation,
          ),
        ]),
      ),
      transitions: [...transitions],
    };
  }

  async #frontierFromTriggerBrief(
    arcRunId: ArcRunId,
    deps: readonly ArcRef[],
    snapshotId: ArcDocumentSnapshotId,
    brief: TriggerBrief,
    snapshot: DialogSnapshot,
  ): Promise<RunFrontier> {
    const batches = this.#triggerSemanticBatches(arcRunId, brief);
    const semanticTasks: SemanticTask[] = batches.map(
      ({ role, requests, batchId }) => ({
        kind: "semantic",
        stage: "trigger",
        role,
        requests,
        batchId,
        arcRunId,
        dialog: snapshot.forRole(role),
        contextIsolation: "role",
        allowedDispositions: [],
      }),
    );
    return {
      status: semanticTasks.length ? "ready" : "blocked",
      frontierId: this.#frontierId(brief),
      arcRunId,
      deps: [...deps],
      snapshotId,
      traversals: structuredClone(brief.traversals),
      canProgress: true,
      allowedMoves: [],
      issues: brief.issues,
      instructionIssues: [],
      briefs: {
        judgments: brief.judgments,
        observations: brief.observations,
        instructions: [],
      },
      tasks: semanticTasks,
      taskContextKeys: Object.fromEntries(
        batches.map((batch) => [batch.batchId, batch.contextKey]),
      ),
      transitions: [],
    };
  }

  #effectiveContextIsolation(
    state: ArcRunRuntimeState,
    runtime: Runtime,
    ref: NodeRef,
  ): ContextIsolation {
    const node = runtime.nodeForRef(ref);
    if (!node) {
      throw new Error(
        `Arc run snapshot ${state.snapshotId} has no node for source ref ${ref}.`,
      );
    }
    return resolveContextIsolation(
      state.contextIsolation,
      readNodeContextIsolation(node.hostParams),
    );
  }

  #agentInstructionFromActionBrief(
    arcRunId: ArcRunId,
    state: ArcRunRuntimeState,
    runtime: Runtime,
    actionBrief: ActionBrief,
    snapshot: DialogSnapshot,
    allowedDispositions: readonly TaskDisposition[],
  ): {
    instruction?: InstructionTask;
    postcheckingInstructions: Map<BriefId, InstructionTask>;
    instructionIssues: InstructionIssue[];
  } {
    const parsedItems: ParsedInstructionItem[] = [];
    const instructionIssues: InstructionIssue[] = [];
    for (const item of actionBrief.instructions) {
      const result = readWorkerInstruction(item);
      if (!result.ok) {
        instructionIssues.push(...result.issues);
        continue;
      }
      parsedItems.push({ brief: item, instruction: result.instruction });
    }
    // Only `apply` instructions are dispatched as work. A `postcheck`
    // instruction is still pending, but the brief is focused on resolving its
    // follow-up checks, so re-presenting it would re-run the instruction once
    // per check cycle. It reaches the worker as context on the semantic task
    // instead, via `postcheckingInstructions`.
    const dispatchItems = parsedItems.filter(
      (item) => item.brief.phase === "apply",
    );
    let instruction: InstructionTask | undefined;
    if (dispatchItems.length > 0) {
      const sourceRef = instructionTaskSourceRef(dispatchItems);
      instruction = buildInstructionTaskFromBriefs({
        items: dispatchItems,
        traversals: actionBrief.traversals,
        active: actionBrief.active,
        arcRunId,
        dialog: snapshot.forRole(dispatchItems[0]!.instruction.role),
        contextIsolation: this.#effectiveContextIsolation(
          state,
          runtime,
          sourceRef,
        ),
        allowedDispositions,
      });
    }
    const postcheckingInstructions = buildPostcheckingInstructions({
      items: parsedItems,
      traversals: actionBrief.traversals,
      active: actionBrief.active,
      arcRunId,
      snapshot,
      contextIsolationForSourceRef: (sourceRef) =>
        this.#effectiveContextIsolation(state, runtime, sourceRef),
      allowedDispositions,
    });
    return { instruction, postcheckingInstructions, instructionIssues };
  }

  /**
   * Turn one batch of worker feedback into one runtime move. Precedence:
   *
   * 1. A disposition concludes the whole frontier rather than answering one
   *    task. An interruption supersedes the frontier; a deflection declares its
   *    work misplaced. Either way the batch's other results, failures included,
   *    answer a frontier that no longer stands, so they stay unacknowledged and
   *    Arc reissues whatever work remains. The hub stops a batch at its first
   *    disposition, so at most one is present. A disposition the frontier does
   *    not accept poisons: proceeding instead would redispatch the same work.
   * 2. A failure concerns only its own task. Poisoning is the conservative
   *    handling until usable results can be committed and the task retried.
   * 3. Otherwise the batch proceeds with every applied instruction and
   *    semantic result.
   *
   * `unacknowledged` lists what the chosen move leaves out: the brief ids of
   * applied instructions and semantic results, and every failure other than
   * the one a failure poison reports.
   */
  #buildReport(
    brief: ActionBrief,
    reports: readonly RoutineReport[],
    coverage: InstructionCoverage,
  ): {
    report: ActionReport;
    unacknowledged: {
      briefIds: BriefId[];
      failures: { code: string; message: string }[];
    };
  } {
    const semantic = collectSemanticResults(reports);
    const instructions = Object.fromEntries(
      Object.entries(coverage)
        .filter(([, status]) => status === "applied")
        .map(([id]) => [id, { status: "applied" as const }]),
    );
    const { report, reportedFailure } = this.#feedbackMove(
      brief,
      reports,
      coverage,
    );
    if (report.move !== "proceed")
      return {
        report,
        unacknowledged: {
          briefIds: [
            ...Object.keys(instructions),
            ...Object.keys(semantic.judgments),
            ...Object.keys(semantic.observations),
          ],
          failures: reports
            .filter(
              (item): item is FailedRoutineReport =>
                item.error === "failed" && item !== reportedFailure,
            )
            .map(({ code, message }) => ({ code, message })),
        },
      };
    return {
      report: {
        move: "proceed",
        instructions:
          Object.keys(instructions).length > 0 ? instructions : undefined,
        judgments:
          Object.keys(semantic.judgments).length > 0
            ? semantic.judgments
            : undefined,
        observations:
          Object.keys(semantic.observations).length > 0
            ? semantic.observations
            : undefined,
      },
      unacknowledged: { briefIds: [], failures: [] },
    };
  }

  /**
   * Select the move for a feedback batch; see `#buildReport` for precedence.
   * `reportedFailure` is the failure a failure poison reports.
   */
  #feedbackMove(
    brief: ActionBrief,
    reports: readonly RoutineReport[],
    coverage: InstructionCoverage,
  ): { report: ActionReport; reportedFailure?: FailedRoutineReport } {
    const disposition = reports.find(
      (report): report is Extract<RoutineReport, { outcome: "disposition" }> =>
        report.outcome === "disposition",
    );
    if (disposition?.interrupt) {
      const { id, reason } = disposition.interrupt;
      if (!brief.allowedMoves.includes("interrupt"))
        return {
          report: {
            move: "poison",
            poisonReason: {
              reasonCode: "worker-interrupt-unavailable",
              reason: `Worker requested interruption ${id} on a frontier that does not accept interrupt.`,
            },
          },
        };
      return {
        report: {
          move: "interrupt",
          interruption: { id, ...(reason !== undefined ? { reason } : {}) },
        },
      };
    }
    if (
      disposition?.deflect ||
      Object.values(coverage).some((value) => value === "deflected")
    ) {
      if (!brief.allowedMoves.includes("deflect"))
        return {
          report: {
            move: "poison",
            poisonReason: {
              reasonCode: "worker-deflect-unavailable",
              reason:
                "Worker requested deflection on a frontier that does not accept deflect.",
            },
          },
        };
      return { report: { move: "deflect" } };
    }

    const failedReport = reports.find(
      (report): report is FailedRoutineReport => report.error === "failed",
    );
    const failedCoverage = Object.entries(coverage).find(
      ([, value]) => value === "failed",
    );
    if (failedReport || failedCoverage) {
      return {
        report: {
          move: "poison",
          poisonReason: {
            reasonCode: failedReport?.code ?? "worker-failed",
            reason:
              failedReport?.message ??
              `Worker failed while applying ${failedCoverage?.[0] ?? "an instruction"}.`,
          },
        },
        reportedFailure: failedReport,
      };
    }
    return { report: { move: "proceed" } };
  }

  #enqueueRunEvents(events: RunEventCollection): void {
    for (const event of events.committed.splice(0))
      this.#workEvents.publish(event);
  }

  /** Isolate optional construction and capture before later runtime mutations. */
  #captureRunEvent(
    target: CreateWorkEventInput[],
    build: () => CreateWorkEventInput,
  ): void {
    try {
      target.push(structuredClone(build()));
    } catch (error) {
      try {
        this.#logger.info("arc_host.work_event.capture_failed", {
          message: String(error),
        });
      } catch {
        /* Observability diagnostics are optional too. */
      }
    }
  }

  #nodeTransitionEvent(
    arcRunId: ArcRunId,
    kind: "node:entered" | "node:exited",
    ref: NodeRef,
    role: string,
    runtime: Runtime,
  ): CreateWorkEventInput {
    const node = runtime.nodeForRef(ref);
    return {
      arcRunId,
      kind,
      nodeName: node?.identifier ?? toNodeRefParts(ref).path.join("."),
      ...(node?.description !== undefined
        ? { nodeDescription: node.description }
        : {}),
      role,
    };
  }

  async #appendHistory(
    arcRunId: ArcRunId,
    history: readonly HistoryEntry[],
  ): Promise<void> {
    for (const entry of history)
      await this.#historyStore.appendEntry(arcRunId, entry);
  }

  async #putState(
    arcRunId: string,
    state: ArcRunRuntimeState,
    events: RunEventCollection,
    diagnostics: Pick<RunFrontier, "issues" | "instructionIssues">,
  ): Promise<void> {
    this.#moduleExecutions.get(arcRunId)?.assertOpen();
    const existing = await this.#store.getState(arcRunKey(arcRunId));
    const session = this.#actionSession(arcRunId);
    if (existing?.frozen)
      throw new Error(`Cannot update frozen Arc run ${arcRunId}.`);
    if (!existing && !session?.mayCreateState)
      throw new Error(`Cannot update missing Arc run ${arcRunId}.`);
    const lifecycle = lifecycleFromTraversals(state.arcRef, state.traversals);
    const now = new Date().toISOString();
    const persist = () =>
      this.#store.putState(arcRunKey(arcRunId), {
        arcRunId,
        ownerPrincipal: state.ownerPrincipal,
        arcRef: state.arcRef,
        deps: [...state.deps],
        snapshotId: state.snapshotId,
        traversals: structuredClone(state.traversals),
        reactivationCount: state.reactivationCount,
        lifecycle,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        workspacePath: state.workspacePath,
        contextIsolation: state.contextIsolation,
        artifactPaths: [...state.artifactPaths],
        hostModules: structuredClone(state.hostModules),
      });
    const activation = events.activation;
    const assertAvailable = activation?.assertAvailable;
    if (activation && assertAvailable) {
      // A fresh ID has no readers until its state is published. Keep slow
      // history I/O outside the shared registry admission order.
      try {
        await this.#appendHistory(arcRunId, activation.history);
        await this.#registryMutations.run("registry", async () => {
          assertAvailable();
          await persist();
        });
      } catch (error) {
        if (!(await this.#store.getState(arcRunKey(arcRunId))))
          await this.#historyStore.deleteRunData(arcRunId);
        throw error;
      }
    } else {
      await persist();
      if (activation && existing) {
        try {
          await this.#appendHistory(arcRunId, activation.history);
        } catch (error) {
          await this.#store.putState(arcRunKey(arcRunId), existing);
          throw error;
        }
      }
    }
    if (session) session.mayCreateState = false;
    if (activation) {
      events.committed.push(activation.start);
      events.activation = undefined;
    }
    events.committed.push(...events.staged.splice(0));
    for (const commit of events.onCommit.splice(0)) commit();
    if (
      lifecycle !== "active" &&
      (existing?.lifecycle !== lifecycle ||
        existing.reactivationCount !== state.reactivationCount)
    ) {
      this.#captureRunEvent(events.committed, () =>
        lifecycle === "poisoned"
          ? {
              kind: "run:poisoned",
              arcRunId,
              issues: structuredClone(diagnostics.issues),
              instructionIssues: structuredClone(diagnostics.instructionIssues),
            }
          : {
              kind:
                lifecycle === "completed" ? "run:completed" : "run:deflected",
              arcRunId,
            },
      );
    }
  }

  async #findRunChoiceCandidates(
    ownerPrincipal: string,
    arcRef: ArcRef,
    opts: { excludeArcRunId?: ArcRunId } = {},
  ): Promise<RunChoiceCandidate[]> {
    const result: RunChoiceCandidate[] = [];
    for await (const [, state] of this.#store.listStates()) {
      if (state.arcRunId === opts.excludeArcRunId) continue;
      if (
        this.#isRunChoiceCandidateState(state, arcRef, ownerPrincipal) &&
        state.lifecycle === "active" &&
        (await this.#usesCurrentArcDocuments(state))
      ) {
        result.push({
          arcRunId: state.arcRunId,
          arcRef: state.arcRef,
          lifecycle: state.lifecycle,
          createdAt: state.createdAt,
          updatedAt: state.updatedAt,
          workspacePath: state.workspacePath,
        });
      }
    }
    result.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return result;
  }

  #isRunChoiceCandidateState(
    state: {
      arcRef: ArcRef;
      ownerPrincipal: string;
      lifecycle?: ArcRunLifecycle;
      frozen?: true;
    },
    arcRef: ArcRef,
    ownerPrincipal: string,
  ): state is typeof state & {
    lifecycle: Extract<ArcRunLifecycle, "active" | "deflected">;
  } {
    return (
      !state.frozen &&
      state.ownerPrincipal === ownerPrincipal &&
      state.arcRef === arcRef &&
      (state.lifecycle === "active" || state.lifecycle === "deflected")
    );
  }

  /**
   * A replaced Arc source starts a fresh run instead of joining a run pinned
   * to an older source snapshot. Identical documents registered after a process
   * restart remain compatible even though their immutable record ids differ.
   */
  async #usesCurrentArcDocuments(state: ArcRunState): Promise<boolean> {
    const snapshot = await this.#store.getArcDocumentSnapshot(state.snapshotId);
    if (!snapshot) return false;

    const dependencySources = new Set(
      state.deps.map((dep) => toArcRefParts(dep).source),
    );
    const usesLatestRecordIds = [...dependencySources].every((source) => {
      const latestRecordId = this.#latestDocumentRecordIds.get(source);
      return (
        latestRecordId !== undefined &&
        snapshot.documents.includes(latestRecordId)
      );
    });
    if (usesLatestRecordIds) return true;

    const snapshotDocuments = new Map<string, Document>();
    for (const recordId of snapshot.documents) {
      const record = await this.#loadDocumentRecord(recordId);
      if (record) snapshotDocuments.set(record.source, record.document);
    }

    for (const source of dependencySources) {
      const latest = [...this.#arcs.values()].find(
        (registered) => registered.source === source,
      )?.document;
      const pinned = snapshotDocuments.get(source);
      if (
        !latest ||
        !pinned ||
        !structurallyEqual(jsonComparable(latest), jsonComparable(pinned))
      ) {
        return false;
      }
    }
    return true;
  }

  /** Hub-facing projection of a staged handshake (its `PendingHandshake` stays internal). */
  #handshakeStep(
    handshake: PendingHandshake,
  ): Extract<ArcHostStep, { kind: "handshake" }> {
    const requirement = handshake.requirements[0];
    if (!requirement) {
      throw new Error(`Staged handshake ${handshake.id} has no requirement.`);
    }
    const { arcRunId, arcDescription } = handshake.triggerSelection;
    return {
      kind: "handshake",
      arcRunId,
      handshakeId: handshake.id,
      arcRef: handshake.arcRef,
      ...(arcDescription !== undefined ? { arcDescription } : {}),
      requirement,
    };
  }

  #stageRunChoiceHandshake(
    arcRef: ArcRef,
    candidates: readonly RunChoiceCandidate[],
    request: ActivationRequest,
    triggerSelection: PendingTriggerSelection,
    opts: {
      reentrySelections?: readonly PendingReentrySelection[];
      freshAvailable?: boolean;
    } = {},
  ): PendingHandshake {
    const freshAvailable = opts.freshAvailable ?? true;
    return this.#stageHandshake({
      id: this.#handshakes.newId(),
      clientId: request.clientId ?? "",
      principal: request.principal,
      arcRef,
      triggerSelection,
      reentrySelections: opts.reentrySelections,
      freshAvailable,
      requirements: [
        {
          kind: "run-choice",
          freshAvailable,
          candidates,
        },
      ],
      createdAt: new Date().toISOString(),
    });
  }

  #stageArcChoiceHandshake(
    arcRef: ArcRef,
    request: ActivationRequest,
    triggerSelection: PendingTriggerSelection,
    opts: {
      reentrySelections?: readonly PendingReentrySelection[];
      freshAvailable?: boolean;
    } = {},
  ): PendingHandshake {
    return this.#stageHandshake({
      id: this.#handshakes.newId(),
      clientId: request.clientId ?? "",
      principal: request.principal,
      arcRef,
      triggerSelection,
      reentrySelections: opts.reentrySelections,
      freshAvailable: opts.freshAvailable,
      requirements: [
        {
          kind: "arc-choice",
        },
      ],
      createdAt: new Date().toISOString(),
    });
  }

  #stageWorkspaceHandshake(
    arcRef: ArcRef,
    request: ActivationRequest,
    triggerSelection: PendingTriggerSelection,
  ): PendingHandshake {
    return this.#stageHandshake({
      id: this.#handshakes.newId(),
      clientId: request.clientId ?? "",
      principal: request.principal,
      arcRef,
      triggerSelection,
      requirements: [
        {
          kind: "workspace",
        },
      ],
      createdAt: new Date().toISOString(),
    });
  }

  #stageHandshake(input: PendingHandshake): PendingHandshake {
    this.#ownPending(input.triggerSelection.arcRunId);
    const handshake = this.#handshakes.stage(input);
    const key = arcRunKey(handshake.triggerSelection.arcRunId);
    if (this.#liveSessions.get(key)?.kind === "preparing")
      this.#liveSessions.delete(key);
    this.#workEvents.publish(() => ({
      kind: "run:handshake-pending",
      arcRunId: handshake.triggerSelection.arcRunId,
      handshakeId: handshake.id,
    }));
    return handshake;
  }

  #consumeHandshake(
    handshake: PendingHandshake,
    outcome: HandshakeOutcome,
    operation: PreparationOperation,
  ): boolean {
    if (operation.signal?.aborted || this.#stopped) return false;
    if (outcome.kind === "proceed" && !handshake.reentrySelections?.length) {
      this.#assertFreshAvailable(handshake.triggerSelection);
    }
    if (this.#handshakes.get(handshake.id) !== handshake) return false;
    if (!this.#handshakes.take(handshake.id)) return false;
    if (outcome.kind === "join" || outcome.kind === "declined")
      this.#claimPending(handshake.triggerSelection.arcRunId);
    const preparing =
      outcome.kind === "proceed" || outcome.kind === "reentry"
        ? this.#prepare(
            handshake.triggerSelection.arcRunId,
            handshake.principal,
            handshake.arcRef,
          )
        : undefined;
    operation.entry = preparing;
    operation.arcRunId = handshake.triggerSelection.arcRunId;
    this.#workEvents.publish(() => ({
      kind: "run:handshake-resolved",
      arcRunId: handshake.triggerSelection.arcRunId,
      handshakeId: handshake.id,
      outcome,
    }));
    return true;
  }

  #assertFreshAvailable(selection: PendingTriggerSelection): void {
    if (!this.#freshRegistrations.get(selection)?.availability.available) {
      throw new FreshActivationUnavailable(
        `Fresh activation of ${selection.arcRef} is unavailable because its root registration was removed.`,
      );
    }
  }

  #missingFreshHandshake(id: string, reason: string): ResolveHandshakeResult {
    this.#handshakes.invalidate(id);
    this.#logger.info("arc_host.handshake.unavailable", {
      handshakeId: id,
      reason,
    });
    return { status: "missing" };
  }

  #validatedWorkspace(
    workspace: string | undefined,
  ): { status: "ok"; value: string } | { status: "invalid"; reason: string } {
    if (typeof workspace !== "string" || !isAbsolute(workspace)) {
      return {
        status: "invalid",
        reason: `Workspace must be an absolute path. Got ${JSON.stringify(workspace)}.`,
      };
    }
    return { status: "ok", value: resolve(workspace) };
  }
}

function activationRequestFrom(
  input: Extract<BeginInput, { arcRunId?: undefined }>,
): ActivationRequest {
  return {
    signal: input.signal,
    arcRefs: input.arcRefs === undefined ? undefined : [...input.arcRefs],
    clientId: input.clientId,
    principal: input.principal,
    activationPolicy: input.activationPolicy ?? "first",
  };
}

function pendingTriggerSelection(
  arcRunId: ArcRunId,
  match: TriggerMatch,
  snapshotId: ArcDocumentSnapshotId,
  triggerHistory: readonly HistoryEntry[],
): PendingTriggerSelection {
  return {
    triggerHistory,
    arcRunId,
    arcRef: match.arcRef,
    deps: [...match.deps],
    snapshotId,
    traversals: structuredClone(match.traversals),
  };
}

function jsonComparable<T>(value: T): unknown {
  return JSON.parse(JSON.stringify(value)) as unknown;
}

function defaultRunWorkspaceRoot(
  artifactRoot: string,
  arcRunId: ArcRunId,
): string {
  return join(resolve(artifactRoot), arcRunId.replaceAll(":", "-"));
}

/**
 * Invert `defaultRunWorkspaceRoot`'s directory naming, or `undefined` when the
 * name was not written by it.
 *
 * Run ids are `arc-run:<uuid>` and a uuid carries no colon, so the only
 * substitution to undo is the one separating the prefix from the uuid.
 */
function runIdFromWorkspaceDirName(name: string): ArcRunId | undefined {
  const match = /^arc-run-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i.exec(
    name,
  );
  return match ? `arc-run:${match[1]}` : undefined;
}

function idleFrontier(arcRunId: ArcRunId): RunFrontier {
  return {
    frontierId: randomUUID(),
    status: "idle",
    arcRunId,
    deps: [],
    traversals: [],
    canProgress: false,
    allowedMoves: [],
    issues: [],
    instructionIssues: [],
    briefs: {
      judgments: [],
      observations: [],
      instructions: [],
    },
    tasks: [],
    taskContextKeys: {},
    transitions: [],
  };
}

type FailedRoutineReport = Extract<RoutineReport, { error: "failed" }>;

type ParsedInstructionItem = {
  brief: InstructionBrief;
  instruction: WorkerInstruction;
};

/** Dispositions a worker may report at a frontier offering these moves. */
function allowedDispositionsFromMoves(
  moves: readonly ActionMove[],
): TaskDisposition[] {
  return (
    ["deflect", "interrupt"] as const satisfies readonly TaskDisposition[]
  ).filter((disposition) => moves.includes(disposition));
}

function buildPostcheckingInstructions(args: {
  items: readonly ParsedInstructionItem[];
  traversals: ArcTraversalSet;
  active: NodeRef;
  arcRunId: ArcRunId;
  snapshot: DialogSnapshot;
  contextIsolationForSourceRef: (sourceRef: NodeRef) => ContextIsolation;
  allowedDispositions: readonly TaskDisposition[];
}): Map<BriefId, InstructionTask> {
  const postcheckingInstructions = new Map<BriefId, InstructionTask>();
  for (const item of args.items) {
    const postcheck = item.brief.postcheck;
    if (!postcheck) continue;
    const sourceRef = instructionTaskSourceRef([item]);
    const instruction = buildInstructionTaskFromBriefs({
      items: [item],
      traversals: args.traversals,
      active: args.active,
      arcRunId: args.arcRunId,
      dialog: args.snapshot.forRole(item.instruction.role),
      contextIsolation: args.contextIsolationForSourceRef(sourceRef),
      allowedDispositions: args.allowedDispositions,
    });
    for (const briefId of [
      ...postcheck.judgmentIds,
      ...postcheck.observationIds,
      ...postcheck.hostCallIds,
    ]) {
      postcheckingInstructions.set(briefId, instruction);
    }
  }
  return postcheckingInstructions;
}

/** Build semantic request payloads and tool schemas in brief order. */
function semanticRequestsFromBrief(brief: {
  judgments: readonly TriggerBrief["judgments"][number][];
  observations: readonly TriggerBrief["observations"][number][];
}): SemanticRequest[] {
  const requests: SemanticRequest[] = [];
  let ordinal = 0;

  for (const judgment of brief.judgments) {
    ordinal += 1;
    const role = roleFromHostParams(judgment.hostParams);
    const request: SemanticRequest = {
      kind: "judgment",
      briefId: judgment.id,
      role,
      question: judgment.question,
      ...(judgment.guidance !== undefined
        ? { guidance: judgment.guidance }
        : {}),
      sourceRef: judgment.sourceRef,
      tool: {
        type: "function",
        name: `arc_judgment_${ordinal}`,
        description: `Resolve Arc judgment ${judgment.id}.`,
        parameters: {
          type: "object",
          properties: {
            value: {
              type: "boolean",
              description: "Boolean judgment result.",
            },
          },
          required: ["value"],
          additionalProperties: false,
        },
        strict: true,
      },
    };
    requests.push(request);
  }

  for (const observation of brief.observations) {
    ordinal += 1;
    const role = roleFromHostParams(observation.hostParams);
    const request: SemanticRequest =
      "fields" in observation
        ? {
            kind: "observation-group",
            briefId: observation.id,
            role,
            mode: observation.mode,
            fields: observation.fields,
            ...(observation.guidance !== undefined
              ? { guidance: observation.guidance }
              : {}),
            sourceRef: observation.sourceRef,
            tool: {
              type: "function",
              name: `arc_observation_group_${ordinal}`,
              description: `Resolve Arc observation group ${
                observation.id
              } for ${observation.fields
                .map((field) => field.cell)
                .join(", ")}.`,
              parameters: observationGroupResultSchema(observation),
              strict: true,
            },
          }
        : {
            kind: "observation",
            briefId: observation.id,
            role,
            cell: observation.cell,
            mode: observation.mode,
            question: observation.question,
            ...(observation.guidance !== undefined
              ? { guidance: observation.guidance }
              : {}),
            currentValue: observation.currentValue,
            meta: observation.meta,
            sourceRef: observation.sourceRef,
            tool: {
              type: "function",
              name: `arc_observation_${ordinal}`,
              description: `Resolve Arc observation ${observation.id} for ${observation.cell}.`,
              parameters: observationResultSchema(observation),
              strict: true,
            },
          };
    requests.push(request);
  }

  return requests;
}

type SemanticTaskGroup = {
  role: string;
  activeInstruction?: InstructionTask;
  requests: SemanticRequest[];
};

function isPayloadObject(
  value: PayloadValue | undefined,
): value is ArcStructValue {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function workSummary(frontier: RunFrontier): Record<string, number> {
  return {
    instructions: frontier.tasks.length,
    judgments: frontier.briefs.judgments.length,
    observations: frontier.briefs.observations.length,
    instructionIssues: frontier.instructionIssues.length,
    issues: frontier.issues.length,
  };
}

function hasTriggerFrontierWork(brief: TriggerBrief): boolean {
  return brief.judgments.length > 0 || brief.observations.length > 0;
}

function hasReturnableFrontier(brief: ActionBrief): boolean {
  return (
    brief.instructions.length > 0 ||
    brief.judgments.length > 0 ||
    brief.observations.length > 0
  );
}

function statusFromBrief(
  arcRef: ArcRef,
  brief: ActionBrief,
): RunFrontier["status"] {
  const root = brief.traversals.find((item) => item.ref === arcRef);
  if (root?.phase === "completed") return "completed";
  if (root?.phase === "poisoned") return "poisoned";
  if (hasReturnableFrontier(brief)) return "ready";
  if (!brief.canProgress) return "idle";
  return "blocked";
}

/** Interruption an interrupted handback's action root ended on. */
function rootInterruption(
  brief: TerminalBrief,
): { id: string; reason: string } | undefined {
  const control = brief.traversals.find(
    (item) => item.ref === brief.root,
  )?.control;
  return control?.reason === "interrupted"
    ? { id: control.interruption.id, reason: control.interruption.reason }
    : undefined;
}

function lifecycleFromTraversals(
  arcRef: ArcRef,
  traversals: ArcTraversalSet,
): ArcRunLifecycle {
  const root = traversals.find((item) => item.ref === arcRef);
  if (root?.phase === "completed") return "completed";
  if (root?.phase === "poisoned") return "poisoned";
  if (root?.phase === "suspended" && root.state === "deflected")
    return "deflected";
  return "active";
}

/**
 * Whether trigger feedback ends its probe. Trigger tasks accept no
 * disposition, so one is treated like a failure.
 */
function hasFailedTriggerFeedback(
  input: Exclude<AdvanceTriggerInput, { skip: { frontierId: string } }>,
): boolean {
  return (
    "reports" in input &&
    input.reports.some(
      (report) => report.error === "failed" || report.outcome === "disposition",
    )
  );
}

function buildTriggerReport(reports: readonly RoutineReport[]): TriggerReport {
  const semantic = collectSemanticResults(reports);
  return {
    preferredMatch: semantic.preferredMatch,
    judgments:
      Object.keys(semantic.judgments).length > 0
        ? semantic.judgments
        : undefined,
    observations:
      Object.keys(semantic.observations).length > 0
        ? semantic.observations
        : undefined,
  };
}

function collectSemanticResults(reports: readonly RoutineReport[]): {
  preferredMatch?: ArcRef;
  judgments: Record<string, boolean>;
  observations: Record<string, ObservationReport | ObservationGroupReport>;
} {
  const judgments: Record<string, boolean> = {};
  const observations: Record<
    string,
    ObservationReport | ObservationGroupReport
  > = {};
  let preferredMatch: ArcRef | undefined;
  for (const report of reports) {
    if (report.outcome !== "completed") continue;
    Object.assign(judgments, report.semantic?.judgments);
    Object.assign(observations, report.semantic?.observations);
    preferredMatch = report.semantic?.preferredMatch ?? preferredMatch;
  }
  return { preferredMatch, judgments, observations };
}

/** Project durable run state into the connector-facing read view. */
function arcRunView(state: ArcRunState, generation?: string): ArcRunView {
  return {
    stage: "actioning",
    ...(state.frozen
      ? { frozen: true as const }
      : generation && { generation }),
    arcRunId: state.arcRunId,
    arcRef: state.arcRef,
    ownerPrincipal: state.ownerPrincipal,
    lifecycle: state.lifecycle,
    reactivationCount: state.reactivationCount,
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
    workspacePath: state.workspacePath,
    artifactCount: state.artifactPaths.length,
  };
}

/**
 * Union the artifact paths already seen by a run with every artifact
 * reference surfaced by one action brief.
 *
 * Returns the existing array unchanged when the brief adds nothing new, so
 * unchanged state spreads stay cheap across settle steps.
 */
function unionArtifactPaths(
  existing: readonly string[],
  brief: ActionBrief,
): readonly string[] {
  const seen = new Set(existing);
  for (const item of [
    ...brief.instructions,
    ...brief.judgments,
    ...brief.observations,
    ...brief.hostCalls,
  ]) {
    if (item.guidance !== undefined) {
      collectArtifactPathsFromSemanticText(item.guidance, seen);
    }
  }
  for (const item of brief.instructions) {
    collectArtifactPathsFromSemanticText(item.text, seen);
  }
  for (const item of brief.judgments) {
    collectArtifactPathsFromSemanticText(item.question, seen);
  }
  for (const item of brief.observations) {
    if ("fields" in item) {
      for (const field of item.fields) {
        collectArtifactPathsFromSemanticText(field.question, seen);
      }
    } else {
      collectArtifactPathsFromSemanticText(item.question, seen);
    }
  }
  for (const item of brief.hostCalls) {
    for (const argument of item.arguments) {
      collectArtifactPathsFromPayload(argument, seen);
    }
  }
  return seen.size === existing.length ? existing : [...seen];
}

function collectArtifactPathsFromSemanticText(
  text: SemanticText,
  out: Set<string>,
): void {
  if (typeof text === "string") return;
  for (const part of text) {
    if (part.kind === "artifact") out.add(part.path);
  }
}

function collectArtifactPathsFromPayload(
  value: unknown,
  out: Set<string>,
): void {
  if (value === null || typeof value !== "object") return;
  if (isArtifactValue(value)) {
    out.add(pathOfArtifactValue(value));
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectArtifactPathsFromPayload(item, out);
    return;
  }
  const record = value as Record<string, unknown>;
  if (record.kind === "artifact" && typeof record.path === "string") {
    out.add(record.path);
    return;
  }
  for (const item of Object.values(record)) {
    collectArtifactPathsFromPayload(item, out);
  }
}

type HostActionShape = {
  kind: "host-call";
  module: string;
  target: string[];
  operation: string;
};

/** Require a dispatcher handler for every host operation a document uses. */
function assertHostDispatcherContracts(
  documents: ReadonlyMap<string, Document>,
  modules: ReadonlyMap<string, HostModule>,
): void {
  for (const [source, document] of documents) {
    const visited = new Set<object>();
    visitDocumentObjects(document, visited, (value) => {
      if (!isHostActionShape(value)) return;
      const implementation = modules.get(value.module);
      if (implementation?.submit) return;
      const path = [value.module, ...value.target, value.operation].join(".");
      throw new Error(
        `Arc source "${source}" host call ${path} requires a registered submit handler.`,
      );
    });
  }
}

function visitDocumentObjects(
  value: unknown,
  visited: Set<object>,
  visit: (value: object) => void,
): void {
  if (!value || typeof value !== "object" || visited.has(value)) return;
  visited.add(value);
  visit(value);
  if (isHostActionShape(value)) return;
  if (Array.isArray(value)) {
    for (const entry of value) visitDocumentObjects(entry, visited, visit);
    return;
  }
  for (const entry of Object.values(value)) {
    visitDocumentObjects(entry, visited, visit);
  }
}

function isHostActionShape(value: object): value is HostActionShape {
  const record = value as Record<string, unknown>;
  return (
    record.kind === "host-call" &&
    typeof record.module === "string" &&
    Array.isArray(record.target) &&
    record.target.every((segment) => typeof segment === "string") &&
    typeof record.operation === "string"
  );
}

/** Visit only declarations of worker metadata, including hooks nested in actions. */
function visitWorkerParams(
  document: Document,
  visit: (
    params: ArcStructValue,
    node: ArcNode,
    site: "node" | "instruction" | "observation",
  ) => void,
): void {
  function walk(
    node: ArcNode,
    statements?: readonly (
      | ArcStatement
      | CatchDeflectionStatement
      | EffectStatement
    )[],
  ): void {
    for (const statement of statements ?? []) {
      switch (statement.kind) {
        case "if":
          walk(node, statement.consequent);
          walk(node, statement.alternate);
          break;
        case "invoke":
        case "map":
        case "label":
          walk(node, statement.body);
          break;
        case "instruction":
          if (isPayloadObject(statement.hostParams))
            visit(statement.hostParams, node, "instruction");
          walk(node, statement.resolveWhen);
          if (!statement.inheritedDeflectWhen)
            walk(node, statement.deflectWhen);
          break;
        case "enter-loop":
          walk(node, statement.resolveWhen);
          break;
        case "observe":
        case "observeGroup":
        case "observeOrAsk":
        case "observeOrAskGroup":
          if (isPayloadObject(statement.hostParams))
            visit(statement.hostParams, node, "observation");
          break;
      }
    }
  }
  function visitNode(node: ArcNode): void {
    if (isPayloadObject(node.hostParams)) visit(node.hostParams, node, "node");
    walk(node, node.statements);
    walk(node, node.trigger);
    walk(node, node.guard);
    walk(node, node.deflectWhen);
    walk(node, node.catchDeflection);
    walk(node, node.catchInterruption);
    walk(node, node.effects);
    node.children.forEach(visitNode);
  }
  document.roots.forEach(visitNode);
}

function assertWorkerRoleContracts(source: string, document: Document): void {
  visitWorkerParams(document, (params, node, site) => {
    const owner = `Arc source "${source}" node "${node.identifier}"`;
    if (
      "workerRole" in params &&
      (typeof params.workerRole !== "string" || params.workerRole.trim() === "")
    ) {
      throw new Error(
        `${owner} declares malformed hostParams.workerRole: expected a non-empty string.`,
      );
    }
    if (site !== "node") {
      if ("contextIsolation" in params) {
        throw new Error(
          `${owner} declares contextIsolation inside ${site} hostParams. Declare contextIsolation on the node's hostParams instead.`,
        );
      }
      return;
    }
    const { tools, contextIsolation } = params;
    if (
      tools !== undefined &&
      (!Array.isArray(tools) ||
        !tools.every((tool) => typeof tool === "string"))
    ) {
      throw new Error(
        `${owner} declares malformed hostParams.tools: expected an array of strings.`,
      );
    }
    if (
      contextIsolation !== undefined &&
      contextIsolation !== "role" &&
      contextIsolation !== "node"
    ) {
      throw new Error(
        `${owner} declares malformed hostParams.contextIsolation: expected "role" or "node".`,
      );
    }
  });
}

function readNodeContextIsolation(
  params: PayloadValue,
): ContextIsolation | undefined {
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    return undefined;
  }
  const value = (params as Record<string, unknown>).contextIsolation;
  return value === "role" || value === "node" ? value : undefined;
}

function resolveContextIsolation(
  runIsolation: ContextIsolation,
  nodeIsolation: ContextIsolation | undefined,
): ContextIsolation {
  return runIsolation === "node" || nodeIsolation === "node" ? "node" : "role";
}

function historyEntry(message: HistoryMessage): HistoryEntry {
  const isParty = (party: HistoryParty) =>
    party?.kind === "arcade" ||
    (party?.kind === "role" &&
      typeof party.role === "string" &&
      !!party.role) ||
    (party?.kind === "audience" &&
      typeof party.name === "string" &&
      !!party.name &&
      (party.ofRole === undefined ||
        (typeof party.ofRole === "string" && !!party.ofRole)));
  if (
    !message ||
    !isParty(message.from) ||
    !isParty(message.to) ||
    typeof message.content !== "string"
  )
    throw new TypeError(
      "Expected a message with valid from and to parties and string content.",
    );
  return structuredClone({
    at: new Date().toISOString(),
    from: message.from,
    to: message.to,
    content: message.content,
  });
}

/** Keep skip inputs on trigger steps for callers without TypeScript checking. */
function assertAdvanceActionInput(input: AdvanceActionInput): void {
  if ("skip" in input) throw new TypeError("Skip requires a trigger step.");
}

/** Keep skip inputs exclusive for callers without TypeScript checking. */
function assertAdvanceTriggerInput(input: AdvanceTriggerInput): void {
  if (input.skip === undefined) return;
  if (
    !input.skip ||
    typeof input.skip !== "object" ||
    Array.isArray(input.skip) ||
    typeof input.skip.frontierId !== "string" ||
    !input.skip.frontierId ||
    ["reports", "hostCallId", "hostCallOutcome"].some((key) => key in input)
  )
    throw new TypeError(
      "Skip requires an object with a frontierId, without feedback.",
    );
}

/** Identify a trigger role with host calls but no semantic requests. */
function moduleBatchId(frontierId: string, role: string): string {
  return `module:${JSON.stringify([frontierId, role])}`;
}

function semanticBatchId(
  arcRunId: ArcRunId,
  stage: SemanticTask["stage"],
  role: string,
  ids: readonly string[],
): string {
  return `semantic:${arcRunId}:${stage}:${role}:${ids.join(",")}`;
}
