import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";

import type { ArcRef } from "@elem-app/arc/runtime";

import {
  PERMISSION_APPROVER_AUDIENCE,
  PERMISSION_ASK_CAUSE,
} from "../constants.js";
import {
  createArcadeLogger,
  previewLogValue,
  type ArcadeLogger,
} from "../logging.js";
import type { RoutineDiagnosticsStore } from "../storage/base.js";
import {
  type CreateWorkEventInput,
  type WorkerHubStore,
} from "../storage/base.js";
import type { Backend, Worker } from "../types/backend.js";
import { assertCommandResult, type CommandResult } from "../types/command.js";
import type { ArcRunId } from "../types/core.js";
import {
  isTransientCapacity,
  type CapacityLimit,
  type ExecutionControlState,
  type ExecutionControlView,
  type ParkAutoRetry,
  type PausedRoutineOrigin,
  type TransportLoss,
} from "../types/execution-control.js";
import type {
  HandshakeReceipt,
  HandshakeResolution,
} from "../types/handshake.js";
import type { HistoryMessage } from "../types/history.js";
import {
  assertHostModuleWork,
  assertModuleEffect,
  type HostModuleEffect,
  type HostModuleWork,
} from "../types/host-module.js";
import type {
  AdvanceActionInput,
  ArcHostStep,
  ArcRunView,
  InstructionCoverage,
  RemoveRunResult,
  RunFrontier,
} from "../types/host.js";
import type {
  OutboundMessageHandler,
  RequestPauseResult,
  ResumeResult,
  RoleWorker,
  RoutineState,
  TaskResult,
  WorkEventHandler,
} from "../types/hub.js";
import { canonicalizeJsonValue } from "../types/json.js";
import type {
  InboundAudience,
  InboundLifecycleEvent,
  InboundMessage,
  OutboundContent,
  OutboundMessage,
  OutboundSituation,
} from "../types/messaging.js";
import type {
  OutboundMessageInput,
  PermissionVerdict,
  RoutineContext,
  RoutineDescriptor,
  RoutineDiagnostics,
  RoutineEffects,
  RoutineInput,
  RoutineReport,
  ToolEventInput,
} from "../types/routine.js";
import { taskId, type Task, type TaskDisposition } from "../types/task.js";
import type {
  BlockedEventFields,
  ControlEvent,
  WorkEvent,
} from "../types/work-event.js";
import type { BackendName, RawWorkersConfig } from "../types/worker-slot.js";
import { HotAsyncQueue } from "../utils/hot-async-queue.js";
import { KeyedSerializer } from "../utils/keyed-serializer.js";
import {
  readRetention,
  registerRetentionProbe,
  type HotAsyncQueueRetention,
  type KeyedSerializerRetention,
  type WorkerHubRetention,
} from "../utils/retention-registry.js";
import type { ArcHostService, NodeInfo } from "./arc-host.js";
import {
  answerHistoryMessage,
  inboundHistoryMessage,
} from "./dialog-projection.js";
import { executionControlView, parkedRoutineId } from "./execution-control.js";
import {
  recordSemanticReportDrift,
  validateCompletedSemanticReport,
} from "./semantic-resolver.js";
import { validateRoutineReport } from "./utils.js";
import type { WorkEventService } from "./work-events.js";
import { taskSourceRef } from "./worker-context.js";
import { WorkerRegistry, type ResolvedWorker } from "./worker-registry.js";

/**
 * Tuning for automatic recovery of capacity-limited runs.
 *
 * A transient capacity park (RPM/TPM throttling or provider overload) schedules
 * a deferred resume; a hard `token usage limit` never auto-retries. Backoff uses
 * the provider `retry-after` when present, else exponential off `baseDelayMs`,
 * clamped to `maxDelayMs`. After `maxAttempts` consecutive auto-resumes the run
 * is left `capacity-limited` for a manual resume.
 */
export type CapacityRetryOptions = {
  /** Whether to auto-resume transient capacity-limited runs. Defaults to `true`. */
  enabled?: boolean;
  /** Consecutive auto-resume attempts before parking for manual resume. Defaults to `6`. */
  maxAttempts?: number;
  /** Backoff base used when the provider gives no `retry-after`. Defaults to `1000`. */
  baseDelayMs?: number;
  /** Ceiling on any single backoff delay. Defaults to `60000`. */
  maxDelayMs?: number;
  /**
   * Schedules a deferred callback and returns a canceller. Defaults to a
   * `setTimeout`-backed scheduler; tests inject a manual one.
   */
  schedule?: (callback: () => void, delayMs: number) => () => void;
};

type ResolvedCapacityRetry = Required<Omit<CapacityRetryOptions, "schedule">> &
  Pick<Required<CapacityRetryOptions>, "schedule">;

/** Constructor options for `WorkerHubService`. */
export type WorkerHubServiceOptions = {
  arcHost: ArcHostService;
  /** Durable store for routine state and handler-visible metadata. */
  routineStore: WorkerHubStore;
  /** Policy-neutral event publisher shared with the arc host. */
  workEvents: WorkEventService;
  /** Durable diagnostics store for provider routine artifacts. */
  routineDiagnosticsStore: RoutineDiagnosticsStore;
  /** Optional logger. Defaults to a silent logger. */
  logger?: ArcadeLogger;
  /** Optional automatic-recovery tuning for capacity-limited runs. */
  capacityRetry?: CapacityRetryOptions;
  /** Encoded lifecycle-event retention per submission. Defaults to 256 events / 1 MiB. */
  submissionQueue?: { maxEvents?: number; maxBytes?: number };
  /** Checked in order after activation and ask correlation. Snapshotted at construction. */
  additionalInboundAdmitters?: readonly InboundAdmitter[];
};

/** One-shot startup input resolved against the registered backend implementations. */
export type WorkerHubStartOptions = {
  workers?: RawWorkersConfig;
};

type Lifecycle =
  | "registering"
  | "starting"
  | "started"
  | "stopping"
  | "stopped"
  | "failed";

/** Default deferred scheduler: a `setTimeout` that does not keep the process alive. */
function scheduleRetryTimer(callback: () => void, delayMs: number): () => void {
  const handle = setTimeout(callback, delayMs);
  (handle as { unref?: () => void }).unref?.();
  return () => clearTimeout(handle);
}

const MAX_HOST_STEPS_PER_DRAIN = 16;
type QueueEntrypoint = "submit" | "handshake" | "background";
type SubmissionState = {
  channel: HotAsyncQueue<InboundLifecycleEvent>;
  /** Holds owned by handshakes, trigger probes, and in-flight fork dispatches. */
  pending: number;
  triggerProbeIds: Set<ArcRunId>;
  inbound: InboundMessage;
  arcRefs?: readonly ArcRef[];
  controller: AbortController;
  removeAbortListener?: () => void;
  operations: number;
  finalizations: number;
  answerClaimed: boolean;
  failure?: string;
  cleanup?: Promise<void>;
  cancelling?: boolean;
  finish: () => void;
  finished: Promise<void>;
};

const TRIGGER_TIMEOUT_MS = 24 * 60 * 60 * 1_000;
const HANDSHAKE_TIMEOUT_MS = 24 * 60 * 60 * 1_000;

type TriggerDeadline = {
  step: Extract<ArcHostStep, { kind: "trigger" }>;
  submissionId: string | undefined;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
  advancing: boolean;
};

type HandshakeSubmission = {
  submissionId: string;
  arcRef: ArcRef;
  arcRunId: ArcRunId;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
  resolving?: boolean;
  retirement?: Promise<void>;
  retirementOutcome?: "expired" | "cancelled";
};

type QueueEvent =
  // `submissionId` correlates a `submitInbound` activation chain to its lifecycle
  // channel across reschedules (the trigger round-trip can cross drains).
  | {
      kind: "connector-inbound";
      message: InboundMessage;
      submissionId: string;
    }
  | {
      kind: "connector-handshake";
      id: string;
      values: HandshakeResolution;
      clientId?: string;
    }
  | {
      kind: "host-step";
      hostStep: ArcHostStep;
      /** Effects already queued at the start of this dispatch turn. */
      drain?: Set<HostModuleEffect>;
      scope?: FrontierWorkScope;
      step: number;
      openedBy?: LapOpener;
      submissionId?: string;
    }
  | {
      kind: "task-results";
      arcRunId: ArcRunId;
      stage: "trigger" | "action";
      scope?: FrontierWorkScope;
      frontier: RunFrontier;
      tasks: readonly Task[];
      results: TaskResult[];
      step: number;
      openedBy?: LapOpener;
      submissionId?: string;
    }
  | { kind: "module-effects"; arcRunId: ArcRunId }
  | {
      kind: "connector-outbound";
      message: OutboundMessage;
      scope?: FrontierWorkScope;
    };

type QueueRouteCommand =
  | { kind: "continue" }
  | { kind: "enqueue"; events: QueueEvent[] }
  | { kind: "schedule"; arcRunId: ArcRunId; events: QueueEvent[] }
  | { kind: "handshake-receipt"; receipt: HandshakeReceipt };

type QueueRouteCommands = QueueRouteCommand | QueueRouteCommand[];

/** Only a pass offers the same submission to the next admitter. */
export type InboundDecision =
  | { kind: "pass" }
  | { kind: "rejected"; reason: string; details?: Record<string, unknown> }
  | { kind: "handled"; commands?: QueueRouteCommands };

type InboundAdmitter = (
  message: InboundMessage,
  submissionId: string,
  signal: AbortSignal,
) => Promise<InboundDecision>;

/** What put a run's work on its lane, opening the lap. */
type LapOpener = "activation" | "resume" | "continuation";

/** The yield point that closed a lap. */
type LapYieldReason =
  | "awaiting-input"
  | "preempted"
  | "parked"
  | "fanned-out"
  | "terminated";

/** Bookkeeping for the lap a drain currently has open, if any. */
type LapState = {
  arcRunId?: ArcRunId;
  scope?: FrontierWorkScope;
  taskResultCount: number;
};

type QueueDrainResult =
  | { kind: "handshake-receipt"; receipt: HandshakeReceipt }
  | { kind: "drained" };

class RoutineBackendUnavailableError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "RoutineBackendUnavailableError";
  }
}

function isRoutineBackendUnavailableError(
  error: unknown,
): error is RoutineBackendUnavailableError {
  return error instanceof RoutineBackendUnavailableError;
}

/**
 * One node in the outbound handler tree. `exact` keys are concrete situation
 * field values; `wildcard` exists when a registration used `"*"` at this
 * dimension. Leaf nodes carry the handler set.
 */
type OutboundHandlerNode = {
  exact: Map<string, OutboundHandlerNode>;
  wildcard?: OutboundHandlerNode;
  handlers?: Set<OutboundMessageHandler>;
};

type ProviderPark = {
  control: Extract<
    ExecutionControlState,
    { status: "capacity-limited" | "transport-lost" }
  >;
  routine: RoutineState;
  owned?: OwnedRoutine;
  emitEvent: () => void;
};

type OwnedRoutine = {
  scope: FrontierWorkScope;
  routine: RoutineState;
  selected: ResolvedWorker;
  node: NodeInfo;
  active: boolean;
  invocation?: Promise<void>;
  disposal?: Promise<void>;
  skipped?: Promise<TaskResult>;
  controlBeforeSuspension?: ExecutionControlState;
  pauseOrigin?: PausedRoutineOrigin;
  providerPark?: ProviderPark;
  // A pause at the pre-run checkpoint leaves the last worker report unchanged.
  lastWorkerSuspension?: RoutineReport["suspension"];
};

type ActionSlot = {
  task: Task;
  context: RoutineContext;
  contextKey: string;
  node: NodeInfo;
  selected: ResolvedWorker;
  result?: TaskResult;
};

type FrontierWorkScope = {
  arcRunId: ArcRunId;
  stage: "trigger" | "action";
  reactivationCount?: number;
  submissionId?: string;
  frontierId: string;
  event?: Extract<QueueEvent, { kind: "host-step" }>;
  superseded: boolean;
  routines: Map<string, OwnedRoutine>;
  invalidatedAskIds: Set<string>;
  cleanup: Promise<void>;
  release?: Promise<readonly unknown[]>;
  released: boolean;
  dispatched: boolean;
  /** In-memory task positions survive a live park until the combined report. */
  slots?: ActionSlot[];
  parking?: boolean;
  /** Stop worker activity while the selected disposition advances this frontier. */
  dispositionSelected?: boolean;
};

type AskResolverCommon = {
  arcRunId: ArcRunId;
  routineId: string;
  /** Outbound message the ask was dispatched with, read by `listAsks`. */
  outbound: OutboundMessage;
  role: string;
  audience: InboundAudience;
  isOwnerLive: () => boolean;
  scope?: FrontierWorkScope;
  reject: (error: Error) => void;
  release: () => void;
};

type AskResolverEntry =
  | ({
      cause: typeof PERMISSION_ASK_CAUSE;
      resolve: (verdict: PermissionVerdict) => void;
    } & AskResolverCommon)
  | ({
      cause: "question";
      resolve: (answer: InboundMessage) => void;
    } & AskResolverCommon);

type RoutineEffectScope = {
  effects: RoutineEffects;
  dispose(): void;
};

type PausedRoutineContinuation = {
  scope?: FrontierWorkScope;
  routineId: string;
  arcRunId: ArcRunId;
  stage: "trigger" | "action";
  frontier: RunFrontier;
  tasks: readonly Task[];
  completedResults: TaskResult[];
  pausedTaskIndex: number;
  selected: ResolvedWorker;
  step: number;
  submissionId?: string;
  contextKey: string;
};

/**
 * Internal worker hub for Arc-derived role work.
 *
 * The hub owns message routing, Arc host begin/advance ordering for
 * triggering and actioning, worker-slot routing, routine
 * persistence, and connector-owned outbound handler dispatch.
 *
 * A **lap** is one continued execution of a run by the hub. It opens for an
 * activation step, a resume, or the run's own re-queued remainder, and the hub
 * then owns the run exclusively, walking the host and dispatching workers, until a yield
 * point: the frontier rests with nothing left to dispatch, the drain depth
 * bound preempts, a routine parks, the trigger stage fans out, or the run
 * terminates. An in-flight routine keeps the lap open, even while its worker
 * is blocked on a user's answer to an ask (the answer resolves the waiting
 * routine directly, off the run's lane). Active-run attachment is also off-lane
 * and opens no lap. Ownership defines the boundary, not activity. Runs execute one lap at a time, FIFO, on a per-run serializer
 * lane. `worker_hub.lap.*` events bracket each lap, with `openedBy` on the
 * start and `yieldReason` on the finish.
 */
export class WorkerHubService {
  readonly #arcHost: ArcHostService;
  readonly #inboundAdmitters: readonly InboundAdmitter[];
  readonly #triggerDeadlines = new Map<ArcRunId, TriggerDeadline>();
  readonly #workScopes = new Map<ArcRunId, FrontierWorkScope>();
  readonly #scopeReleases = new Set<Promise<readonly unknown[]>>();
  readonly #retiringRoutines = new Set<OwnedRoutine>();
  readonly #runDrains = new Set<Promise<unknown>>();
  /** Bounded by registered worker instances; cleared at stop. */
  readonly #workerContexts = new Map<Worker, KeyedSerializer<string>>();
  readonly #taskInvocations = new Set<Promise<void>>();
  readonly #moduleSignals = new WeakSet<AbortSignal>();
  readonly #moduleEffects = new Map<
    ArcRunId,
    {
      effect: HostModuleEffect;
      signal: AbortSignal;
      attemptedFrontierId?: string;
    }[]
  >();
  readonly #laps = new Map<ArcRunId, LapState>();
  readonly #commandControllers = new Set<AbortController>();
  readonly #unusableWorkers = new Set<Worker>();
  readonly #runWrites = new Map<ArcRunId, Set<Promise<void>>>();
  readonly #runRemovals = new Map<ArcRunId, Promise<RemoveRunResult>>();
  readonly #removalRetries = new Map<
    ArcRunId,
    { delayMs: number; cancel: () => void }
  >();
  readonly #routineStore: WorkerHubStore;
  readonly #workEvents: WorkEventService;
  readonly #routineDiagnosticsStore: RoutineDiagnosticsStore;
  readonly #logger: ArcadeLogger;
  readonly #runSerializer = new KeyedSerializer<string>();
  readonly #handshakeResolutions = new KeyedSerializer<string>();
  readonly #controlMutations = new KeyedSerializer<ArcRunId>();
  readonly #workerRegistry: WorkerRegistry;
  readonly #routineWorkers = new Map<
    string,
    { selected: ResolvedWorker; contextKey: string }
  >();
  #lifecycle: Lifecycle = "registering";
  #startupPromise?: Promise<void>;
  #stopPromise?: Promise<void>;
  /**
   * Three-level lookup tree for outbound handler dispatch: role → audience →
   * cause. Each level has an `exact` map keyed by the literal value and an
   * optional `wildcard` child for registrations whose situation field is
   * `"*"`. Match recursion visits both branches at every level, so an
   * incoming outbound fires every registered handler whose situation
   * matches under exact-or-wildcard semantics on each dimension.
   */
  readonly #outboundRoot: OutboundHandlerNode = { exact: new Map() };
  readonly #askResolvers = new Map<string, AskResolverEntry>();
  readonly #pausedContinuations = new Map<
    ArcRunId,
    PausedRoutineContinuation
  >();
  /**
   * Open submission lifecycle channels keyed by `submissionId`, each with a
   * count of outstanding decision units. A staged handshake owns one unit. The
   * channel stays open across handshake rounds and closes when `pending`
   * reaches zero. In-memory and short-lived — an entry exists only while a
   * submission is unresolved.
   */
  readonly #submissions = new Map<string, SubmissionState>();
  /** Private branch correlation used to settle one handshake hold. */
  readonly #handshakeSubmissions = new Map<string, HandshakeSubmission>();
  readonly #submissionQueue: { maxEvents: number; maxBytes: number };
  readonly #capacityRetry: ResolvedCapacityRetry;
  /**
   * Pending automatic capacity-resume per run. `attempts` counts consecutive
   * auto-resumes (reset by a manual resume, cleared on success); `cancel` stops
   * the in-flight timer. In-memory only, matching the same-process nature of the
   * stored continuation a capacity resume depends on.
   */
  readonly #capacityRetries = new Map<
    ArcRunId,
    { attempts: number; cancel: () => void; nextAttemptAt?: string }
  >();
  /**
   * Process-local causes of host and hub parks: `internal-error`,
   * `uncaught-interruption`, and `hub-restarted`. Admitting a resume clears the
   * first two and records the run as run since start.
   */
  readonly #lapFailures = new Map<
    ArcRunId,
    { message: string; failedAt: string; announced?: boolean }
  >();
  readonly #uncaughtInterruptions = new Map<
    ArcRunId,
    { id: string; reason: string }
  >();
  /** Generations already open when this hub took its startup snapshot. */
  readonly #inheritedGenerations = new Map<ArcRunId, string>();
  #initialRunViews?: Promise<ArcRunView[]>;
  readonly #runsSinceStart = new Set<ArcRunId>();

  /** Create an unstarted worker hub bound only to hub-owned services. */
  constructor(opts: WorkerHubServiceOptions) {
    this.#arcHost = opts.arcHost;
    this.#inboundAdmitters = [
      this.#triggerProbe.bind(this),
      this.#resolveAsk.bind(this),
      ...(opts.additionalInboundAdmitters ?? []),
    ];
    this.#routineStore = opts.routineStore;
    this.#workEvents = opts.workEvents;
    this.#routineDiagnosticsStore = opts.routineDiagnosticsStore;
    this.#logger = opts.logger ?? createArcadeLogger();
    this.#workerRegistry = new WorkerRegistry({
      logger: this.#logger,
      stateStore: {
        getWorkerState: (...args) => this.#routineStore.getWorkerState(...args),
        putWorkerState: (backend, slot, role, id, key, value) =>
          this.#writeRunData(id, () =>
            this.#routineStore.putWorkerState(
              backend,
              slot,
              role,
              id,
              key,
              value,
            ),
          ),
      },
    });
    const capacityRetry = opts.capacityRetry ?? {};
    this.#capacityRetry = {
      enabled: capacityRetry.enabled ?? true,
      maxAttempts: capacityRetry.maxAttempts ?? 6,
      baseDelayMs: capacityRetry.baseDelayMs ?? 1000,
      maxDelayMs: capacityRetry.maxDelayMs ?? 60000,
      schedule: capacityRetry.schedule ?? scheduleRetryTimer,
    };
    this.#submissionQueue = {
      maxEvents: opts.submissionQueue?.maxEvents ?? 256,
      maxBytes: opts.submissionQueue?.maxBytes ?? 1024 * 1024,
    };
    registerRetentionProbe(this, () => this.#retention());
  }

  #scopeFor(
    event: Extract<QueueEvent, { kind: "host-step" }>,
  ): FrontierWorkScope {
    const step = event.hostStep;
    if (step.kind !== "action" && step.kind !== "trigger")
      throw new Error("Only executing frontiers own work scopes.");
    let scope =
      event.scope?.frontierId === step.frontier.frontierId
        ? event.scope
        : this.#workScopes.get(step.arcRunId);
    if (
      scope?.frontierId !== step.frontier.frontierId ||
      scope?.superseded ||
      scope?.released
    ) {
      if (scope) {
        this.#supersedeFrontier(scope);
        this.#forgetScope(scope);
      }
      scope = undefined;
    }
    if (!scope) {
      scope = {
        arcRunId: step.arcRunId,
        stage: step.kind,
        reactivationCount:
          step.kind === "action" ? step.reactivationCount : undefined,
        submissionId: event.submissionId,
        frontierId: step.frontier.frontierId,
        event,
        routines: new Map(),
        invalidatedAskIds: new Set(),
        cleanup: Promise.resolve(),
        released: false,
        superseded: false,
        dispatched: false,
      };
      this.#workScopes.set(scope.arcRunId, scope);
    }
    event.scope = scope;
    scope.event = event;
    return scope;
  }

  /** Payload-free ownership counts grouped by retention gate. */
  #retention(): WorkerHubRetention {
    const submissions = [...this.#submissions.values()];
    return {
      transient: {
        scopes: this.#workScopes.size,
        scopeReleases: this.#scopeReleases.size,
        routines: this.#routineWorkers.size,
        continuations: this.#pausedContinuations.size,
        submissions: this.#submissions.size,
        handshakeCorrelations: this.#handshakeSubmissions.size,
        triggerProbes: submissions.reduce(
          (count, submission) => count + submission.triggerProbeIds.size,
          0,
        ),
        triggerDeadlines: this.#triggerDeadlines.size,
        laps: this.#laps.size,
        lapFailures: this.#lapFailures.size,
        uncaughtInterruptions: this.#uncaughtInterruptions.size,
        runsSinceStart: this.#runsSinceStart.size,
        taskInvocations: this.#taskInvocations.size,
        retiringRoutines: this.#retiringRoutines.size,
        runDrains: this.#runDrains.size,
        moduleEffects: this.#moduleEffects.size,
        retries: this.#capacityRetries.size,
        asks: this.#askResolvers.size,
        submissionOperations: submissions.reduce(
          (n, state) => n + state.operations,
          0,
        ),
        queuedEventBytes: submissions.reduce(
          (n, state) =>
            n + readRetention<HotAsyncQueueRetention>(state.channel).bytes,
          0,
        ),
        answerDeliveries: submissions.filter((state) => state.answerClaimed)
          .length,
        finalizations: submissions.reduce(
          (n, state) => n + state.finalizations,
          0,
        ),
        runSerializations: readRetention<KeyedSerializerRetention>(
          this.#runSerializer,
        ).keys,
        handshakeResolutions: readRetention<KeyedSerializerRetention>(
          this.#handshakeResolutions,
        ).keys,
        controlMutations: readRetention<KeyedSerializerRetention>(
          this.#controlMutations,
        ).keys,
        workerContextSerializations: [...this.#workerContexts.values()].reduce(
          (n, contexts) =>
            n + readRetention<KeyedSerializerRetention>(contexts).keys,
          0,
        ),
      },
      registrations: {
        outboundNodes: countOutboundNodes(this.#outboundRoot),
        unusableWorkers: this.#unusableWorkers.size,
      },
      caches: {},
    };
  }

  #forgetScope(scope: FrontierWorkScope): void {
    scope.released = true;
    if (this.#workScopes.get(scope.arcRunId) === scope)
      this.#workScopes.delete(scope.arcRunId);
    scope.routines.clear();
    scope.event = undefined;
    scope.cleanup = Promise.resolve();
  }

  /** Completion and failure both relinquish the host session after fencing queued work. */
  #releaseScope(scope: FrontierWorkScope): Promise<readonly unknown[]> {
    if (scope.release) return scope.release;
    if (scope.released) return Promise.resolve([]);
    scope.released = true;
    const release = (async () => {
      this.#moduleEffects.delete(scope.arcRunId);
      this.#clearCapacityRetry(scope.arcRunId);
      const continuation = this.#pausedContinuations.get(scope.arcRunId);
      if (continuation?.scope === scope)
        this.#pausedContinuations.delete(scope.arcRunId);
      this.#publishAskInvalidation(scope, this.#rejectScopeAsks(scope));
      for (const owned of scope.routines.values()) {
        void this.#disposeOwnedRoutine(owned);
      }
      const results = await Promise.allSettled([
        scope.stage === "trigger"
          ? this.#arcHost.releaseTrigger(scope.arcRunId)
          : this.#arcHost.releaseAction(scope.arcRunId, scope.frontierId),
        ...[...scope.routines.values()].map((owned) =>
          this.#clearSupersededControl(owned),
        ),
      ]);
      this.#forgetScope(scope);
      const errors = results.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
      );
      for (const error of errors)
        this.#logger.info("worker_hub.action.release_failed", {
          arcRunId: scope.arcRunId,
          message: String(error),
        });
      return errors;
    })();
    scope.release = release;
    this.#scopeReleases.add(release);
    const settled = () => this.#scopeReleases.delete(release);
    void release.then(settled, settled);
    return release;
  }

  #retireAcceptedResults(
    scope: FrontierWorkScope | undefined,
    results: readonly TaskResult[],
  ): void {
    if (!scope) return;
    for (const result of results) {
      if (result.status !== "finished") continue;
      const owned = scope.routines.get(result.routineId);
      if (!owned) continue;
      scope.routines.delete(result.routineId);
      void this.#disposeOwnedRoutine(owned);
    }
  }

  #supersedeFrontier(
    scope: FrontierWorkScope,
    deferPublication = false,
  ): string[] {
    if (scope.released || scope.superseded) return [];
    scope.superseded = true;
    const askIds = this.#rejectScopeAsks(scope);
    this.#clearCapacityRetry(scope.arcRunId);
    const continuation = this.#pausedContinuations.get(scope.arcRunId);
    if (continuation?.frontier.frontierId === scope.frontierId)
      this.#pausedContinuations.delete(scope.arcRunId);
    if (!deferPublication) this.#publishAskInvalidation(scope, askIds);
    scope.cleanup = Promise.allSettled(
      [...scope.routines.values()].map(async (owned) => {
        const results = await Promise.allSettled([
          this.#disposeOwnedRoutine(owned),
          this.#clearSupersededControl(owned),
        ]);
        const failures = results.filter(
          (result): result is PromiseRejectedResult =>
            result.status === "rejected",
        );
        try {
          if (failures.length)
            throw new AggregateError(
              failures.map((result) => result.reason),
              "Routine cleanup failed.",
            );
        } finally {
          if (!owned.active && owned.routine.status !== "skipped")
            await this.#skipSupersededRoutine(owned);
        }
      }),
    ).then((results) => {
      const failures = results.filter(
        (result): result is PromiseRejectedResult =>
          result.status === "rejected",
      );
      if (failures.length)
        throw new AggregateError(
          failures.map((result) => result.reason),
          "Superseded routine cleanup failed.",
        );
    });
    void scope.cleanup.catch((error: unknown) =>
      this.#logger.info("worker_hub.interruption.cleanup_failed", {
        arcRunId: scope.arcRunId,
        message: String(error),
      }),
    );
    return askIds;
  }

  #rejectScopeAsks(scope: FrontierWorkScope): string[] {
    const askIds: string[] = [];
    for (const [askId, entry] of this.#askResolvers) {
      if (entry.scope !== scope) continue;
      this.#askResolvers.delete(askId);
      askIds.push(askId);
      entry.release();
      entry.reject(new Error(scopeCancellationMessage(scope)));
    }
    return askIds;
  }

  #publishAskInvalidation(
    scope: FrontierWorkScope,
    askIds: readonly string[],
  ): void {
    const exact = askIds.filter((id) => !scope.invalidatedAskIds.has(id));
    for (const id of exact) scope.invalidatedAskIds.add(id);
    if (!exact.length) return;
    this.#workEvents.publish({
      kind: "asks:invalidated",
      arcRunId: scope.arcRunId,
      askIds: exact,
    });
  }

  #disposeOwnedRoutine(owned: OwnedRoutine): Promise<void> {
    if (owned.disposal) return owned.disposal;
    this.#retiringRoutines.add(owned);
    owned.disposal = this.#submissionOperation(
      owned.scope.stage === "trigger" ? owned.scope.submissionId : undefined,
      async () => {
        if (owned.invocation) await owned.invocation;
        try {
          await owned.selected.worker.disposeRoutine({
            arcRunId: owned.routine.arcRunId,
            routineId: owned.routine.id,
          });
        } catch (error) {
          this.#unusableWorkers.add(owned.selected.worker);
          throw error;
        } finally {
          this.#routineWorkers.delete(owned.routine.id);
          const continuation = this.#pausedContinuations.get(
            owned.routine.arcRunId,
          );
          if (continuation?.routineId === owned.routine.id)
            this.#pausedContinuations.delete(owned.routine.arcRunId);
        }
      },
    );
    void owned.disposal.then(
      () => this.#retiringRoutines.delete(owned),
      (error: unknown) => {
        this.#retiringRoutines.delete(owned);
        this.#logger.info("worker_hub.routine.disposal_failed", {
          arcRunId: owned.routine.arcRunId,
          routineId: owned.routine.id,
          message: String(error),
        });
      },
    );
    return owned.disposal;
  }

  #clearSupersededControl(owned: OwnedRoutine): Promise<void> {
    return this.#controlMutations.run(owned.routine.arcRunId, () =>
      this.#clearSupersededControlUnderMutation(owned),
    );
  }

  async #clearSupersededControlUnderMutation(
    owned: OwnedRoutine,
  ): Promise<void> {
    if (!scopeCancelled(owned.scope)) return;
    const control = await this.#executionControlFor(owned.routine.arcRunId);
    const ownerId =
      control.status === "paused"
        ? control.pausedRoutineId
        : parkedRoutineId(control);
    if (ownerId !== owned.routine.id) return;
    const prior = owned.controlBeforeSuspension;
    const manualPause =
      prior?.status === "paused" ||
      prior?.status === "pauseRequested" ||
      (control.status === "paused" && control.requestedAt !== undefined);
    const now = new Date().toISOString();
    await this.#routineStore.putExecutionControl(
      manualPause
        ? {
            arcRunId: owned.routine.arcRunId,
            status: "paused",
            requestedAt:
              prior &&
              (prior.status === "paused" || prior.status === "pauseRequested")
                ? prior.requestedAt
                : control.status === "paused"
                  ? control.requestedAt
                  : undefined,
            pausedAt: now,
            updatedAt: now,
          }
        : {
            arcRunId: owned.routine.arcRunId,
            status: "running",
            updatedAt: now,
          },
    );
  }

  #skipSupersededRoutine(owned: OwnedRoutine): Promise<TaskResult> {
    return (owned.skipped ??= this.#skipRoutine(
      owned.routine,
      owned.node,
      owned.scope.superseded ? "run-interrupted" : "execution-released",
      scopeCancellationMessage(owned.scope),
      owned.selected.backend,
    ));
  }

  #withWorkerContext<T>(
    worker: Worker,
    arcRunId: ArcRunId,
    contextKey: string,
    invoke: () => Promise<T>,
  ): Promise<T> {
    const key = JSON.stringify([arcRunId, contextKey]);
    let contexts = this.#workerContexts.get(worker);
    if (!contexts) {
      contexts = new KeyedSerializer<string>();
      this.#workerContexts.set(worker, contexts);
    }
    return contexts.run(key, invoke);
  }

  /**
   * @internal Execute trusted module work on its role worker and return the
   * process result.
   *
   * Cancellation rejects promptly; the context remains held through backend cleanup.
   * The module must separately enqueue any effect that advances Arc.
   */
  async dispatchModuleWork(
    arcRunId: ArcRunId,
    work: HostModuleWork,
    signal: AbortSignal,
  ): Promise<CommandResult> {
    this.#assertStarted();
    signal.throwIfAborted();
    assertHostModuleWork(work);
    const detached = structuredClone(work);
    const context = this.#arcHost.getModuleWorkContext(
      arcRunId,
      detached.hostCallId,
      detached.role,
      detached.contextKey,
      signal,
    );
    const selected = this.#workerRegistry.selectRole(detached.role);
    const worker = selected.worker;
    if (!worker.command)
      throw new Error("Selected worker does not support commands.");
    if (this.#unusableWorkers.has(worker))
      throw new Error("Selected worker is unusable.");
    const executionId = `command:${randomUUID()}`;
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal.addEventListener("abort", abort, { once: true });
    this.#commandControllers.add(controller);
    // Enqueue synchronously: asynchronous preparation must not reorder this ticket.
    const pending = this.#withWorkerContext(
      worker,
      arcRunId,
      detached.contextKey,
      async () => {
        this.#assertStarted();
        controller.signal.throwIfAborted();
        if (this.#unusableWorkers.has(worker))
          throw new Error("Selected worker is unusable.");
        await mkdir(context.workspacePath, { recursive: true });
        controller.signal.throwIfAborted();
        let result: CommandResult;
        try {
          result = await worker.command!({
            ...detached,
            arcRunId,
            workspacePath: context.workspacePath,
            workspaceBundle: context.workspaceBundle,
            signal: controller.signal,
          });
        } catch {
          // Backend exception messages may include command arguments or output.
          throw new Error("Worker command failed.");
        }
        controller.signal.throwIfAborted();
        assertCommandResult(result);
        return structuredClone(result);
      },
    );
    const logOutcome = (outcome: "completed" | "failed") => {
      this.#logger.debug("worker_hub.command.finished", {
        executionId,
        arcRunId,
        role: detached.role,
        backend: selected.backend,
        outcome,
      });
    };
    const cleanup = pending
      .then(
        () => logOutcome("completed"),
        () => logOutcome("failed"),
      )
      .finally(() => {
        signal.removeEventListener("abort", abort);
        this.#commandControllers.delete(controller);
      });
    this.#trackTaskInvocation(cleanup);
    // This race is outside the serializer: cancellation does not release a running command.
    return new Promise<CommandResult>((resolve, reject) => {
      const cancelled = () => reject(new Error("Worker command cancelled."));
      controller.signal.addEventListener("abort", cancelled, { once: true });
      if (controller.signal.aborted) cancelled();
      pending
        .then(resolve, reject)
        .finally(() =>
          controller.signal.removeEventListener("abort", cancelled),
        );
    });
  }

  /** @internal Host modules enqueue outcomes here; the hub drives their advancement. */
  enqueueModuleEffect(
    arcRunId: ArcRunId,
    effect: HostModuleEffect,
    signal: AbortSignal,
  ): void {
    if (
      signal.aborted ||
      this.#lifecycle === "stopping" ||
      this.#lifecycle === "stopped"
    )
      return;
    assertModuleEffect(effect);
    const pending = this.#moduleEffects.get(arcRunId) ?? [];
    pending.push({
      effect: structuredClone(effect),
      signal,
    });
    this.#moduleEffects.set(arcRunId, pending);
    if (!this.#moduleSignals.has(signal)) {
      this.#moduleSignals.add(signal);
      signal.addEventListener(
        "abort",
        () => {
          const remaining = this.#moduleEffects
            .get(arcRunId)
            ?.filter((item) => !item.signal.aborted);
          if (remaining?.length) this.#moduleEffects.set(arcRunId, remaining);
          else this.#moduleEffects.delete(arcRunId);
        },
        { once: true },
      );
    }
    if (this.#workScopes.has(arcRunId))
      this.#scheduleRun(arcRunId, [{ kind: "module-effects", arcRunId }]);
  }

  async #routeModuleEffects(
    arcRunId: ArcRunId,
    lap: LapState,
    drain?: Set<HostModuleEffect>,
  ): Promise<QueueRouteCommands> {
    const scope = this.#workScopes.get(arcRunId);
    const prior = scope?.event;
    const step = prior?.hostStep;
    if (
      !scope ||
      scope.released ||
      !prior ||
      !step ||
      (step.kind !== "action" && step.kind !== "trigger")
    )
      return { kind: "continue" };
    if ((await this.#executionControlFor(arcRunId)).status !== "running")
      return { kind: "continue" };
    const pending = this.#moduleEffects.get(arcRunId);
    if (!pending) return { kind: "continue" };
    let index = 0;
    while (index < pending.length) {
      const { signal, effect, attemptedFrontierId } = pending[index]!;
      const decision = signal.aborted
        ? "discard"
        : step.kind === "trigger"
          ? "admit"
          : this.#arcHost.actionEffectDecision(arcRunId, effect);
      if (decision === "discard") {
        pending.splice(index, 1);
        continue;
      }
      if (
        decision === "admit" &&
        (!drain || drain.has(effect)) &&
        attemptedFrontierId !== step.frontier.frontierId &&
        !(
          step.kind === "action" &&
          scope.dispatched &&
          effect.hostCallOutcome.kind === "resolution"
        )
      )
        break;
      index++;
    }
    if (!pending.length) this.#moduleEffects.delete(arcRunId);
    if (index === pending.length) return { kind: "continue" };
    const delivery = pending.splice(index, 1)[0]!;
    if (delivery.signal.aborted) return { kind: "continue" };
    const invalidated =
      delivery.effect.hostCallOutcome.kind !== "resolution"
        ? this.#supersedeFrontier(scope, true)
        : [];
    try {
      if (step.kind === "action") {
        const next = await this.#arcHost.advanceAction(
          arcRunId,
          step.frontier.frontierId,
          delivery.effect,
        );
        if (
          next.kind === "action" &&
          next.frontier.frontierId === step.frontier.frontierId
        ) {
          delivery.attemptedFrontierId = step.frontier.frontierId;
          pending.splice(index, 0, delivery);
          if (drain) return { kind: "enqueue", events: [prior] };
          if (!scope.superseded)
            return {
              kind: "enqueue",
              events: [{ kind: "module-effects", arcRunId }],
            };
        }
        return {
          kind: "enqueue",
          events: [
            {
              ...prior,
              drain,
              scope: undefined,
              hostStep: next,
              step: prior.step + 1,
            },
          ],
        };
      }
      const inbound =
        prior.submissionId &&
        this.#submissions.get(prior.submissionId)?.inbound;
      if (!inbound) return { kind: "continue" };
      if (!this.#claimTriggerAdvance(arcRunId, step.frontier.frontierId))
        return { kind: "continue" };
      const steps = await this.#arcHost.advanceTrigger(
        arcRunId,
        delivery.effect,
      );
      const only = steps.length === 1 ? steps[0] : undefined;
      if (only?.kind === "trigger") {
        this.#watchTrigger(only, prior.submissionId);
        if (!this.#ownsTriggerProbe(prior.submissionId, arcRunId))
          return { kind: "continue" };
        if (
          only.frontier.frontierId === step.frontier.frontierId &&
          !scope.superseded
        ) {
          prior.hostStep = only;
          delivery.attemptedFrontierId = step.frontier.frontierId;
          pending.splice(index, 0, delivery);
          return {
            kind: "enqueue",
            events: [{ kind: "module-effects", arcRunId }],
          };
        }
        return {
          kind: "enqueue",
          events: [
            {
              ...prior,
              scope: undefined,
              hostStep: only,
              step: prior.step + 1,
            },
          ],
        };
      }
      this.#unwatchTrigger(arcRunId);
      this.#supersedeFrontier(scope);
      this.#forgetScope(scope);
      const submission =
        prior.submissionId && this.#submissions.get(prior.submissionId);
      if (submission && submission.triggerProbeIds.delete(arcRunId))
        submission.pending = Math.max(0, submission.pending - 1);
      this.#finishLap(lap, "activated", "fanned-out");
      return this.#dispatchForkSteps(steps, inbound, prior.submissionId);
    } finally {
      this.#publishAskInvalidation(scope, invalidated);
    }
  }

  /** Register one trusted backend implementation before startup begins. */
  addBackend(name: BackendName, backend: Backend): void {
    if (this.#lifecycle !== "registering") {
      throw new Error(
        `Cannot register backend ${JSON.stringify(name)} while worker hub is ${this.#lifecycle}.`,
      );
    }
    this.#workerRegistry.addBackend(name, backend);
  }

  /** Create workers, recover committed removals, and announce restored restart parks. */
  start(options: WorkerHubStartOptions = {}): Promise<void> {
    if (this.#lifecycle !== "registering") {
      throw new Error(`Worker hub cannot start while ${this.#lifecycle}.`);
    }
    this.#lifecycle = "starting";

    let startup: Promise<void>;
    try {
      startup = this.#workerRegistry.start(options.workers ?? {});
    } catch (error) {
      this.#lifecycle = "failed";
      throw error;
    }
    // The host captures its live generations synchronously, before this hub admits work.
    const initialRunViews = this.#arcHost
      .listRunViews({ frozen: "all" })
      .then((runs) => {
        if (this.#lifecycle !== "starting" && this.#lifecycle !== "started")
          return runs;
        for (const run of runs) {
          if (
            run.stage === "actioning" &&
            run.lifecycle === "active" &&
            run.generation
          )
            this.#inheritedGenerations.set(run.arcRunId, run.generation);
        }
        return runs;
      })
      .finally(() => {
        this.#initialRunViews = undefined;
      });
    this.#initialRunViews = initialRunViews;
    if (this.#workerRegistry.started) this.#lifecycle = "started";
    this.#startupPromise = Promise.all([startup, initialRunViews])
      .then(async ([, runs]) => {
        if (this.#lifecycle === "stopping" || this.#lifecycle === "stopped")
          return;
        this.#lifecycle = "started";
        for (const run of runs) {
          if (this.#lifecycle !== "started") return;
          if (run.stage !== "actioning") continue;
          if (run.frozen) await this.#recoverRemoval(run.arcRunId);
          else if (run.lifecycle === "active")
            this.#emitParkedControl(
              {
                kind: "control:parked",
                arcRunId: run.arcRunId,
                status: "hub-restarted",
              },
              () => !this.#runsSinceStart.has(run.arcRunId),
            );
        }
      })
      .catch(async (error: unknown) => {
        if (this.#lifecycle !== "stopping" && this.#lifecycle !== "stopped")
          this.#lifecycle = "failed";
        // A failed scan can race a worker factory. Let construction publish
        // its workers or finish its own rollback before stopping the registry.
        await Promise.allSettled([startup]);
        if (this.#workerRegistry.started) {
          try {
            await this.#workerRegistry.stop();
          } catch {
            // The registry logs individual stop failures. Preserve the startup error.
          }
        }
        throw error;
      });
    return this.#startupPromise;
  }

  /** Stop every created worker in reverse order and aggregate cleanup failures. */
  stop(): Promise<void> {
    if (this.#stopPromise) return this.#stopPromise;
    this.#lifecycle = "stopping";
    for (const controller of this.#commandControllers) controller.abort();
    for (const retry of this.#removalRetries.values()) retry.cancel();
    this.#removalRetries.clear();
    this.#stopPromise = this.#stopAllWorkers();
    return this.#stopPromise;
  }

  async #stopAllWorkers(): Promise<void> {
    // Keep cleanup already in flight even if it settles during the startup wait.
    const releases = new Set(this.#scopeReleases);
    try {
      await this.#startupPromise;
    } catch {
      /* Startup has already attempted worker rollback. */
    }
    const submissions = [...this.#submissions.entries()].map(([id, state]) => {
      this.#cancelSubmission(id);
      return state.finished;
    });
    this.#moduleEffects.clear();
    for (const retry of this.#capacityRetries.values()) retry.cancel();
    this.#capacityRetries.clear();
    this.#rejectAllAsks(
      new Error("Worker hub stopped before the ask resolved."),
    );
    for (const scope of this.#workScopes.values())
      releases.add(this.#releaseScope(scope));
    // Capture cleanup promises before asynchronous shutdown can settle and
    // remove their owners from the live bookkeeping set.
    const disposals = [...this.#retiringRoutines].map(
      (owned) => owned.disposal,
    );
    const errors: unknown[] = [];
    try {
      try {
        await this.#workerRegistry.stop();
      } catch (error) {
        errors.push(error);
      }
      for (const result of await Promise.allSettled(releases))
        if (result.status === "rejected") errors.push(result.reason);
        else errors.push(...result.value);
      while (this.#taskInvocations.size || this.#runDrains.size)
        await Promise.allSettled([
          ...this.#taskInvocations,
          ...this.#runDrains,
        ]);
      for (const result of await Promise.allSettled([...disposals]))
        if (result.status === "rejected") errors.push(result.reason);
      await Promise.all(submissions);
      for (const result of await Promise.allSettled(this.#runRemovals.values()))
        if (result.status === "rejected") errors.push(result.reason);
    } finally {
      this.#workScopes.clear();
      this.#pausedContinuations.clear();
      this.#routineWorkers.clear();
      this.#laps.clear();
      this.#lapFailures.clear();
      this.#runsSinceStart.clear();
      this.#inheritedGenerations.clear();
      this.#uncaughtInterruptions.clear();
      this.#workerContexts.clear();
      this.#outboundRoot.exact.clear();
      delete this.#outboundRoot.wildcard;
      delete this.#outboundRoot.handlers;
      this.#lifecycle = "stopped";
    }
    if (errors.length)
      throw new AggregateError(errors, "Worker hub cleanup failed.");
  }

  /**
   * Read the connector-supplied owner of a visible run.
   */
  async getRunOwnerPrincipal(arcRunId: string): Promise<string | undefined> {
    this.#assertStarted();
    const view = await this.#arcHost.getRunView(arcRunId);
    return view?.ownerPrincipal;
  }

  /**
   * Submit an inbound connector message; returns its lifecycle event stream.
   *
   * Routing runs asynchronously on internal drains, so the channel is returned
   * immediately and matched arcs are activated, gated, or rejected whether or not
   * the caller consumes it. The channel emits branch decisions and per-routine
   * trigger failures, and closes once nothing is outstanding. A
   * `handshake-required` keeps it open until resolved (via `handshake`), whose
   * follow-on events land on the same channel. A reported trigger failure emits
   * `failed` for each failed routine and settles only its probe. Infrastructure
   * and internal consistency exceptions fail the channel on initial or resumed
   * execution. See `InboundLifecycleEvent` for per-event semantics and ordering.
   */
  submitInbound(
    message: InboundMessage,
    options: {
      signal?: AbortSignal;
      arcRefs?: readonly ArcRef[];
    } = {},
  ): AsyncIterable<InboundLifecycleEvent> {
    this.#assertStarted();
    this.#logger.info("worker_hub.inbound.received", {
      domain: "messaging",
      arcRunId: message.arcRunId,
      audience: message.audience?.name,
    });
    const submissionId = `submission:${randomUUID()}`;
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const channel = new HotAsyncQueue<InboundLifecycleEvent>({
      maxItems: this.#submissionQueue.maxEvents,
      maxBytes: this.#submissionQueue.maxBytes,
      sizeOf: (event) => Buffer.byteLength(JSON.stringify(event), "utf8"),
      onOverflow: (error) =>
        this.#failSubmissionChannel(submissionId, submission, error),
    });
    const submission: SubmissionState = {
      channel,
      pending: 0,
      triggerProbeIds: new Set(),
      inbound: message,
      arcRefs: options.arcRefs === undefined ? undefined : [...options.arcRefs],
      controller: new AbortController(),
      operations: 0,
      finalizations: 0,
      answerClaimed: false,
      finished,
      finish,
    };
    this.#submissions.set(submissionId, submission);
    const signal = options.signal;
    if (signal) {
      const abort = () => this.#cancelSubmission(submissionId);
      signal.addEventListener("abort", abort, { once: true });
      submission.removeAbortListener = () =>
        signal.removeEventListener("abort", abort);
      if (signal.aborted) abort();
    }
    // Return the channel now and run the drain asynchronously, so matched arcs
    // are scheduled whether or not the channel is consumed. The channel stays
    // open across handshake rounds and closes when nothing is outstanding (see
    // `#dispatchForkSteps` / `#routeConnectorHandshakeEvent`).
    void this.#submissionOperation(submissionId, async () => {
      if (submission.controller.signal.aborted) return;
      await this.#drainQueue(
        [{ kind: "connector-inbound", message, submissionId }],
        "submit",
      );
    }).catch(() => {});
    return this.#submissionEvents(channel, finished);
  }

  // Keep the returned stream outside the admission payload scope.
  #submissionEvents(
    events: AsyncIterable<InboundLifecycleEvent>,
    finished: Promise<void>,
  ): AsyncIterable<InboundLifecycleEvent> {
    return {
      [Symbol.asyncIterator]() {
        const iterator = events[Symbol.asyncIterator]();
        return {
          async next() {
            try {
              const next = await iterator.next();
              if (next.done) await finished;
              return next;
            } catch (error) {
              // A failed queue can discard payloads immediately; consumers
              // observe failure only after submission-owned cleanup settles.
              await finished;
              throw error;
            }
          },
        };
      },
    };
  }

  async #submissionOperation<T>(
    submissionId: string | undefined,
    operation: () => Promise<T>,
  ): Promise<T> {
    const submission = submissionId
      ? this.#submissions.get(submissionId)
      : undefined;
    if (submission) submission.operations++;
    try {
      // Admission starts after the stream is returned, permitting cancellation
      // before a synchronous ask/activation claim.
      return await Promise.resolve().then(operation);
    } catch (error) {
      if (submission && submissionId)
        this.#failSubmissionChannel(submissionId, submission, error);
      throw error;
    } finally {
      if (submission) submission.operations--;
      this.#closeSubmissionIfIdle(submissionId);
    }
  }

  #cancelSubmission(id: string): void {
    const state = this.#submissions.get(id);
    if (state) this.#releaseSubmission(id, state);
  }

  #submissionChannel(
    submissionId: string | undefined,
  ): HotAsyncQueue<InboundLifecycleEvent> | undefined {
    const state =
      submissionId === undefined
        ? undefined
        : this.#submissions.get(submissionId);
    return state?.failure === undefined ? state?.channel : undefined;
  }

  /** Push a `handshake-required` event and correlate the handshake to its channel. */
  #pushHandshakeRequired(
    submissionId: string | undefined,
    step: Extract<ArcHostStep, { kind: "handshake" }>,
  ): void {
    if (submissionId === undefined) return;
    const state = this.#submissions.get(submissionId);
    if (!state || this.#handshakeSubmissions.has(step.handshakeId)) return;
    const expiresAt = Date.now() + HANDSHAKE_TIMEOUT_MS;
    const timer = setTimeout(() => {
      void this.#retireHandshake(step.handshakeId, correlation, "expired");
    }, HANDSHAKE_TIMEOUT_MS);
    timer.unref?.();
    const correlation: HandshakeSubmission = {
      submissionId,
      arcRef: step.arcRef,
      arcRunId: step.arcRunId,
      expiresAt,
      timer,
    };
    this.#handshakeSubmissions.set(step.handshakeId, correlation);
    state.pending += 1;
    const { arcDescription } = step;
    state.channel.push({
      kind: "handshake-required",
      arcRunId: step.arcRunId,
      handshakeId: step.handshakeId,
      expiresAt: new Date(expiresAt).toISOString(),
      arcRef: step.arcRef,
      ...(arcDescription !== undefined ? { arcDescription } : {}),
      requirement: step.requirement,
    });
    if (state.controller.signal.aborted)
      void this.#retireHandshake(step.handshakeId, correlation, "cancelled");
  }

  #retireHandshake(
    id: string,
    correlation: HandshakeSubmission,
    outcome: "expired" | "cancelled",
  ): Promise<void> {
    if (correlation.retirement) return correlation.retirement;
    if (this.#handshakeSubmissions.get(id) !== correlation)
      return Promise.resolve();
    correlation.retirementOutcome = outcome;
    clearTimeout(correlation.timer);
    const cleanup = this.#arcHost.releaseTrigger(correlation.arcRunId);
    const retirement = this.#submissionOperation(
      correlation.submissionId,
      async () => {
        try {
          await cleanup;
        } finally {
          if (!correlation.resolving)
            this.#releaseHandshakeCorrelation(id, correlation, outcome);
        }
      },
    );
    correlation.retirement = retirement;
    void retirement.catch(() => {});
    return retirement;
  }

  #releaseHandshakeCorrelation(
    id: string,
    correlation: HandshakeSubmission,
    outcome: Extract<
      InboundLifecycleEvent,
      { kind: "handshake-settled" }
    >["outcome"] = "unavailable",
  ): void {
    if (this.#handshakeSubmissions.get(id) !== correlation) return;
    this.#handshakeSubmissions.delete(id);
    clearTimeout(correlation.timer);
    const submission = this.#submissions.get(correlation.submissionId);
    if (!submission) return;
    // Remove the correlation before publishing: overflow can reenter cancellation.
    try {
      if (!submission.failure)
        submission.channel.push({
          kind: "handshake-settled",
          handshakeId: id,
          outcome,
        });
    } catch (error) {
      this.#failSubmissionChannel(correlation.submissionId, submission, error);
      throw error;
    } finally {
      submission.pending -= 1;
      this.#closeSubmissionIfIdle(correlation.submissionId);
    }
  }

  /**
   * Dispatch one arc host step from a fork. `handshake`/`rejected` push their
   * channel event; an `action` birth announces `activated` and schedules the run
   * on its own background drain; a `trigger` step schedules without announcing —
   * the fork it settles into announces. Only ever called from `#dispatchForkSteps`
   * (every fork is an activation), so an action birth here is always an
   * activation; continuations schedule host-steps directly and never announce.
   * Does NOT close the submission — the caller closes once, after the whole fork
   * is dispatched, so early activations don't close it before later steps push.
   */
  #dispatchStep(
    step: ArcHostStep,
    submissionId: string | undefined,
  ): QueueRouteCommand {
    const channel = this.#submissionChannel(submissionId);
    if (step.kind === "handshake") {
      this.#pushHandshakeRequired(submissionId, step);
      return { kind: "continue" };
    }
    if (step.kind === "rejected") {
      channel?.push({
        kind: "rejected",
        reason: step.reason,
        arcRef: step.arcRef,
      });
      return { kind: "continue" };
    }
    // An `action` step from a fork is an activation → announce here (its
    // continuations schedule host-steps directly and don't re-announce). A
    // `trigger` step is not an activation yet → the fork it settles into does.
    if (step.kind === "action") {
      this.#runsSinceStart.add(step.arcRunId);
      this.#inheritedGenerations.delete(step.arcRunId);
      channel?.push({
        kind: "activated",
        arcRunId: step.arcRunId,
        reactivationCount: step.reactivationCount,
      });
    }
    return {
      kind: "schedule",
      arcRunId: step.arcRunId,
      events: [
        {
          kind: "host-step",
          hostStep: step,
          step: 0,
          openedBy: "activation",
          submissionId: step.kind === "trigger" ? submissionId : undefined,
        },
      ],
    };
  }

  /**
   * Dispatch a fork's steps. The host has committed the probe conversation for
   * each action. Trigger steps keep the submission open while
   * they resolve. Every fork is an activation, so action births announce
   * `activated`. A dispatch hold keeps the channel open until all outcomes are
   * delivered and continuing branches own their holds.
   */
  async #dispatchForkSteps(
    steps: readonly ArcHostStep[],
    inbound: InboundMessage,
    submissionId: string | undefined,
  ): Promise<QueueRouteCommands> {
    const commands: QueueRouteCommand[] = [];
    const submission =
      submissionId === undefined
        ? undefined
        : this.#submissions.get(submissionId);
    if (submission) submission.pending += 1;
    try {
      for (const step of steps) {
        if (step.kind === "action" && step.signal.aborted) continue;
        if (submission?.controller.signal.aborted && step.kind !== "action") {
          if (step.kind === "handshake" || step.kind === "trigger")
            await this.#arcHost.releaseTrigger(step.arcRunId);
          continue;
        }
        if (
          step.kind === "trigger" &&
          submission &&
          !submission.triggerProbeIds.has(step.arcRunId)
        ) {
          submission.triggerProbeIds.add(step.arcRunId);
          submission.pending += 1;
        }
        if (step.kind === "trigger") {
          this.#watchTrigger(step, submissionId);
          if (!this.#ownsTriggerProbe(submissionId, step.arcRunId)) continue;
        }
        if (step.kind === "action" && inbound.arcRunId === undefined)
          this.#logInboundAccepted(step.arcRunId, inbound);
        commands.push(this.#dispatchStep(step, submissionId));
      }
    } catch (error) {
      // Fail before asynchronous cleanup or hold release lets a sibling finish.
      if (submissionId !== undefined && submission)
        this.#failSubmissionChannel(submissionId, submission, error);
      await Promise.all(
        steps.map((step) =>
          step.kind === "action"
            ? this.#arcHost.releaseAction(
                step.arcRunId,
                step.frontier.frontierId,
              )
            : step.kind === "trigger" || step.kind === "handshake"
              ? this.#arcHost.releaseTrigger(step.arcRunId)
              : undefined,
        ),
      );
      throw error;
    } finally {
      if (submission) submission.pending -= 1;
      this.#closeSubmissionIfIdle(submissionId);
    }
    this.#closeSubmissionIfIdle(submissionId);
    return commands.length > 0 ? commands : { kind: "continue" };
  }

  /** Close the channel and drop submission state when nothing is outstanding. */
  #closeSubmissionIfIdle(submissionId: string | undefined): void {
    if (submissionId === undefined) return;
    const state = this.#submissions.get(submissionId);
    if (!state || state.pending > 0 || state.operations > 0) return;
    state.channel.close();
    state.removeAbortListener?.();
    state.removeAbortListener = undefined;
    this.#submissions.delete(submissionId);
    state.finish();
  }

  /** Drop one unusable submission channel without mutating arc host work. */
  #failSubmissionChannel(
    submissionId: string,
    submission: SubmissionState,
    error: unknown,
  ): void {
    if (this.#submissions.get(submissionId) !== submission) return;
    submission.failure ??= (
      error instanceof Error ? error.message : String(error)
    ).slice(0, 1024);
    submission.channel.fail(error);
    this.#releaseSubmission(submissionId, submission);
  }

  #releaseSubmission(submissionId: string, submission: SubmissionState): void {
    if (submission.cancelling) return;
    submission.cancelling = true;
    submission.controller.abort();
    // Own cleanup before releasing branch holds. In-flight deliveries and
    // activation dispatches retain their separate operation holds.
    submission.operations++;
    const releases: Promise<unknown>[] = [];
    releases.push(
      ...this.#retireSubmissionProbes(submission, [
        ...submission.triggerProbeIds,
      ]),
    );
    for (const [handshakeId, correlation] of this.#handshakeSubmissions) {
      if (correlation.submissionId === submissionId) {
        releases.push(
          this.#retireHandshake(handshakeId, correlation, "cancelled"),
        );
      }
    }
    submission.cleanup = Promise.allSettled(releases)
      .then((results) => {
        const errors = results.flatMap((result) =>
          result.status === "rejected" ? [result.reason] : [],
        );
        if (errors.length) {
          submission.failure ??= "Submission cleanup failed.";
          submission.channel.fail(
            new AggregateError(errors, submission.failure),
          );
          this.#logger.info("worker_hub.submission.cleanup_failed", {
            submissionId,
            failures: errors.length,
          });
        }
      })
      .finally(() => {
        submission.operations--;
        this.#closeSubmissionIfIdle(submissionId);
      });
  }

  #retireSubmissionProbes(
    submission: SubmissionState,
    probeIds: readonly ArcRunId[],
  ): Promise<unknown>[] {
    const releases: Promise<unknown>[] = [];
    for (const probeId of probeIds) {
      if (!submission.triggerProbeIds.delete(probeId)) continue;
      this.#retireProbeBookkeeping(probeId);
      const continuation = this.#pausedContinuations.get(probeId);
      if (continuation) this.#routineWorkers.delete(continuation.routineId);
      this.#pausedContinuations.delete(probeId);
      this.#clearCapacityRetry(probeId);
      releases.push(this.#arcHost.releaseTrigger(probeId));
      const scope = this.#workScopes.get(probeId);
      if (scope) {
        const routines = [...scope.routines.values()];
        releases.push(
          this.#releaseScope(scope).then(() =>
            Promise.all(
              routines.map((owned) => this.#disposeOwnedRoutine(owned)),
            ),
          ),
        );
      }
      submission.pending--;
    }
    return releases;
  }

  #watchTrigger(
    step: Extract<ArcHostStep, { kind: "trigger" }>,
    submissionId: string | undefined,
  ): void {
    const previous = this.#triggerDeadlines.get(step.arcRunId);
    if (previous?.step.frontier.frontierId === step.frontier.frontierId) {
      previous.step = step;
      previous.advancing = false;
      if (Date.now() >= previous.expiresAt) this.#expireTrigger(previous);
      return;
    }
    const timer = setTimeout(
      () => this.#expireTrigger(deadline),
      TRIGGER_TIMEOUT_MS,
    );
    timer.unref?.();
    const deadline: TriggerDeadline = {
      step,
      submissionId,
      expiresAt: Date.now() + TRIGGER_TIMEOUT_MS,
      timer,
      advancing: false,
    };
    this.#triggerDeadlines.set(step.arcRunId, deadline);
    if (previous) clearTimeout(previous.timer);
  }

  #unwatchTrigger(arcRunId: ArcRunId): void {
    const deadline = this.#triggerDeadlines.get(arcRunId);
    if (deadline) clearTimeout(deadline.timer);
    this.#triggerDeadlines.delete(arcRunId);
  }

  #claimTriggerAdvance(arcRunId: ArcRunId, frontierId: string): boolean {
    const deadline = this.#triggerDeadlines.get(arcRunId);
    if (
      !deadline ||
      deadline.advancing ||
      !this.#triggerWorkCurrent(arcRunId, frontierId)
    )
      return false;
    deadline.advancing = true;
    return true;
  }

  #triggerStepAvailable(arcRunId: ArcRunId, frontierId: string): boolean {
    return (
      this.#triggerDeadlines.get(arcRunId)?.advancing === false &&
      this.#triggerWorkCurrent(arcRunId, frontierId)
    );
  }

  /** Worker preparation can overlap advancement that retains this frontier. */
  #triggerWorkCurrent(arcRunId: ArcRunId, frontierId: string): boolean {
    const deadline = this.#triggerDeadlines.get(arcRunId);
    if (
      !deadline ||
      deadline.step.frontier.frontierId !== frontierId ||
      !this.#ownsTriggerProbe(deadline.submissionId, arcRunId)
    )
      return false;
    if (Date.now() >= deadline.expiresAt) {
      this.#expireTrigger(deadline);
      return false;
    }
    return true;
  }

  #expireTrigger(deadline: TriggerDeadline): void {
    const { step, submissionId } = deadline;
    if (
      this.#triggerDeadlines.get(step.arcRunId) !== deadline ||
      deadline.advancing
    )
      return;
    const submission =
      submissionId === undefined
        ? undefined
        : this.#submissions.get(submissionId);
    if (!submission || !this.#ownsTriggerProbe(submissionId, step.arcRunId)) {
      this.#unwatchTrigger(step.arcRunId);
      return;
    }
    deadline.advancing = true;
    clearTimeout(deadline.timer);
    const scope = this.#workScopes.get(step.arcRunId);
    if (scope?.frontierId === step.frontier.frontierId) {
      this.#supersedeFrontier(scope);
      const cleanup = scope.cleanup;
      void this.#submissionOperation(submissionId, () => cleanup).catch(
        () => {},
      );
      this.#forgetScope(scope);
    }
    this.#moduleEffects.delete(step.arcRunId);
    submission.finalizations++;
    const operation = this.#submissionOperation(submissionId, async () => {
      try {
        this.#retireProbeBookkeeping(step.arcRunId);
        if (submission.triggerProbeIds.delete(step.arcRunId))
          submission.pending--;
        const steps = await this.#arcHost.advanceTrigger(step.arcRunId, {
          skip: { frontierId: step.frontier.frontierId },
        });
        const commands = await this.#dispatchForkSteps(
          steps,
          submission.inbound,
          submissionId,
        );
        for (const command of queueRouteCommands(commands))
          this.#applyQueueRouteCommand(command, []);
      } finally {
        submission.finalizations--;
      }
    });
    void operation.catch(() => {});
  }

  #ownsTriggerProbe(
    submissionId: string | undefined,
    arcRunId: ArcRunId,
  ): boolean {
    return (
      this.#lifecycle === "started" &&
      (submissionId === undefined ||
        (this.#submissions.get(submissionId)?.controller.signal.aborted ===
          false &&
          this.#submissions.get(submissionId)?.triggerProbeIds.has(arcRunId) ===
            true))
    );
  }

  /** Probe identities never become action-run identities or resumable failures. */
  #retireProbeBookkeeping(arcRunId: ArcRunId): void {
    this.#unwatchTrigger(arcRunId);
    const lap = this.#laps.get(arcRunId);
    if (lap) this.#finishLap(lap, "retired", "terminated");
    this.#lapFailures.delete(arcRunId);
  }

  #ownsContinuation(
    continuation: PausedRoutineContinuation | undefined,
  ): boolean {
    return (
      continuation?.stage !== "trigger" ||
      (this.#ownsTriggerProbe(
        continuation.submissionId,
        continuation.arcRunId,
      ) &&
        this.#triggerWorkCurrent(
          continuation.arcRunId,
          continuation.frontier.frontierId,
        ))
    );
  }

  #failContinuation(
    continuation: PausedRoutineContinuation | undefined,
    error: unknown,
  ): void {
    if (
      continuation?.stage !== "trigger" ||
      continuation.submissionId === undefined
    )
      return;
    const submission = this.#submissions.get(continuation.submissionId);
    if (submission)
      this.#failSubmissionChannel(continuation.submissionId, submission, error);
  }

  /**
   * Resolve a pending activation handshake through the regular queue path.
   * A decline settles its branch with a rejection on the originating channel.
   */
  async handshake(
    id: string,
    values: HandshakeResolution,
    clientId?: string,
  ): Promise<HandshakeReceipt> {
    return this.#handshakeResolutions.run(id, async () => {
      this.#assertStarted();
      const correlation = this.#handshakeSubmissions.get(id);
      const submission = correlation
        ? this.#submissions.get(correlation.submissionId)
        : undefined;
      let result: QueueDrainResult;
      try {
        result = await this.#submissionOperation(
          correlation?.submissionId,
          () =>
            this.#drainQueue(
              [{ kind: "connector-handshake", id, values, clientId }],
              "handshake",
            ),
        );
      } catch (error) {
        if (correlation && submission) {
          this.#failSubmissionChannel(
            correlation.submissionId,
            submission,
            error,
          );
          this.#releaseHandshakeCorrelation(id, correlation);
        }
        throw error;
      } finally {
        if (correlation) {
          correlation.resolving = false;
          if (correlation.retirementOutcome)
            this.#releaseHandshakeCorrelation(
              id,
              correlation,
              correlation.retirementOutcome,
            );
        }
      }
      if (result.kind !== "handshake-receipt") {
        throw new Error(
          "handshake queue returned without a handshake receipt.",
        );
      }
      return result.receipt;
    });
  }

  #scheduleRun(arcRunId: ArcRunId, events: QueueEvent[]): void {
    const submissionId = events.find(
      (event) => "submissionId" in event && event.submissionId !== undefined,
    );
    void this.#submissionOperation(
      submissionId && "submissionId" in submissionId
        ? submissionId.submissionId
        : undefined,
      () => this.#run(arcRunId, () => this.#drainQueue(events, "background")),
    ).catch((error: unknown) => {
      for (const event of events) {
        if (!("submissionId" in event) || event.submissionId === undefined)
          continue;
        const submission = this.#submissions.get(event.submissionId);
        if (submission)
          this.#failSubmissionChannel(event.submissionId, submission, error);
      }
      this.#logger.info("worker_hub.lap.failed", {
        arcRunId,
        message: error instanceof Error ? error.message : String(error),
      });
    });
  }

  async #run<T>(arcRunId: string, task: () => Promise<T>): Promise<T> {
    const operation = this.#runSerializer.run(arcRunId, async () => {
      try {
        this.#assertStarted();
        return await task();
      } catch (error) {
        const scope = this.#workScopes.get(arcRunId);
        await this.#recordLapFailure(arcRunId, error, scope);
        throw error;
      }
    });
    this.#runDrains.add(operation);
    try {
      return await operation;
    } finally {
      this.#runDrains.delete(operation);
    }
  }

  /** Only a continuing action run owns a recoverable failure. */
  async #recordLapFailure(
    arcRunId: ArcRunId,
    error: unknown,
    scope?: FrontierWorkScope,
  ): Promise<void> {
    if (this.#lifecycle !== "started") return;
    if (
      scope &&
      (scopeCancelled(scope) || this.#workScopes.get(arcRunId) !== scope)
    )
      return;
    const lap = this.#laps.get(arcRunId);
    if (scope?.stage === "trigger") {
      this.#retireProbeBookkeeping(arcRunId);
      await this.#releaseScope(scope);
      return;
    }
    if (!scope) {
      // A rebuild can fail before a frontier/scope exists. Prove that it still
      // belongs to an active action run before retaining an execution-control park.
      const run = await this.#arcHost
        .getRunView(arcRunId)
        .catch(() => undefined);
      if (
        this.#lifecycle !== "started" ||
        run?.stage !== "actioning" ||
        run.lifecycle !== "active" ||
        this.#laps.get(arcRunId) !== lap
      )
        return;
    }
    if (lap && (!scope || lap.scope === scope))
      this.#finishLap(lap, "failed", "parked");
    const failure = this.#lapFailures.get(arcRunId) ?? {
      message: error instanceof Error ? error.message : String(error),
      failedAt: new Date().toISOString(),
      announced: false,
    };
    this.#lapFailures.set(arcRunId, failure);
    if (scope) await this.#releaseScope(scope);
    if (
      failure.announced ||
      this.#lifecycle !== "started" ||
      this.#lapFailures.get(arcRunId) !== failure
    )
      return;
    failure.announced = true;
    this.#emitParkedControl(
      {
        kind: "control:parked",
        arcRunId,
        status: "internal-error",
        error: { message: failure.message },
        failedAt: failure.failedAt,
      },
      () => this.#lapFailures.get(arcRunId) === failure,
    );
  }

  async #drainQueue(
    initialEvents: QueueEvent[],
    entrypoint: QueueEntrypoint,
  ): Promise<QueueDrainResult> {
    const queue = [...initialEvents];
    const first = initialEvents[0];
    const runId =
      first &&
      ("arcRunId" in first
        ? first.arcRunId
        : first.kind === "host-step" && "arcRunId" in first.hostStep
          ? first.hostStep.arcRunId
          : undefined);
    const lap: LapState = (runId && this.#laps.get(runId)) || {
      taskResultCount: 0,
    };
    let result: QueueDrainResult | undefined;
    while (queue.length > 0) {
      const event = queue.shift();
      if (!event) break;
      const commands = await this.#routeQueueEvent(event, lap, entrypoint);
      for (const command of queueRouteCommands(commands)) {
        const commandResult = this.#applyQueueRouteCommand(command, queue);
        if (!commandResult) continue;
        if (result) {
          throw new Error(
            `${entrypoint} queue produced multiple public receipts.`,
          );
        }
        this.#assertReceiptAllowed(entrypoint, commandResult);
        result = commandResult;
      }
      if (!result) continue;
      if (queue.length === 0) return result;
      // Public receipts may be emitted only after this foreground drain has no
      // unrouted work left. Long-running continuations must first be moved to a
      // per-run background drain via a `schedule` command.
      throw new Error(
        `${entrypoint} queue produced a public receipt with ${queue.length} unrouted event(s).`,
      );
    }
    // A `submit` drain carries its outcome on the submission channel, not a
    // scalar receipt, so it simply drains like a background drain.
    if (entrypoint === "handshake") {
      throw new Error("handshake queue completed without a handshake receipt.");
    }
    return { kind: "drained" };
  }

  #applyQueueRouteCommand(
    command: QueueRouteCommand,
    queue: QueueEvent[],
  ): QueueDrainResult | undefined {
    if (command.kind === "continue") return undefined;
    if (command.kind === "enqueue") {
      queue.push(...command.events);
      return undefined;
    }
    if (command.kind === "schedule") {
      this.#scheduleRun(command.arcRunId, command.events);
      return undefined;
    }
    return command;
  }

  #assertReceiptAllowed(
    entrypoint: QueueEntrypoint,
    result: QueueDrainResult,
  ): void {
    if (result.kind === "handshake-receipt" && entrypoint === "handshake") {
      return;
    }
    throw new Error(`${entrypoint} queue produced unexpected ${result.kind}.`);
  }

  async #routeQueueEvent(
    event: QueueEvent,
    lap: LapState,
    entrypoint: QueueEntrypoint,
  ): Promise<QueueRouteCommands> {
    if (this.#lifecycle !== "started") return { kind: "continue" };
    if ("scope" in event && event.scope?.released) return { kind: "continue" };
    if (event.kind === "connector-inbound") {
      return this.#routeConnectorInboundEvent(
        event.message,
        event.submissionId,
      );
    }
    if (event.kind === "connector-handshake") {
      return this.#routeConnectorHandshakeEvent(event);
    }
    if (event.kind === "host-step") {
      return this.#routeHostStepEvent(event, lap, entrypoint);
    }
    if (event.kind === "task-results") {
      return this.#routeTaskResultsEvent(event, lap, entrypoint);
    }
    if (event.kind === "module-effects")
      return this.#routeModuleEffects(event.arcRunId, lap);
    await this.#emitNow(event.message, event.scope);
    return { kind: "continue" };
  }

  async #routeConnectorInboundEvent(
    message: InboundMessage,
    submissionId: string,
  ): Promise<QueueRouteCommands> {
    const submission = this.#submissions.get(submissionId);
    if (!submission) return { kind: "continue" };
    const { signal } = submission.controller;
    const { arcRunId } = message;
    for (const admit of this.#inboundAdmitters) {
      if (signal.aborted || this.#lifecycle !== "started")
        return { kind: "continue" };
      const decision = await admit(message, submissionId, signal);
      if (decision.kind === "pass") continue;
      if (decision.kind === "handled") {
        if (arcRunId !== undefined)
          submission.channel.push({ kind: "continued", arcRunId });
        return decision.commands ?? { kind: "continue" };
      }
      if (!signal.aborted)
        this.#rejectInbound(submission.channel, decision.reason, {
          arcRunId,
          ...decision.details,
        });
      return { kind: "continue" };
    }
    if (!signal.aborted)
      this.#rejectInbound(
        submission.channel,
        "No inbound handler accepted this message.",
        { arcRunId, reason: "unhandled" },
      );
    return { kind: "continue" };
  }

  async #triggerProbe(
    message: InboundMessage,
    submissionId: string,
    signal: AbortSignal,
  ): Promise<InboundDecision> {
    if (message.arcRunId !== undefined) return { kind: "pass" };
    if (hasReservedAnswerCorrelationMetadata(message.metadata)) {
      return {
        kind: "rejected",
        reason: "Free inbound cannot carry answer-correlation metadata.",
        details: { reason: "unsupported-answer-correlation" },
      };
    }
    const principal = message.metadata?.["principal"];
    if (typeof principal !== "string") {
      return {
        kind: "rejected",
        reason: "Inbound activation requires metadata.principal.",
        details: { reason: "missing-principal" },
      };
    }
    const clientId =
      typeof message.metadata?.["clientId"] === "string"
        ? message.metadata["clientId"]
        : undefined;
    const rawPolicy = message.metadata?.["activationPolicy"];
    const activationPolicy =
      rawPolicy === "all" || rawPolicy === "choose" || rawPolicy === "first"
        ? rawPolicy
        : undefined;
    const steps = await this.#arcHost.begin({
      signal,
      clientId,
      principal,
      activationPolicy,
      arcRefs: this.#submissions.get(submissionId)?.arcRefs,
      message: inboundHistoryMessage(message),
    });

    return {
      kind: "handled",
      commands: await this.#dispatchForkSteps(steps, message, submissionId),
    };
  }

  async #resolveAsk(
    message: InboundMessage,
    submissionId: string,
  ): Promise<InboundDecision> {
    if (
      message.arcRunId === undefined ||
      !hasReservedAnswerCorrelationMetadata(message.metadata)
    )
      return { kind: "pass" };
    const askId = readAskIdFromMetadata(message.metadata);
    if (askId === undefined) {
      return {
        kind: "rejected",
        reason: "An answer requires a non-empty metadata.askId for a live ask.",
        details: { reason: "missing-or-malformed-ask-id" },
      };
    }
    const settlement = await this.#settleAskAnswer(
      message.arcRunId,
      askId,
      message,
      this.#submissions.get(submissionId),
    );
    if (settlement === "settled") return { kind: "handled" };
    const invalid = settlement === "invalid";
    return {
      kind: "rejected",
      reason: invalid
        ? "The answer payload is invalid for that live ask."
        : "No live ask matches that Arc run and metadata.askId.",
      details: {
        askId,
        reason: invalid
          ? "invalid-answer-payload"
          : "missing-stale-or-wrong-run-ask",
      },
    };
  }

  async #routeConnectorHandshakeEvent(
    event: Extract<QueueEvent, { kind: "connector-handshake" }>,
  ): Promise<QueueRouteCommands> {
    const correlation = this.#handshakeSubmissions.get(event.id);
    if (!correlation) {
      return { kind: "handshake-receipt", receipt: { status: "missing" } };
    }
    if (correlation.retirement || Date.now() >= correlation.expiresAt) {
      await this.#retireHandshake(event.id, correlation, "expired");
      return { kind: "handshake-receipt", receipt: { status: "missing" } };
    }
    const { submissionId, arcRef } = correlation;
    const submission = this.#submissions.get(submissionId);
    if (!submission) {
      this.#handshakeSubmissions.delete(event.id);
      throw new Error(
        `Submission ${submissionId} for handshake ${event.id} is missing.`,
      );
    }
    if (submission.pending <= 0) {
      const error = new Error(
        `Submission ${submissionId} has no pending decision for handshake ${event.id}.`,
      );
      this.#failSubmissionChannel(submissionId, submission, error);
      throw error;
    }

    correlation.resolving = true;
    const result = await this.#arcHost.resolveHandshake(
      event.id,
      event.values,
      {
        clientId: event.clientId,
        signal: submission.controller.signal,
      },
    );
    if (
      this.#handshakeSubmissions.get(event.id) !== correlation ||
      this.#submissions.get(submissionId) !== submission
    ) {
      if (
        result.status === "missing" &&
        !this.#handshakeSubmissions.has(event.id)
      )
        return { kind: "handshake-receipt", receipt: { status: "missing" } };
      throw new Error(
        `Submission ${submissionId} changed while handshake ${event.id} was resolving.`,
      );
    }

    if (result.status === "missing") {
      this.#releaseHandshakeCorrelation(
        event.id,
        correlation,
        correlation.retirementOutcome ?? "unavailable",
      );
      return { kind: "handshake-receipt", receipt: { status: "missing" } };
    }
    if (result.status === "invalid" && correlation.retirementOutcome) {
      this.#releaseHandshakeCorrelation(
        event.id,
        correlation,
        correlation.retirementOutcome,
      );
      return { kind: "handshake-receipt", receipt: { status: "missing" } };
    }
    if (result.status === "invalid") {
      // The handshake is still pending; leave its correlation in place.
      return {
        kind: "handshake-receipt",
        receipt: result,
      };
    }

    // Resolved: the handshake correlation is spent. Its decision unit is
    // released after its authoritative lifecycle outcome is published.
    const okReceipt: QueueRouteCommand = {
      kind: "handshake-receipt",
      receipt: { status: "ok" },
    };

    if (result.status === "joined") {
      this.#appendWorkEvent(() => ({
        kind: "run:started",
        route: "join",
        arcRunId: result.arcRunId,
      }));
      submission.channel.push({
        kind: "joined",
        arcRunId: result.arcRunId,
        reactivationCount: result.reactivationCount,
        arcRef,
      });
      this.#releaseHandshakeCorrelation(event.id, correlation, "joined");
      try {
        this.#logInboundAccepted(result.arcRunId, submission.inbound);
      } catch {
        // Accepted logging is best-effort after authoritative attachment.
      }
      return okReceipt;
    }

    // status === "ok": one step — a fresh `action`, a next-round `handshake`, or
    // a semantic rejection. Dispatch it like a single-step fork.

    let forkCommands: QueueRouteCommands;
    try {
      forkCommands = await this.#dispatchForkSteps(
        [result.step],
        submission.inbound,
        submissionId,
      );
    } finally {
      const declined =
        event.values.decline === true ||
        event.values.arcChoice?.activate === false;
      this.#releaseHandshakeCorrelation(
        event.id,
        correlation,
        declined
          ? "declined"
          : result.step.kind === "rejected"
            ? "unavailable"
            : "proceeded",
      );
    }
    return [
      ...(Array.isArray(forkCommands) ? forkCommands : [forkCommands]),
      okReceipt,
    ];
  }

  async #routeHostStepEvent(
    event: Extract<QueueEvent, { kind: "host-step" }>,
    lap: LapState,
    entrypoint: QueueEntrypoint,
  ): Promise<QueueRouteCommands> {
    void entrypoint;
    const step = event.hostStep;
    // Only run-bearing steps are ever scheduled as host-steps.
    if (step.kind !== "action" && step.kind !== "trigger") {
      return { kind: "continue" };
    }
    const { arcRunId, frontier } = step;
    if (step.kind === "action" && step.signal.aborted)
      return { kind: "continue" };
    if (this.#lifecycle !== "started") {
      if (step.kind === "trigger") await this.#arcHost.releaseTrigger(arcRunId);
      else await this.#arcHost.releaseAction(arcRunId, frontier.frontierId);
      return { kind: "continue" };
    }
    if (
      step.kind === "trigger" &&
      (!this.#ownsTriggerProbe(event.submissionId, arcRunId) ||
        !this.#triggerStepAvailable(arcRunId, frontier.frontierId))
    ) {
      return { kind: "continue" };
    }
    if (!lap.arcRunId) {
      this.#logger.info("worker_hub.lap.started", {
        arcRunId,
        openedBy: event.openedBy ?? "activation",
      });
      lap.arcRunId = arcRunId;
    }
    this.#laps.set(arcRunId, lap);
    if (event.step >= MAX_HOST_STEPS_PER_DRAIN) {
      // Depth bound: yield the run's lane, re-queuing the carried frontier
      // verbatim behind anything scheduled for this run in the meantime.
      return this.#acceptFrontier(arcRunId, lap, "preempted", frontier, [
        { ...event, step: 0, openedBy: "continuation" },
      ]);
    }

    if (step.kind === "action" && !frontier.canProgress) {
      if (frontier.interruption)
        this.#uncaughtInterruptions.set(arcRunId, frontier.interruption);
      // Every other handback leaves the active lifecycle, where no park applies.
      else {
        this.#runsSinceStart.delete(arcRunId);
        this.#inheritedGenerations.delete(arcRunId);
        this.#lapFailures.delete(arcRunId);
        this.#uncaughtInterruptions.delete(arcRunId);
      }
      const scope = event.scope ?? this.#workScopes.get(arcRunId);
      if (scope) await this.#releaseScope(scope);
      else await this.#arcHost.releaseAction(arcRunId, frontier.frontierId);
      if (frontier.interruption) {
        // The host handback precedes hub settlement. Publish only once reads
        // expose the park; a concurrent pause can instead own control.
        const interruption = frontier.interruption;
        this.#emitParkedControl(
          {
            kind: "control:parked",
            arcRunId,
            status: "uncaught-interruption",
            interruption,
          },
          () => this.#uncaughtInterruptions.get(arcRunId) === interruption,
        );
      }
      return this.#acceptFrontier(
        arcRunId,
        lap,
        restYieldReason(frontier),
        frontier,
      );
    }
    const workScope = this.#scopeFor(event);
    lap.scope = workScope;
    const pending = this.#moduleEffects.get(arcRunId);
    if (pending?.length) {
      if (step.kind === "action" && !workScope.dispatched && !workScope.slots) {
        event.drain ??= new Set(pending.map((item) => item.effect));
        if (event.drain.size) {
          const routed = await this.#routeModuleEffects(
            arcRunId,
            lap,
            event.drain,
          );
          if (Array.isArray(routed) || routed.kind !== "continue")
            return routed;
        }
      }
      this.#scheduleRun(arcRunId, [{ kind: "module-effects", arcRunId }]);
    }
    event.drain = undefined;
    const tasks = this.#dedupeTasks(frontier.tasks);
    if (tasks.length === 0)
      return this.#acceptFrontier(
        arcRunId,
        lap,
        restYieldReason(frontier),
        frontier,
      );
    if (workScope?.dispatched) return { kind: "continue" };
    if (workScope) workScope.dispatched = true;
    const invocation = this.#submissionOperation(event.submissionId, () =>
      this.#handleTasks(tasks, frontier.taskContextKeys, workScope).then(
        async (results) => {
          if (this.#lifecycle !== "started" || scopeCancelled(workScope))
            return;
          if (
            step.kind === "trigger" &&
            !this.#ownsTriggerProbe(event.submissionId, arcRunId)
          ) {
            // Result persistence may have completed after ownership ended. Retire
            // its resources without opening another lap or retaining a park.
            await this.#releaseScope(workScope);
            return;
          }
          this.#scheduleRun(arcRunId, [
            {
              kind: "task-results",
              arcRunId,
              stage: step.kind,
              frontier,
              scope: workScope,
              tasks:
                workScope.slots
                  ?.filter((slot) => slot.result)
                  .map((slot) => slot.task) ?? tasks,
              results,
              step: event.step,
              submissionId: event.submissionId,
            },
          ]);
        },
        async (error: unknown) => {
          await this.#recordLapFailure(arcRunId, error, workScope);
          if (event.submissionId) {
            const submission = this.#submissions.get(event.submissionId);
            if (submission)
              this.#failSubmissionChannel(
                event.submissionId,
                submission,
                error,
              );
          }
          this.#logger.info("worker_hub.lap.failed", {
            arcRunId,
            message: String(error),
          });
        },
      ),
    );
    this.#trackTaskInvocation(invocation);
    return { kind: "continue" };
  }

  #trackTaskInvocation(invocation: Promise<void>): Promise<void> {
    this.#taskInvocations.add(invocation);
    void invocation.then(
      () => this.#taskInvocations.delete(invocation),
      () => this.#taskInvocations.delete(invocation),
    );
    return invocation;
  }

  async #routeTaskResultsEvent(
    event: Extract<QueueEvent, { kind: "task-results" }>,
    lap: LapState,
    entrypoint: QueueEntrypoint,
  ): Promise<QueueRouteCommands> {
    void entrypoint;
    if (
      event.stage === "trigger" &&
      (!this.#ownsTriggerProbe(event.submissionId, event.arcRunId) ||
        !this.#triggerStepAvailable(event.arcRunId, event.frontier.frontierId))
    ) {
      this.#clearCapacityRetry(event.arcRunId);
      for (const result of event.results) {
        if (result.status === "queued")
          this.#routineWorkers.delete(result.routineId);
      }
      return { kind: "continue" };
    }
    const workScope = event.scope;
    if (workScope && scopeCancelled(workScope)) return { kind: "continue" };
    if (!lap.arcRunId) {
      // A drain opens on task-results only via a park-resume continuation.
      this.#logger.info("worker_hub.lap.started", {
        arcRunId: event.arcRunId,
        openedBy: event.openedBy ?? "resume",
      });
      lap.arcRunId = event.arcRunId;
    }
    lap.scope = workScope;
    this.#laps.set(event.arcRunId, lap);
    const hasFailedResult = event.results.some(
      (result) =>
        result.status === "finished" && result.report.error === "failed",
    );
    if (
      !hasFailedResult &&
      !event.results.some(isDispositionResult) &&
      event.results.some((result) => result.status === "queued")
    ) {
      const pausedTaskIndex = event.results.findIndex(
        (result) => result.status === "queued",
      );
      if (pausedTaskIndex >= 0) {
        const pausedResult = event.results[pausedTaskIndex];
        if (pausedResult?.status !== "queued") {
          throw new Error(
            "Queued task result disappeared during continuation capture.",
          );
        }
        const selected = this.#routineWorkers.get(pausedResult.routineId);
        if (!selected) {
          throw new Error(
            `Queued routine ${pausedResult.routineId} has no retained worker.`,
          );
        }
        this.#pausedContinuations.set(event.arcRunId, {
          routineId: pausedResult.routineId,
          arcRunId: event.arcRunId,
          stage: event.stage,
          frontier: event.frontier,
          scope: workScope,
          tasks: event.tasks,
          completedResults: event.results.slice(0, pausedTaskIndex),
          pausedTaskIndex,
          selected: selected.selected,
          contextKey: selected.contextKey,
          step: event.step,
          submissionId: event.submissionId,
        });
        // An observer can resume as soon as the control event is published.
        // Install the continuation for the entire batch before exposing it.
        if (workScope?.slots) {
          const parks = event.results.flatMap((result) =>
            result.status === "queued"
              ? (workScope.routines.get(result.routineId)?.providerPark ?? [])
              : [],
          );
          if (parks.length) {
            await this.#publishProviderParks(parks);
          } else {
            const first = workScope.routines.get(pausedResult.routineId)!;
            await this.#publishPause(first.routine, first.pauseOrigin!, first);
          }
        }
      }
      return this.#acceptFrontier(
        event.arcRunId,
        lap,
        "parked",
        event.frontier,
      );
    }
    this.#pausedContinuations.delete(event.arcRunId);

    if (workScope) workScope.dispatched = false;
    const advanceInput = advanceInputFromResults(event.tasks, event.results);
    if (!advanceInput) {
      return this.#acceptFrontier(
        event.arcRunId,
        lap,
        restYieldReason(event.frontier),
        event.frontier,
        event.stage === "action" &&
          this.#moduleEffects.get(event.arcRunId)?.length
          ? [{ kind: "module-effects", arcRunId: event.arcRunId }]
          : undefined,
      );
    }

    if (event.stage === "action") {
      const next = await this.#arcHost.advanceAction(
        event.arcRunId,
        event.frontier.frontierId,
        advanceInput,
      );
      this.#retireAcceptedResults(workScope, event.results);

      return {
        kind: "enqueue",
        events: [
          {
            kind: "host-step",
            hostStep: next,
            scope: workScope,
            step: event.step + 1,
            submissionId: event.submissionId,
          },
        ],
      };
    }

    const trigger = this.#triggerDeadlines.get(event.arcRunId)?.step;
    if (!trigger) return { kind: "continue" };
    if (!this.#claimTriggerAdvance(event.arcRunId, event.frontier.frontierId))
      return { kind: "continue" };
    const steps = await this.#arcHost.advanceTrigger(event.arcRunId, {
      reports: advanceInput.reports,
    });

    this.#retireAcceptedResults(workScope, event.results);

    const probeFailed = event.results.some(
      (result) => triggerFailureReason(result) !== undefined,
    );
    if (probeFailed) {
      // Failure retires this probe. A queued task in the same result batch must
      // not leave a retry or retained worker for the retired probe.
      this.#clearCapacityRetry(event.arcRunId);
      for (const result of event.results) {
        if (result.status === "queued")
          this.#routineWorkers.delete(result.routineId);
        const reason = triggerFailureReason(result);
        if (result.status !== "finished" || reason === undefined) continue;
        this.#submissionChannel(event.submissionId)?.push({
          kind: "failed",
          arcRunId: event.arcRunId,
          routineId: result.routineId,
          reason,
        });
      }
    }

    const only = steps.length === 1 ? steps[0] : undefined;
    if (only?.kind === "trigger") {
      this.#watchTrigger(only, event.submissionId);
      if (!this.#ownsTriggerProbe(event.submissionId, event.arcRunId))
        return { kind: "continue" };
      return {
        kind: "enqueue",
        events: [
          {
            kind: "host-step",
            hostStep: only,
            step: event.step + 1,
            submissionId: event.submissionId,
          },
        ],
      };
    }
    this.#unwatchTrigger(event.arcRunId);
    if (event.submissionId !== undefined) {
      const submission = this.#submissions.get(event.submissionId);
      if (submission?.triggerProbeIds.delete(event.arcRunId)) {
        submission.pending = Math.max(0, submission.pending - 1);
      }
    }
    if (workScope) {
      this.#supersedeFrontier(workScope);
      this.#forgetScope(workScope);
    }
    // Settled: finish this (volatile) trigger lap and dispatch the fork onto
    // fresh per-run drains for each activated run.
    this.#finishLap(lap, probeFailed ? "failed" : "activated", "fanned-out");
    const inbound =
      event.submissionId !== undefined
        ? this.#submissions.get(event.submissionId)?.inbound
        : undefined;
    if (!inbound) return { kind: "continue" };
    return this.#dispatchForkSteps(steps, inbound, event.submissionId);
  }

  /** Close the open lap at this frontier, optionally handing off a continuation. */
  #acceptFrontier(
    arcRunId: ArcRunId,
    lap: LapState,
    yieldReason: LapYieldReason,
    frontier?: RunFrontier,
    continuation?: QueueEvent[],
  ): QueueRouteCommands {
    this.#finishLap(lap, frontier?.status, yieldReason);
    // submit drains carry their outcome on the submission channel, so accepting
    // a frontier never produces a scalar receipt — it only schedules the
    // continuation (which carries `submissionId`, keeping the channel reachable).
    const schedule =
      continuation && continuation.length > 0
        ? ({ kind: "schedule", arcRunId, events: continuation } as const)
        : undefined;
    return schedule ?? { kind: "continue" };
  }

  #finishLap(
    lap: LapState,
    arcStatus: string | undefined,
    yieldReason: LapYieldReason,
  ): void {
    if (!lap.arcRunId) return;
    this.#logger.info("worker_hub.lap.finished", {
      arcRunId: lap.arcRunId,
      arcStatus,
      yieldReason,
      taskResultCount: lap.taskResultCount,
    });
    if (this.#laps.get(lap.arcRunId) === lap) this.#laps.delete(lap.arcRunId);
    lap.arcRunId = undefined;
    lap.scope = undefined;
    lap.taskResultCount = 0;
  }

  #dedupeTasks(tasks: readonly Task[]): Task[] {
    const seen = new Set<string>();
    return tasks.filter((task) => {
      const id = taskId(task);
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });
  }

  #logInboundAccepted(arcRunId: ArcRunId, message: InboundMessage): void {
    this.#logger.info("worker_hub.inbound.accepted", {
      domain: "messaging",
      arcRunId,
      audience: message.audience ?? { name: "originator" },
      metadata: message.metadata,
    });
    this.#logger.debug("worker_hub.inbound.content", {
      domain: "messaging",
      arcRunId,
      content: previewLogValue(message.content),
    });
  }

  /**
   * Register an in-process worker for one Arc instruction role.
   *
   * Each role can have only one worker.
   */
  registerRoleWorker(role: string, worker: RoleWorker): void {
    this.#workerRegistry.registerRoleWorker(role, worker);
  }

  async #persistAndRunTask(
    task: Task,
    context: RoutineContext,
    contextKey: string,
    node: NodeInfo,
    selected: ResolvedWorker,
    workScope?: FrontierWorkScope,
  ): Promise<TaskResult> {
    const routine = this.#newRoutine(task, selected.backend);
    const owned: OwnedRoutine | undefined = workScope
      ? {
          scope: workScope,
          routine,
          selected,
          node,
          active: true,
        }
      : undefined;
    if (owned) workScope!.routines.set(routine.id, owned);
    try {
      await this.#saveRoutine(routine);
      this.#routineWorkers.set(routine.id, { selected, contextKey });
      return await this.#runRoutine(
        routine,
        context,
        contextKey,
        node,
        selected,
        owned,
      );
    } catch (error) {
      this.#routineWorkers.delete(routine.id);
      throw error;
    } finally {
      const owned = workScope?.routines.get(routine.id);
      if (owned) owned.active = false;
      if (workerCancelled(workScope)) this.#routineWorkers.delete(routine.id);
    }
  }

  async #handleTasks(
    tasks: readonly Task[],
    contextKeys: Readonly<Record<string, string>>,
    workScope?: FrontierWorkScope,
  ): Promise<TaskResult[]> {
    if (workScope?.slots)
      return this.#dispatchAction(workScope, workScope.slots);
    const results: TaskResult[] = [];
    const seen = new Set<string>();
    const entries: ActionSlot[] = [];
    for (const task of tasks) {
      if (scopeCancelled(workScope)) break;
      const id = taskId(task);
      if (seen.has(id)) continue;
      seen.add(id);
      const runContext = await this.#arcHost.getRunWorkspaceContext(
        task.arcRunId,
      );
      if (scopeCancelled(workScope)) break;
      const contextKey = contextKeys[id];
      if (!Object.hasOwn(contextKeys, id) || !contextKey)
        throw new Error("Task has no host-issued context key.");
      const context = await this.#prepareRoutineContext({
        workspacePath: runContext.workspacePath,
        workspaceBundle: runContext.workspaceBundle,
      });
      if (scopeCancelled(workScope)) break;
      const node = await this.#nodeInfoForTask(task);
      if (scopeCancelled(workScope)) break;
      const selected = this.#selectWorker(task);
      entries.push({ task, context, contextKey, node, selected });
    }
    if (workScope?.stage === "action" && entries.length > 1) {
      workScope.slots = entries;
      return this.#dispatchAction(workScope, entries);
    }
    for (const entry of entries) {
      if (scopeCancelled(workScope)) break;
      const result = await this.#persistAndRunTask(
        entry.task,
        entry.context,
        entry.contextKey,
        entry.node,
        entry.selected,
        workScope,
      );
      results.push(result);
      // A disposition concludes the whole frontier, so the batch's remaining
      // tasks would answer work that no longer stands.
      if (
        result.status === "queued" ||
        isDispositionResult(result) ||
        scopeCancelled(workScope)
      )
        break;
    }
    const affectedRuns = new Set(entries.map((entry) => entry.task.arcRunId));
    await Promise.all(
      [...affectedRuns].map((arcRunId) =>
        this.#reconcilePauseRequestedIfQuiescent(arcRunId),
      ),
    );
    return results;
  }

  /** Run independent worker contexts concurrently and hand back one ordered result set. */
  async #dispatchAction(
    scope: FrontierWorkScope,
    slots: ActionSlot[],
  ): Promise<TaskResult[]> {
    const queues = new Map<Worker, Map<string, ActionSlot[]>>();
    for (const slot of slots) {
      if (slot.result && slot.result.status !== "queued") continue;
      const worker = slot.selected.worker;
      const contexts = queues.get(worker) ?? new Map<string, ActionSlot[]>();
      queues.set(worker, contexts);
      const queue = contexts.get(slot.contextKey) ?? [];
      contexts.set(slot.contextKey, queue);
      queue.push(slot);
    }
    scope.parking = false;
    let decide!: () => void;
    const decision = new Promise<void>((resolve) => {
      decide = resolve;
    });
    const run = async (queue: ActionSlot[]) => {
      for (const slot of queue) {
        if (workerCancelled(scope) || scope.parking) return;
        const result =
          slot.result?.status === "queued"
            ? await this.#resumeSlot(scope, slot, slot.result.routineId)
            : await this.#persistAndRunTask(
                slot.task,
                slot.context,
                slot.contextKey,
                slot.node,
                slot.selected,
                scope,
              );
        if (workerCancelled(scope)) return;
        slot.result = result;
        if (isDispositionResult(result)) {
          scope.dispositionSelected = true;
          this.#publishAskInvalidation(scope, this.#rejectScopeAsks(scope));
          decide();
          return;
        }
        if (result.status === "queued") scope.parking = true;
      }
    };
    const all = Promise.all(
      [...queues.values()].flatMap((contexts) =>
        Array.from(contexts.values(), run),
      ),
    ).then(() => {});
    // A connector can require cancellation before its assignment returns.
    // Forward the selected disposition without waiting for peers.
    this.#trackTaskInvocation(all);
    await Promise.race([all, decision]);
    if (scopeCancelled(scope)) return [];
    const results = slots.flatMap((slot) => (slot.result ? [slot.result] : []));
    if (
      scope.dispositionSelected ||
      results.some(
        (r) => r.status === "finished" && r.report.error === "failed",
      )
    ) {
      // Suspended peers have already returned and cannot observe cancellation.
      // Retire them without waiting on backend disposal or delaying the report.
      for (const owned of scope.routines.values()) {
        if (owned.active || !(owned.pauseOrigin || owned.providerPark))
          continue;
        void this.#disposeOwnedRoutine(owned);
        this.#trackTaskInvocation(
          this.#skipSupersededRoutine(owned).then(
            () => {},
            (error: unknown) =>
              this.#logger.info("worker_hub.interruption.cleanup_failed", {
                arcRunId: scope.arcRunId,
                routineId: owned.routine.id,
                message: String(error),
              }),
          ),
        );
      }
      scope.parking = false;
    }
    if (!scope.parking)
      await this.#reconcilePauseRequestedIfQuiescent(scope.arcRunId);
    return results;
  }

  async #resumeSlot(
    scope: FrontierWorkScope,
    slot: ActionSlot,
    routineId: string,
  ): Promise<TaskResult> {
    const owned = scope.routines.get(routineId);
    if (
      !owned ||
      this.#routineWorkers.get(routineId)?.contextKey !== slot.contextKey
    )
      throw new Error("Queued routine lost its worker context.");
    const { routine } = owned;
    owned.pauseOrigin = undefined;
    owned.providerPark = undefined;
    routine.status = "running";
    routine.error = undefined;
    routine.updatedAt = new Date().toISOString();
    await this.#saveRoutine(routine);
    return this.#runRoutine(
      routine,
      slot.context,
      slot.contextKey,
      slot.node,
      slot.selected,
      owned,
      { resume: true },
    );
  }

  #selectWorker(task: Task): ResolvedWorker {
    const selected = this.#workerRegistry.select(task);
    if (this.#unusableWorkers.has(selected.worker))
      throw new Error(
        "Worker resource release failed; this worker cannot be reused.",
      );
    return selected;
  }

  #assertStarted(): void {
    if (this.#lifecycle !== "started") {
      throw new Error(
        `Worker hub runtime entrypoint is unavailable while ${this.#lifecycle}.`,
      );
    }
  }

  async #runRoutine(
    routine: RoutineState,
    context: RoutineContext,
    contextKey: string,
    node: NodeInfo,
    selected: ResolvedWorker = this.#resolvedWorkerForRoutine(routine),
    owned?: OwnedRoutine,
    options: { resume?: boolean } = {},
  ): Promise<TaskResult> {
    const task = routine.task;
    const workScope = owned?.scope;
    if (owned) owned.active = true;
    const writer = this.#routineDiagnosticsStore.forRoutine(
      routine.arcRunId,
      routine.role,
      routine.id,
    );
    const write = (operation: () => Promise<void>) =>
      this.#writeRunData(
        routine.arcRunId,
        operation,
        workScope?.stage === "trigger",
      );
    const diagnostics: RoutineDiagnostics = {
      writeText: (handle, value) =>
        write(() => writer.writeText(handle, value)),
      writeJson: (handle, value) =>
        write(() => writer.writeJson(handle, value)),
      appendText: (handle, value) =>
        write(() => writer.appendText(handle, value)),
      appendJsonl: (handle, value) =>
        write(() => writer.appendJsonl(handle, value)),
    };
    const backend = selected.backend;
    if (routine.backend !== backend) {
      throw new Error(
        `Routine ${routine.id} selected backend ${JSON.stringify(routine.backend)} but continuation retained ${JSON.stringify(backend)}.`,
      );
    }
    this.#logger.info("worker_hub.routine.selected", {
      routineId: routine.id,
      role: task.role,
      backend,
      arcRunId: task.arcRunId,
      kind: task.kind,
      slot: selected.slot,
      ...(task.kind === "semantic"
        ? {
            stage: task.stage,
            requestCount: task.requests.length,
          }
        : {}),
    });
    let finishInvocation: (() => void) | undefined;
    if (owned)
      owned.invocation = new Promise<void>((resolve) => {
        finishInvocation = resolve;
      });
    try {
      let report = await this.#withWorkerContext<RoutineReport | TaskResult>(
        selected.worker,
        routine.arcRunId,
        contextKey,
        async () => {
          try {
            if (
              owned &&
              (workerCancelled(workScope) ||
                (workScope?.stage === "trigger" &&
                  !this.#triggerWorkCurrent(
                    workScope.arcRunId,
                    workScope.frontierId,
                  )))
            )
              return this.#skipSupersededRoutine(owned);
            let report: RoutineReport;
            const scope = this.#effectsForRoutine(
              routine,
              backend,
              node,
              workScope,
            );
            try {
              const paused = await this.#pauseRequested(routine.arcRunId);
              if (workerCancelled(workScope) && owned) {
                return this.#skipSupersededRoutine(owned);
              }
              if (paused) {
                await this.#markRoutinePaused(routine, "routine-start", owned);
                if (workerCancelled(workScope) && owned)
                  return this.#skipSupersededRoutine(owned);
                return { status: "queued", routineId: routine.id };
              }
              this.#emitRoutineEvent(routine, backend, node, "routine:started");
              // Preparation shares the context serializer with invocation and
              // continuity writes; independent contexts can prepare concurrently.
              context = await this.#prepareRoutineContext(context);
              // Resumption consumes live provider state retained by this worker.
              if (!owned)
                throw new Error("Routine invocation has no frontier owner.");
              if (workerCancelled(workScope))
                return this.#skipSupersededRoutine(owned);
              if (options.resume) {
                context = {
                  ...context,
                  routineResume: routineResumeFor(owned.lastWorkerSuspension),
                };
              }
              const input: RoutineInput = {
                routine: describeRoutine(routine, contextKey),
                context,
                effects: scope.effects,
                diagnostics,
              };
              if (this.#unusableWorkers.has(selected.worker))
                throw new Error(
                  "Worker resource release failed; this worker cannot be reused.",
                );
              // Setup and context serialization may cross the deadline before
              // its timer is delivered. Check again at worker admission.
              if (
                workScope?.stage === "trigger" &&
                !this.#triggerWorkCurrent(
                  workScope.arcRunId,
                  workScope.frontierId,
                )
              )
                return this.#skipSupersededRoutine(owned);
              let rawReport: unknown;
              try {
                rawReport = await selected.worker.run(input);
              } catch (error) {
                rawReport = backendFailureReport(error);
              }
              report = await this.#validateReportForTask(
                rawReport,
                routine,
                diagnostics,
                backend,
              );
              owned.lastWorkerSuspension = report.suspension;
            } finally {
              scope.dispose();
            }

            return report;
          } finally {
            finishInvocation?.();
          }
        },
      );
      if ("status" in report) return report;
      if (workerCancelled(workScope) && owned) {
        this.#logger.info("worker_hub.routine.superseded", {
          routineId: routine.id,
          arcRunId: routine.arcRunId,
          ...flatReportLogFields(report),
        });
        return this.#skipSupersededRoutine(owned);
      }
      if (report.cancellation)
        report = backendFailureReport(
          new Error(
            "Worker returned superseded cancellation for current work.",
          ),
        );
      this.#applyBackendDetails(routine, report);
      if (report.suspension === "paused") {
        await this.#markRoutinePaused(routine, "in-turn", owned);
        if (workerCancelled(workScope) && owned)
          return this.#skipSupersededRoutine(owned);
        return { status: "queued", routineId: routine.id };
      }
      if (report.suspension === "capacity-limited") {
        const reason: CapacityLimit = { ...report.reason, backend };
        await this.#markRoutineCapacityLimited(
          routine,
          backend,
          node,
          reason,
          owned,
        );
        if (workerCancelled(workScope) && owned)
          return this.#skipSupersededRoutine(owned);
        return { status: "queued", routineId: routine.id };
      }
      if (report.suspension === "transport-lost") {
        const reason: TransportLoss = { ...report.reason, backend };
        await this.#markRoutineTransportLost(
          routine,
          backend,
          node,
          reason,
          owned,
        );
        if (workerCancelled(workScope) && owned)
          return this.#skipSupersededRoutine(owned);
        return { status: "queued", routineId: routine.id };
      }
      if (report.error === "unavailable") {
        return this.#skipRoutine(
          routine,
          node,
          report.code,
          report.message,
          backend,
        );
      }

      routine.status = "finished";
      routine.error =
        report.error === "failed"
          ? { code: report.code, message: report.message }
          : undefined;
      routine.updatedAt = new Date().toISOString();
      await this.#saveRoutine(routine);
      if (workerCancelled(workScope) && owned)
        return this.#skipSupersededRoutine(owned);
      this.#emitRoutineEvent(
        routine,
        backend,
        node,
        report.error === "failed" ? "routine:failed" : "routine:finished",
        {
          outcome: report.outcome,
          disposition: reportDisposition(report),
          error:
            report.error === "failed"
              ? { code: report.code, message: report.message }
              : undefined,
        },
      );
      const reportLog = flatReportLogFields(report);
      this.#logger.info("worker_hub.routine.finished", {
        routineId: routine.id,
        role: routine.role,
        status: routine.status,
        ...reportLog,
        error: routine.error,
        backendDetails: routine.backendDetails,
      });
      // A completed slot may be the last running worker of a parking batch.
      // The batch decides whether to publish a pause with a continuation.
      if (!workScope?.slots)
        await this.#reconcilePauseRequestedIfQuiescent(routine.arcRunId);
      return { status: "finished", routineId: routine.id, report };
    } catch (error) {
      this.#routineWorkers.delete(routine.id);
      // A failed backend disposal must still terminate the old routine's
      // local record; otherwise it remains a false running/resume owner.
      if (workerCancelled(workScope) && owned)
        await this.#skipSupersededRoutine(owned);
      throw error;
    } finally {
      finishInvocation?.();
      if (owned) {
        owned.active = false;
        if (scopeCancelled(workScope))
          await this.#clearSupersededControl(owned);
      }
      if (
        workerCancelled(workScope) ||
        routine.status === "finished" ||
        routine.status === "skipped"
      ) {
        this.#routineWorkers.delete(routine.id);
      }
    }
  }

  async #validateReportForTask(
    value: unknown,
    routine: RoutineState,
    diagnostics: RoutineDiagnostics,
    backend: BackendName,
  ): Promise<RoutineReport> {
    let report: RoutineReport;
    try {
      report = validateRoutineReport(value, "worker report");
    } catch (error) {
      return backendFailureReport(error);
    }
    const task = routine.task;
    if (task.kind !== "semantic" || report.outcome !== "completed") {
      return report;
    }
    const drift = recordSemanticReportDrift(
      this.#logger,
      "worker_hub.semantic_report_drift",
      {
        arcRunId: routine.arcRunId,
        routineId: routine.id,
        role: routine.role,
        backend,
        batchId: task.batchId,
      },
    );
    try {
      return validateCompletedSemanticReport(
        report,
        task,
        "worker report",
        drift.onDrift,
      );
    } catch (error) {
      return backendFailureReport(error);
    } finally {
      await drift.persist(diagnostics);
    }
  }

  #applyBackendDetails(routine: RoutineState, report: RoutineReport): void {
    if (!Object.prototype.hasOwnProperty.call(report, "backendDetails")) return;
    if (report.backendDetails === null) {
      delete routine.backendDetails;
      return;
    }
    if (report.backendDetails !== undefined) {
      routine.backendDetails = canonicalizeJsonValue(
        report.backendDetails,
        "worker report backendDetails",
      );
    }
  }

  #resolvedWorkerForRoutine(routine: RoutineState): ResolvedWorker {
    const selected = this.#routineWorkers.get(routine.id);
    if (!selected) {
      throw new Error(
        `Routine ${routine.id} has no retained same-process worker continuation.`,
      );
    }
    return selected.selected;
  }

  #newRoutine(task: Task, backend: BackendName): RoutineState {
    const now = new Date().toISOString();
    return {
      id: `routine:${randomUUID()}`,
      role: task.role,
      backend,
      arcRunId: task.arcRunId,
      status: "running",
      task,
      updatedAt: now,
    };
  }

  async #skipRoutine(
    routine: RoutineState,
    node: NodeInfo,
    code: string,
    detail: unknown,
    backend: BackendName = "fail",
  ): Promise<TaskResult> {
    const message =
      detail instanceof Error
        ? detail.message
        : typeof detail === "string"
          ? detail
          : String(detail);
    routine.status = "skipped";
    routine.error = { code, message };
    routine.updatedAt = new Date().toISOString();
    await this.#saveRoutine(routine);
    this.#emitRoutineEvent(routine, backend, node, "routine:skipped", {
      error: routine.error,
    });
    this.#logger.info("worker_hub.routine.skipped", {
      routineId: routine.id,
      role: routine.role,
      error: routine.error,
      backendDetails: routine.backendDetails,
    });
    return { status: "skipped", error: routine.error };
  }

  #effectsForRoutine(
    routine: RoutineState,
    backend: BackendName,
    node: NodeInfo,
    workScope?: FrontierWorkScope,
  ): RoutineEffectScope {
    const ownedAsks = new Map<string, AskResolverEntry>();
    // Provider tool-call ids are correlation metadata and can collide across
    // concurrent workers. The hub allocates the globally routed ask id and
    // separately tracks ownership so one routine cannot dispose another's ask.
    const allocateAskId = (): string => {
      let askId = randomUUID();
      while (this.#askResolvers.has(askId)) askId = randomUUID();
      return askId;
    };
    const registerAsk = (askId: string, entry: AskResolverEntry): void => {
      ownedAsks.set(askId, entry);
      this.#askResolvers.set(askId, entry);
    };
    const rejectAsk = (askId: string, error: Error): void => {
      const entry = ownedAsks.get(askId);
      if (!entry) return;
      if (this.#askResolvers.get(askId) === entry) {
        this.#askResolvers.delete(askId);
      }
      entry.release();
      entry.reject(error);
    };
    const emitOutbound = async (
      message: OutboundMessageInput,
    ): Promise<string | void> => {
      if (workerCancelled(workScope))
        throw new Error(scopeCancellationMessage(workScope));
      if (
        message.metadata &&
        Object.prototype.hasOwnProperty.call(message.metadata, "askId")
      ) {
        throw new Error("RoutineEffects.emit metadata.askId is hub-owned.");
      }
      if (message.situation.cause !== "question") {
        await this.#emit(
          {
            situation: {
              role: routine.role,
              audience: message.situation.audience ?? "originator",
              cause: message.situation.cause,
            },
            arcRunId: routine.arcRunId,
            content: message.content,
            metadata: message.metadata,
          },
          workScope,
        );
        return undefined;
      }

      const askId = allocateAskId();
      const toolCallId = readToolCallIdFromMetadata(message.metadata) ?? askId;
      const audienceName = message.situation.audience ?? "originator";
      const audience: InboundAudience = {
        name: audienceName,
        ...(audienceName === "originator" ? {} : { ofRole: routine.role }),
      };
      const outbound: OutboundMessage = {
        situation: {
          role: routine.role,
          audience: audienceName,
          cause: "question",
        },
        arcRunId: routine.arcRunId,
        content: message.content,
        metadata: { ...message.metadata, askId },
      };
      return new Promise<string>((resolve, reject) => {
        // Register before emitting because an in-process connector can deliver
        // the answer synchronously from its outbound callback.
        let entry: AskResolverEntry;
        entry = {
          cause: "question",
          arcRunId: routine.arcRunId,
          routineId: routine.id,
          outbound,
          scope: workScope,
          role: routine.role,
          audience,
          resolve: (answer) => resolve(answer.content),
          reject,
          isOwnerLive: () => ownedAsks.get(askId) === entry,
          release: () => {
            if (ownedAsks.get(askId) === entry) ownedAsks.delete(askId);
          },
        };
        registerAsk(askId, entry);
        void this.#emit(outbound, workScope)
          .then(() => {
            if (workerCancelled(workScope)) return;
            this.#emitBlockedEvent(routine, backend, node, {
              kind: "blocked:question",
              audience: audienceName,
              askId,
              toolCallId,
            });
          })
          .catch((error: unknown) => {
            rejectAsk(
              askId,
              error instanceof Error ? error : new Error(String(error)),
            );
          });
      });
    };
    const requestPermission: RoutineEffects["requestPermission"] = async (
      request,
    ) => {
      if (workerCancelled(workScope))
        throw new Error(scopeCancellationMessage(workScope));
      const askId = allocateAskId();
      const outbound: OutboundMessage = {
        situation: {
          role: routine.role,
          audience: PERMISSION_APPROVER_AUDIENCE,
          cause: PERMISSION_ASK_CAUSE,
        },
        arcRunId: routine.arcRunId,
        content: formatPermissionAskContent(
          routine.role,
          request.toolName,
          request.input,
        ),
        metadata: {
          askId,
          toolCallId: request.toolCallId,
          permissionAsk: {
            toolName: request.toolName,
            input: request.input,
          },
        },
      };
      return new Promise<PermissionVerdict>((resolve, reject) => {
        // As with questions, publish the resolver before outbound dispatch so
        // a synchronous permission answer cannot race ahead of registration.
        let entry: AskResolverEntry;
        entry = {
          cause: PERMISSION_ASK_CAUSE,
          arcRunId: routine.arcRunId,
          routineId: routine.id,
          outbound,
          scope: workScope,
          role: routine.role,
          audience: {
            name: PERMISSION_APPROVER_AUDIENCE,
            ofRole: routine.role,
          },
          resolve,
          reject,
          isOwnerLive: () => ownedAsks.get(askId) === entry,
          release: () => {
            if (ownedAsks.get(askId) === entry) ownedAsks.delete(askId);
          },
        };
        registerAsk(askId, entry);
        void this.#emit(outbound, workScope)
          .then(() => {
            if (workerCancelled(workScope)) return;
            this.#emitBlockedEvent(routine, backend, node, {
              kind: "blocked:permission",
              audience: PERMISSION_APPROVER_AUDIENCE,
              askId,
              toolCallId: request.toolCallId,
            });
          })
          .catch((error: unknown) => {
            rejectAsk(
              askId,
              error instanceof Error ? error : new Error(String(error)),
            );
          });
      });
    };

    return {
      effects: {
        emit: emitOutbound,
        requestPermission,
        logToolEvent: async (event) => {
          this.#appendRoutineToolEvent(routine, backend, node, event);
        },
        recordTokenUsage: async (tokenUsage) => {
          this.#appendRoutineUsageEvent(routine, backend, node, tokenUsage);
        },
        checkSignal: async () => {
          if (workerCancelled(workScope)) return { kind: "cancel" };
          const paused = await this.#pauseRequested(routine.arcRunId);
          if (workerCancelled(workScope)) return { kind: "cancel" };
          return paused ? { kind: "pause" } : undefined;
        },
      },
      dispose: () => {
        for (const [askId, entry] of [...ownedAsks]) {
          if (entry.routineId !== routine.id) continue;
          rejectAsk(
            askId,
            new Error(
              `Routine ${routine.id} ended before ask ${askId} resolved.`,
            ),
          );
        }
        ownedAsks.clear();
      },
    };
  }

  async #ensureWorkspaceDirectory(workspacePath: string): Promise<void> {
    await mkdir(workspacePath, { recursive: true });
  }

  /** Supply an existing directory for every worker entry. */
  async #prepareRoutineContext(
    context: RoutineContext,
  ): Promise<RoutineContext> {
    this.#assertStarted();
    await this.#ensureWorkspaceDirectory(context.workspacePath);
    return context;
  }

  async #nodeInfoForTask(task: Task): Promise<NodeInfo> {
    const ref = taskSourceRef(task);
    return this.#arcHost.nodeInfoForRef(ref, task.arcRunId);
  }

  /**
   * Register a connector-owned handler for one outbound situation.
   *
   * Each of `role`, `audience`, and `cause` may be the literal `"*"` to mean
   * "match any value at this slot." A registration with no wildcards matches
   * only exact `{ role, audience, cause }` triples. Wildcards on multiple
   * dimensions compose naturally — an outbound fires every registered
   * handler whose situation matches under exact-or-wildcard semantics on
   * each dimension. The returned function unregisters this handler.
   */
  registerOutboundHandler(
    situation: OutboundSituation,
    handler: OutboundMessageHandler,
  ): () => void {
    this.#assertStarted();
    const path = [situation.role, situation.audience, situation.cause];
    const leaf = ensureOutboundNode(this.#outboundRoot, path);
    const handlers = leaf.handlers ?? new Set<OutboundMessageHandler>();
    handlers.add(handler);
    leaf.handlers = handlers;
    return () => {
      handlers.delete(handler);
      pruneOutboundPath(this.#outboundRoot, path, leaf);
    };
  }

  /**
   * List the run's live question and permission asks whose situation matches,
   * under the exact-or-`"*"` rule of `registerOutboundHandler`, in registration
   * order. Each entry is the outbound message the ask was dispatched with. An
   * ask that is settled, released by supersession, or disposed with its
   * routine is absent, so the result is empty while no work scope exists.
   */
  listAsks(
    arcRunId: ArcRunId,
    situation: OutboundSituation,
  ): OutboundMessage[] {
    this.#assertStarted();
    const asks: OutboundMessage[] = [];
    for (const entry of this.#askResolvers.values()) {
      if (
        entry.arcRunId === arcRunId &&
        situationMatches(situation, entry.outbound.situation)
      )
        asks.push(structuredClone(entry.outbound));
    }
    return asks;
  }

  async #emit(
    message: OutboundMessage,
    scope?: FrontierWorkScope,
  ): Promise<void> {
    if (workerCancelled(scope))
      throw new Error(scopeCancellationMessage(scope));
    await this.#drainQueue(
      [{ kind: "connector-outbound", message, scope }],
      "background",
    );
  }

  async #emitNow(
    message: OutboundMessage,
    scope?: FrontierWorkScope,
  ): Promise<void> {
    if (workerCancelled(scope))
      throw new Error(scopeCancellationMessage(scope));
    this.#logger.info("worker_hub.outbound.emitted", {
      domain: "messaging",
      arcRunId: message.arcRunId,
      situation: message.situation,
      metadata: message.metadata,
    });
    this.#logger.debug("worker_hub.outbound.content", {
      domain: "messaging",
      arcRunId: message.arcRunId,
      content: previewLogValue(message.content),
    });
    const audienceName = message.situation.audience;
    await this.#recordMessage(message.arcRunId, {
      from: { kind: "role", role: message.situation.role },
      to: {
        kind: "audience",
        name: audienceName,
        ...(audienceName === "originator"
          ? {}
          : { ofRole: message.situation.role }),
      },
      content: outboundContentToDialogText(message.content),
    });
    if (workerCancelled(scope))
      throw new Error(scopeCancellationMessage(scope));
    await this.#dispatchOutbound(message);
  }

  async #dispatchOutbound(message: OutboundMessage): Promise<void> {
    const handlers: OutboundMessageHandler[] = [];
    collectOutboundHandlers(
      this.#outboundRoot,
      [
        message.situation.role,
        message.situation.audience,
        message.situation.cause,
      ],
      handlers,
    );
    if (handlers.length === 0) {
      if (readToolCallIdFromMetadata(message.metadata) !== undefined) {
        throw new Error(
          `No outbound handler registered for ${message.situation.role}/${message.situation.audience}/${message.situation.cause}.`,
        );
      }
      return;
    }
    await Promise.all(handlers.map((handler) => handler(message)));
  }

  async #settleAskAnswer(
    arcRunId: ArcRunId,
    askId: string,
    message: InboundMessage,
    submission?: SubmissionState,
  ): Promise<"settled" | "invalid" | "missing"> {
    const entry = this.#askResolvers.get(askId);
    if (!entry || entry.arcRunId !== arcRunId) return "missing";
    if (
      entry.scope?.stage === "trigger" &&
      !this.#triggerStepAvailable(arcRunId, entry.scope.frontierId)
    )
      return "missing";

    const verdict =
      entry.cause === PERMISSION_ASK_CAUSE
        ? readPermissionVerdict(message)
        : undefined;
    if (entry.cause === PERMISSION_ASK_CAUSE && verdict === undefined) {
      return "invalid";
    }

    // Taking the map entry is the claim. No await may occur before this delete.
    if (submission?.controller.signal.aborted || this.#lifecycle !== "started")
      return "missing";
    this.#askResolvers.delete(askId);
    if (submission) submission.answerClaimed = true;

    if (entry.cause === PERMISSION_ASK_CAUSE) {
      entry.release();
      entry.resolve(verdict!);
      try {
        this.#logger.info("worker_hub.permission.resolved", {
          domain: "messaging",
          arcRunId,
          askId,
          decision: verdict!.decision,
        });
        this.#logInboundAccepted(arcRunId, message);
      } catch {
        // Accepted-resolution logging is best-effort after settlement.
      }
      return "settled";
    }

    try {
      await this.#recordMessage(
        arcRunId,
        answerHistoryMessage(message.content, entry.audience, entry.role),
      );
    } catch (error) {
      if (
        entry.isOwnerLive() &&
        !workerCancelled(entry.scope) &&
        this.#lifecycle === "started" &&
        !this.#askResolvers.has(askId)
      ) {
        this.#askResolvers.set(askId, entry);
      } else {
        if (entry.scope) this.#publishAskInvalidation(entry.scope, [askId]);
        entry.release();
        entry.reject(new Error(`Answer ${askId} outlived its owning routine.`));
      }
      throw error;
    }

    if (
      !entry.isOwnerLive() ||
      workerCancelled(entry.scope) ||
      this.#lifecycle !== "started"
    ) {
      if (entry.scope) this.#publishAskInvalidation(entry.scope, [askId]);
      entry.release();
      entry.reject(new Error(`Answer ${askId} outlived its owning routine.`));
      throw new Error(
        `Routine ${entry.routineId} ended while answer ${askId} was committing.`,
      );
    }
    entry.release();
    entry.resolve(message);
    try {
      this.#logger.info("worker_hub.answer.resolved", {
        domain: "messaging",
        arcRunId,
        askId,
        cause: entry.cause,
      });
      this.#logInboundAccepted(arcRunId, message);
    } catch {
      // Accepted-resolution logging is best-effort after settlement.
    }
    return "settled";
  }

  #rejectInbound(
    channel: HotAsyncQueue<InboundLifecycleEvent> | undefined,
    message: string,
    details: Record<string, unknown>,
  ): void {
    try {
      this.#logger.info("worker_hub.inbound.rejected", {
        domain: "messaging",
        ...details,
      });
    } catch {
      // Rejection logging is best-effort.
    }
    channel?.push({ kind: "rejected", reason: message });
  }

  #rejectAllAsks(error: Error): void {
    for (const [askId, entry] of [...this.#askResolvers]) {
      if (this.#askResolvers.get(askId) !== entry) continue;
      this.#askResolvers.delete(askId);
      entry.release();
      entry.reject(error);
    }
  }

  /** Read controlled view for one Arc run. */
  async getExecutionControlView(
    arcRunId: ArcRunId,
  ): Promise<ExecutionControlView> {
    this.#assertStarted();
    return this.#executionControlView(
      arcRunId,
      await this.#arcHost.getRunView(arcRunId),
    );
  }

  async #executionControlView(
    arcRunId: ArcRunId,
    run: ArcRunView | undefined,
  ): Promise<ExecutionControlView> {
    if (isInactiveRun(run)) {
      return { status: "inactive", arcRunId };
    }
    const control = await this.#executionControlFor(arcRunId);
    const park = await this.#hostOrHubPark(run, control);
    if (park) return park;
    if (
      control.status !== "capacity-limited" &&
      control.status !== "transport-lost"
    ) {
      return executionControlView(control);
    }
    // Transport losses are always retryable; capacity blocks only when transient.
    const retryable =
      control.status === "transport-lost" ||
      isTransientCapacity(control.capacityReason.reason);
    const view = executionControlView(control);
    const autoRetry = this.#autoRetryView(arcRunId, retryable);
    return autoRetry ? { ...view, autoRetry } : view;
  }

  /**
   * The host or hub park of an active actioning run whose stored control says
   * it is executing while nothing in this process executes it, or `undefined`
   * when the stored status stands. Checks run in order: live work, a lap
   * failure, an uncaught interruption, then whether this hub has run the run
   * since it started.
   */
  async #hostOrHubPark(
    run: ArcRunView | undefined,
    control: ExecutionControlState,
  ): Promise<
    | Extract<
        ExecutionControlView,
        { status: "internal-error" | "uncaught-interruption" | "hub-restarted" }
      >
    | undefined
  > {
    if (run?.stage !== "actioning" || run.lifecycle !== "active") return;
    if (control.status !== "running" && control.status !== "pauseRequested")
      return;
    if (this.#initialRunViews) await this.#initialRunViews;
    const { arcRunId } = control;
    if (this.#workScopes.has(arcRunId)) return;
    const failure = this.#lapFailures.get(arcRunId);
    if (failure)
      return {
        arcRunId,
        status: "internal-error",
        error: { message: failure.message },
        failedAt: failure.failedAt,
        updatedAt: control.updatedAt,
      };
    const interruption = this.#uncaughtInterruptions.get(arcRunId);
    if (interruption)
      return {
        arcRunId,
        status: "uncaught-interruption",
        interruption: { ...interruption },
        updatedAt: control.updatedAt,
      };
    if (
      !this.#runsSinceStart.has(arcRunId) &&
      (run.generation === undefined ||
        this.#inheritedGenerations.get(arcRunId) === run.generation)
    )
      return {
        arcRunId,
        status: "hub-restarted",
        updatedAt: control.updatedAt,
      };
    return;
  }

  /**
   * Project the in-memory auto-retry state for a parked run, or `undefined` when
   * auto-retry does not apply (disabled, or a non-retryable park such as a hard
   * `token usage limit` that only a billing action resolves). When it applies,
   * `pending` is true while the next attempt is scheduled and false while one is
   * in flight or the cap is spent.
   */
  #autoRetryView(
    arcRunId: ArcRunId,
    retryable: boolean,
  ): ParkAutoRetry | undefined {
    if (!this.#capacityRetry.enabled || !retryable) {
      return undefined;
    }
    const entry = this.#capacityRetries.get(arcRunId);
    return {
      pending: entry?.nextAttemptAt !== undefined,
      attempt: entry?.attempts ?? 0,
      maxAttempts: this.#capacityRetry.maxAttempts,
      ...(entry?.nextAttemptAt !== undefined
        ? { nextAttemptAt: entry.nextAttemptAt }
        : {}),
    };
  }

  /** Reclaim an owned run once it is paused, parked or inactive. */
  async removeRun(arcRunId: ArcRunId): Promise<RemoveRunResult> {
    this.#assertStarted();
    return this.#shareRemoval(arcRunId, this.#removalRetries.has(arcRunId));
  }

  async #shareRemoval(
    arcRunId: ArcRunId,
    frozen: boolean,
  ): Promise<RemoveRunResult> {
    const pending = this.#runRemovals.get(arcRunId);
    if (pending) {
      const result = await pending;
      return result.outcome === "removed"
        ? { outcome: "missing", arcRunId }
        : result;
    }
    const attempt = this.#removeRun(arcRunId, frozen).finally(() => {
      this.#runRemovals.delete(arcRunId);
    });
    this.#runRemovals.set(arcRunId, attempt);
    return attempt;
  }

  async #freezeForRemoval(arcRunId: ArcRunId) {
    return this.#controlMutations.run(arcRunId, async () => {
      for (;;) {
        const run = await this.#arcHost.getRunView(arcRunId);
        if (run && run.stage !== "actioning") return "missing";
        if (run) {
          const { status } = await this.#executionControlView(arcRunId, run);
          if (status === "running" || status === "pauseRequested")
            return "in-use";
        }
        const { outcome } = await this.#arcHost.freezeRun(
          arcRunId,
          run ?? null,
        );
        if (outcome !== "changed") return outcome;
      }
    });
  }

  async #removeRun(
    arcRunId: ArcRunId,
    frozen: boolean,
  ): Promise<RemoveRunResult> {
    try {
      if (!frozen) {
        const outcome = await this.#freezeForRemoval(arcRunId);
        if (outcome !== "frozen") return { outcome, arcRunId };
        frozen = true;
      }
      await this.#reclaimHubData(arcRunId);
      const result = await this.#arcHost.removeRun(arcRunId);
      this.#removalRetries.get(arcRunId)?.cancel();
      this.#removalRetries.delete(arcRunId);
      return result;
    } catch (error) {
      if (frozen) this.#scheduleRemovalRetry(arcRunId);
      throw error;
    }
  }

  async #recoverRemoval(arcRunId: ArcRunId): Promise<void> {
    if (this.#lifecycle !== "started") return;
    try {
      await this.#shareRemoval(arcRunId, true);
    } catch (error) {
      if (!this.#removalRetries.has(arcRunId))
        this.#scheduleRemovalRetry(arcRunId);
      this.#logger.info("worker_hub.run.cleanup_failed", {
        arcRunId,
        message: String(error),
      });
    }
  }

  #scheduleRemovalRetry(arcRunId: ArcRunId): void {
    if (this.#lifecycle !== "started") return;
    const previous = this.#removalRetries.get(arcRunId);
    previous?.cancel();
    const delayMs = previous ? Math.min(previous.delayMs * 2, 60_000) : 1000;
    const cancel = scheduleRetryTimer(
      () => void this.#recoverRemoval(arcRunId),
      delayMs,
    );
    this.#removalRetries.set(arcRunId, { delayMs, cancel });
  }

  async #reclaimHubData(arcRunId: ArcRunId): Promise<void> {
    const scope = this.#workScopes.get(arcRunId);
    if (scope) await this.#releaseScope(scope);
    this.#clearCapacityRetry(arcRunId);
    this.#pausedContinuations.delete(arcRunId);
    this.#moduleEffects.delete(arcRunId);
    this.#laps.delete(arcRunId);
    this.#lapFailures.delete(arcRunId);
    this.#uncaughtInterruptions.delete(arcRunId);
    this.#runsSinceStart.delete(arcRunId);
    this.#inheritedGenerations.delete(arcRunId);

    await Promise.allSettled(this.#runWrites.get(arcRunId) ?? []);
    await this.#controlMutations.run(arcRunId, () =>
      this.#routineStore.deleteRunData(arcRunId),
    );
    await this.#routineDiagnosticsStore.deleteRunData(arcRunId);
  }

  /** Admit writes from a worker scope or a visible run. */
  async #writeRunData(
    arcRunId: ArcRunId,
    write: () => Promise<void>,
    triggerProbe = false,
  ): Promise<void> {
    // A trigger worker runs under a probe ID, distinct from every activation it admits.
    if (triggerProbe) return write();
    const scope = this.#workScopes.get(arcRunId);
    const operation = (async () => {
      if (
        (scope && !scope.released) ||
        (await this.#arcHost.getRunView(arcRunId))
      )
        await write();
    })();
    return this.#trackRunWrite(arcRunId, operation);
  }

  /** Let reclamation drain writes admitted before freeze. */
  async #trackRunWrite(
    arcRunId: ArcRunId,
    operation: Promise<void>,
  ): Promise<void> {
    const writers = this.#runWrites.get(arcRunId) ?? new Set<Promise<void>>();
    writers.add(operation);
    this.#runWrites.set(arcRunId, writers);
    try {
      await operation;
    } finally {
      writers.delete(operation);
      if (!writers.size) this.#runWrites.delete(arcRunId);
    }
  }

  #saveRoutine(routine: RoutineState): Promise<void> {
    return this.#writeRunData(
      routine.arcRunId,
      () => this.#routineStore.putRoutine(routine),
      routine.task.kind === "semantic" && routine.task.stage === "trigger",
    );
  }

  #recordMessage(arcRunId: ArcRunId, entry: HistoryMessage): Promise<void> {
    return this.#writeRunData(arcRunId, () =>
      this.#arcHost.recordMessage(arcRunId, entry),
    );
  }

  /** Request a cooperative pause for one Arc run. */
  async requestPause(arcRunId: ArcRunId): Promise<RequestPauseResult> {
    this.#assertStarted();
    const updated = await this.#controlMutations.run(arcRunId, async () => {
      const run = await this.#arcHost.getRunView(arcRunId);
      if (isInactiveRun(run)) {
        return { outcome: "inactive" as const, arcRunId };
      }
      if (run?.stage !== "actioning") {
        return { outcome: "missing" as const, arcRunId };
      }
      const existing = await this.#executionControlFor(arcRunId);
      const park = await this.#hostOrHubPark(run, existing);
      if (park) return { outcome: "not-running" as const, control: park };
      if (existing.status === "pauseRequested") {
        return {
          outcome: "duplicate-request" as const,
          control: executionControlView(existing),
        };
      }
      if (existing.status !== "running") {
        // The run is already paused or parked, so there is no running routine to
        // pause. For a park (capacity-limited / transport-lost) this is also load
        // bearing: overwriting the control would destroy the park's durable resume
        // pointer. The caller reads control.status for the specific state.
        return {
          outcome: "not-running" as const,
          control: executionControlView(existing),
        };
      }

      const now = new Date().toISOString();
      const runningRoutines = await this.#runningRoutines(arcRunId);
      const controlRoutineId =
        runningRoutines.length === 1 ? runningRoutines[0]?.id : undefined;
      const control: Extract<
        ExecutionControlState,
        { status: "pauseRequested" | "paused" }
      > =
        runningRoutines.length > 0 || this.#workScopes.get(arcRunId)?.parking
          ? {
              arcRunId,
              status: "pauseRequested",
              requestedAt: now,
              updatedAt: now,
            }
          : {
              arcRunId,
              status: "paused",
              pausedAt: now,
              updatedAt: now,
            };
      await this.#routineStore.putExecutionControl(control);
      this.#emitControlEvent(
        arcRunId,
        control.status === "pauseRequested"
          ? "control:pause-requested"
          : "control:paused",
        controlRoutineId,
      );
      return {
        outcome: "requested" as const,
        control: executionControlView(control),
        controlState: control,
      };
    });
    if (updated.outcome !== "requested") return updated;
    const { controlState: control } = updated;

    this.#logger.info("worker_hub.pause.requested", {
      arcRunId,
      status: control.status,
    });
    if (control.status === "paused") {
      this.#logger.info("worker_hub.pause.paused", {
        arcRunId,
        status: control.status,
      });
    }
    return {
      outcome: "requested",
      control: executionControlView(control),
    };
  }

  /**
   * Resume one paused or parked Arc run. Uses the exact continuation when this
   * process still holds one, and otherwise rebuilds the run from durable state.
   */
  async resume(arcRunId: ArcRunId): Promise<ResumeResult> {
    this.#assertStarted();
    return this.#resumeRun(arcRunId, { auto: false });
  }

  /**
   * Resume a paused or capacity-limited run. `auto` distinguishes the scheduled
   * capacity retry from a user-initiated resume: a manual resume resets the
   * auto-retry attempt counter (a human has taken over), an auto resume keeps it
   * so the backoff cap still bounds the retry loop.
   */
  async #resumeRun(
    arcRunId: ArcRunId,
    { auto }: { auto: boolean },
  ): Promise<ResumeResult> {
    const continuation = this.#pausedContinuations.get(arcRunId);
    try {
      return await this.#resumeCurrentRun(arcRunId, auto, continuation);
    } catch (error) {
      await this.#recordLapFailure(arcRunId, error, continuation?.scope);
      this.#failContinuation(continuation, error);
      throw error;
    }
  }

  async #resumeCurrentRun(
    arcRunId: ArcRunId,
    auto: boolean,
    continuation: PausedRoutineContinuation | undefined,
  ): Promise<ResumeResult> {
    const accepted = await this.#controlMutations.run(arcRunId, async () => {
      const run = await this.#arcHost.getRunView(arcRunId);
      if (isInactiveRun(run)) {
        this.#clearCapacityRetry(arcRunId);
        return { outcome: "inactive" as const, arcRunId };
      }
      const existing = await this.#executionControlFor(arcRunId);
      // Trigger-stage provider parks can precede persisted execution. Their
      // captured continuation establishes readiness, after lifecycle eligibility.
      const parked =
        existing.status === "capacity-limited" ||
        existing.status === "transport-lost";
      if (
        run?.stage !== "actioning" &&
        !(parked && continuation?.stage === "trigger")
      ) {
        this.#clearCapacityRetry(arcRunId);
        return { outcome: "missing" as const, arcRunId };
      }
      // A host or hub park, or a pause or worker park whose continuation this
      // process no longer holds, resumes by rebuilding the run. With live work, the
      // continuation is still to be stored, so the resume is not ready yet.
      let rebuild = (await this.#hostOrHubPark(run, existing)) !== undefined;
      if (!rebuild && existing.status === "running") {
        return {
          outcome: "not-paused" as const,
          control: executionControlView(existing),
        };
      }
      if (parked && !continuation) {
        if (this.#workScopes.has(arcRunId)) {
          this.#logger.info("worker_hub.routine.park.resume_not_ready", {
            arcRunId,
            status: existing.status,
            parkedRoutineId: parkedRoutineId(existing),
          });
          this.#clearCapacityRetry(arcRunId);
          return {
            outcome: "not-ready" as const,
            control: executionControlView(existing),
          };
        }
        rebuild = true;
      }
      if (
        existing.status === "paused" &&
        existing.pausedRoutineId !== undefined &&
        !this.#routineWorkers.has(existing.pausedRoutineId) &&
        !continuation
      ) {
        if (this.#workScopes.has(arcRunId)) {
          this.#logger.info("worker_hub.routine.pause.resume_not_ready", {
            arcRunId,
            pausedRoutineId: existing.pausedRoutineId,
          });
          return {
            outcome: "not-ready" as const,
            control: executionControlView(existing),
          };
        }
        rebuild = true;
      }
      const running: Extract<ExecutionControlState, { status: "running" }> = {
        arcRunId,
        status: "running",
        updatedAt: new Date().toISOString(),
      };
      await this.#routineStore.putExecutionControl(running);
      this.#lapFailures.delete(arcRunId);
      this.#uncaughtInterruptions.delete(arcRunId);
      this.#runsSinceStart.add(arcRunId);
      this.#inheritedGenerations.delete(arcRunId);
      this.#emitControlEvent(
        arcRunId,
        "control:resumed",
        rebuild
          ? undefined
          : existing.status === "paused"
            ? existing.pausedRoutineId
            : parkedRoutineId(existing),
      );
      return { outcome: "resumed" as const, existing, running, rebuild };
    });
    if (accepted.outcome !== "resumed") return accepted;
    const { existing, running, rebuild } = accepted;

    // Stop any pending auto-retry timer; a manual resume also resets the count.
    const retry = this.#capacityRetries.get(arcRunId);
    if (retry) {
      retry.cancel();
      if (auto) {
        // The scheduled attempt is now in flight: keep the count, drop the
        // next-attempt time so the view reports it retrying rather than pending.
        this.#capacityRetries.set(arcRunId, {
          attempts: retry.attempts,
          cancel: () => {},
        });
      } else {
        this.#capacityRetries.delete(arcRunId);
      }
    }

    const resumeRoutineId = rebuild
      ? undefined
      : existing.status === "paused"
        ? existing.pausedRoutineId
        : parkedRoutineId(existing);

    this.#logger.info("worker_hub.pause.resumed", { arcRunId });

    await this.#run(arcRunId, () => {
      for (const delivery of this.#moduleEffects.get(arcRunId) ?? [])
        delivery.attemptedFrontierId = undefined;
      return this.#drainQueue(
        [{ kind: "module-effects", arcRunId }],
        "background",
      );
    });
    if (continuation?.scope && scopeCancelled(continuation.scope))
      return { outcome: "resumed", control: executionControlView(running) };
    const scope = continuation?.scope;
    if (scope?.slots && scope.event) {
      this.#pausedContinuations.delete(arcRunId);
      scope.dispatched = false;
      this.#scheduleRun(arcRunId, [{ ...scope.event, openedBy: "resume" }]);
    } else if (resumeRoutineId) {
      await this.#resumeParkedRoutine(resumeRoutineId, continuation);
    } else {
      // The rebuild step. Without live work, routines no execution owns are
      // retired before `begin` rebuilds the run from durable state; with live
      // work, `begin` returns the retained frontier and nothing redispatches.
      await this.#run(arcRunId, async () => {
        if (!this.#workScopes.has(arcRunId))
          await this.#skipOrphanedRoutines(arcRunId);
        const steps = await this.#arcHost.begin({ arcRunId });
        // Install begin's frontier before host module outcomes queued during setup.
        await this.#drainQueue(
          steps.map((hostStep) => ({
            kind: "host-step" as const,
            hostStep,
            step: 0,
            openedBy: "resume" as const,
          })),
          "background",
        );
      });
    }
    return { outcome: "resumed", control: executionControlView(running) };
  }

  async #executionControlFor(
    arcRunId: ArcRunId,
  ): Promise<ExecutionControlState> {
    return (
      (await this.#routineStore.getExecutionControl(arcRunId)) ?? {
        arcRunId,
        status: "running",
        updatedAt: new Date().toISOString(),
      }
    );
  }

  async #runningRoutines(arcRunId: ArcRunId): Promise<RoutineState[]> {
    const routines: RoutineState[] = [];
    for await (const routine of this.#routineStore.listRoutines(arcRunId)) {
      if (routine.status === "running") routines.push(routine);
    }
    return routines;
  }

  /**
   * Skip the run's unfinished routine records that no live execution owns,
   * before a rebuild dispatches their work again. A retiring routine is left to
   * its own skip.
   */
  async #skipOrphanedRoutines(arcRunId: ArcRunId): Promise<void> {
    const orphans: RoutineState[] = [];
    for await (const routine of this.#routineStore.listRoutines(arcRunId)) {
      if (
        (routine.status === "running" ||
          routine.status === "paused" ||
          routine.status === "capacity-limited" ||
          routine.status === "transport-lost") &&
        !this.#routineWorkers.has(routine.id) &&
        ![...this.#retiringRoutines].some(
          (owned) => owned.routine.id === routine.id,
        )
      )
        orphans.push(routine);
    }
    for (const routine of orphans) {
      await this.#skipRoutine(
        routine,
        await this.#nodeInfoForTask(routine.task),
        "execution-lost",
        "No live execution owns this routine; resume rebuilt the run.",
        routine.backend,
      );
    }
  }

  async #pauseRequested(arcRunId: ArcRunId): Promise<boolean> {
    if (this.#workScopes.get(arcRunId)?.parking) return true;
    const control = await this.#executionControlFor(arcRunId);
    return control.status !== "running";
  }

  async #markRoutinePaused(
    routine: RoutineState,
    origin: PausedRoutineOrigin,
    owned?: OwnedRoutine,
  ): Promise<void> {
    if (owned?.scope.slots) {
      owned.scope.parking = true;
      owned.pauseOrigin = origin;
      routine.status = "paused";
      routine.updatedAt = new Date().toISOString();
      await this.#saveRoutine(routine);
      return;
    }
    await this.#publishPause(routine, origin, owned);
  }

  async #publishPause(
    routine: RoutineState,
    origin: PausedRoutineOrigin,
    owned?: OwnedRoutine,
  ): Promise<void> {
    const paused = await this.#controlMutations.run(
      routine.arcRunId,
      async () => {
        const control = await this.#executionControlFor(routine.arcRunId);
        if (
          scopeCancelled(owned?.scope) ||
          control.status === "capacity-limited" ||
          control.status === "transport-lost"
        )
          return;
        if (owned) owned.controlBeforeSuspension = control;
        const now = new Date().toISOString();
        const paused: ExecutionControlState =
          control.status === "paused"
            ? {
                ...control,
                pausedRoutineId: control.pausedRoutineId ?? routine.id,
                pausedRoutineOrigin: control.pausedRoutineOrigin ?? origin,
                updatedAt: now,
              }
            : {
                arcRunId: routine.arcRunId,
                status: "paused",
                requestedAt:
                  control.status === "pauseRequested"
                    ? control.requestedAt
                    : undefined,
                pausedAt: now,
                pausedRoutineId: routine.id,
                pausedRoutineOrigin: origin,
                updatedAt: now,
              };
        await this.#routineStore.putExecutionControl(paused);
        if (owned && scopeCancelled(owned?.scope)) {
          await this.#clearSupersededControlUnderMutation(owned);
          return;
        }
        routine.status = "paused";
        routine.updatedAt = now;
        await this.#saveRoutine(routine);
        if (!scopeCancelled(owned?.scope))
          this.#emitControlEvent(
            routine.arcRunId,
            "control:paused",
            routine.id,
          );
        return paused;
      },
    );
    if (!paused || scopeCancelled(owned?.scope)) return;

    this.#logger.info("worker_hub.pause.paused", {
      arcRunId: routine.arcRunId,
      status: paused.status,
    });
  }

  async #markRoutineCapacityLimited(
    routine: RoutineState,
    backend: BackendName,
    node: NodeInfo,
    capacityReason: CapacityLimit,
    owned?: OwnedRoutine,
  ): Promise<void> {
    const now = new Date().toISOString();
    await this.#parkRoutine(
      routine,
      {
        arcRunId: routine.arcRunId,
        status: "capacity-limited",
        capacityLimitedAt: now,
        capacityLimitedRoutineId: routine.id,
        capacityReason,
        updatedAt: now,
      },
      () =>
        this.#emitRoutineCapacityLimitedEvent(
          routine,
          backend,
          node,
          capacityReason,
        ),
      owned,
    );
  }

  async #markRoutineTransportLost(
    routine: RoutineState,
    backend: BackendName,
    node: NodeInfo,
    transportReason: TransportLoss,
    owned?: OwnedRoutine,
  ): Promise<void> {
    const now = new Date().toISOString();
    await this.#parkRoutine(
      routine,
      {
        arcRunId: routine.arcRunId,
        status: "transport-lost",
        transportLostAt: now,
        transportLostRoutineId: routine.id,
        transportReason,
        updatedAt: now,
      },
      () =>
        this.#emitRoutineTransportLostEvent(
          routine,
          backend,
          node,
          transportReason,
        ),
      owned,
    );
  }

  async #parkRoutine(
    routine: RoutineState,
    control: ProviderPark["control"],
    emitEvent: () => void,
    owned?: OwnedRoutine,
  ): Promise<void> {
    const park = { routine, control, emitEvent, owned };
    if (owned?.scope.slots) {
      owned.scope.parking = true;
      owned.providerPark = park;
      routine.status = control.status;
      routine.updatedAt = control.updatedAt;
      await this.#saveRoutine(routine);
      return;
    }
    await this.#publishProviderParks([park]);
  }

  /** Resume covers the whole run. A hard limit wins, then the longest delay. */
  async #publishProviderParks(parks: ProviderPark[]): Promise<void> {
    let selected = parks[0]!;
    const { arcRunId } = selected.routine;
    const attempt = (this.#capacityRetries.get(arcRunId)?.attempts ?? 0) + 1;
    let delayMs: number | undefined = 0;
    for (const park of parks) {
      const { control } = park;
      const capacity =
        control.status === "capacity-limited"
          ? control.capacityReason
          : undefined;
      if (capacity && !isTransientCapacity(capacity.reason)) {
        selected = park;
        delayMs = undefined;
        break;
      }
      const delay = this.#capacityRetryDelayMs(capacity?.retryAfterMs, attempt);
      if (delay > delayMs) {
        selected = park;
        delayMs = delay;
      }
    }
    const { routine, control, owned } = selected;
    // Publish one run control and all routine events. A pending manual pause
    // still suppresses automatic resume.
    const pauseDesired = await this.#controlMutations.run(
      routine.arcRunId,
      async () => {
        const prior = await this.#executionControlFor(routine.arcRunId);
        if (scopeCancelled(owned?.scope)) return undefined;
        if (owned) owned.controlBeforeSuspension = prior;
        await this.#routineStore.putExecutionControl(control);
        if (owned && scopeCancelled(owned?.scope)) {
          await this.#clearSupersededControlUnderMutation(owned);
          return undefined;
        }
        if (!owned?.scope.slots) {
          routine.status = control.status;
          routine.updatedAt = control.updatedAt;
          await this.#saveRoutine(routine);
          if (scopeCancelled(owned?.scope)) return undefined;
        }
        for (const park of parks) park.emitEvent();
        this.#appendWorkEvent(() =>
          control.status === "capacity-limited"
            ? {
                kind: "control:parked",
                arcRunId: routine.arcRunId,
                status: control.status,
                capacityReason: control.capacityReason,
              }
            : {
                kind: "control:parked",
                arcRunId: routine.arcRunId,
                status: control.status,
                transportReason: control.transportReason,
              },
        );
        return prior.status === "paused" || prior.status === "pauseRequested";
      },
    );
    if (pauseDesired === undefined || scopeCancelled(owned?.scope)) return;
    this.#logger.info("worker_hub.routine.park.parked", {
      arcRunId: routine.arcRunId,
      routineId: routine.id,
      status: control.status,
      pauseDesired,
    });

    if (pauseDesired) {
      this.#logger.info("worker_hub.routine.park.pause_pending", {
        arcRunId: routine.arcRunId,
        routineId: routine.id,
        status: control.status,
      });
      return;
    }
    if (delayMs !== undefined) this.#scheduleRetry(arcRunId, attempt, delayMs);
  }

  /**
   * Schedule a deferred auto-resume for a retryable park, bounded by
   * `maxAttempts` consecutive tries. A non-retryable park (a hard
   * `token usage limit`) is never retried — it would only re-block. Backoff uses
   * the provider `retryAfterMs` when present, else exponential off the base.
   */
  #scheduleRetry(arcRunId: ArcRunId, attempts: number, delayMs: number): void {
    if (!this.#capacityRetry.enabled) return;
    this.#capacityRetries.get(arcRunId)?.cancel();
    if (attempts > this.#capacityRetry.maxAttempts) {
      this.#capacityRetries.set(arcRunId, { attempts, cancel: () => {} });
      this.#logger.info("worker_hub.routine.park.retry_exhausted", {
        arcRunId,
        attempts: attempts - 1,
      });
      return;
    }

    const nextAttemptAt = new Date(Date.now() + delayMs).toISOString();
    const cancel = this.#capacityRetry.schedule(() => {
      void this.#resumeRun(arcRunId, { auto: true }).catch((error: unknown) => {
        this.#logger.info("worker_hub.routine.park.retry_failed", {
          arcRunId,
          message: error instanceof Error ? error.message : String(error),
        });
      });
    }, delayMs);
    this.#capacityRetries.set(arcRunId, { attempts, cancel, nextAttemptAt });
    this.#logger.info("worker_hub.routine.park.retry_scheduled", {
      arcRunId,
      attempt: attempts,
      delayMs,
      nextAttemptAt,
    });
  }

  #capacityRetryDelayMs(
    retryAfterMs: number | undefined,
    attempt: number,
  ): number {
    const raw =
      retryAfterMs !== undefined
        ? retryAfterMs
        : this.#capacityRetry.baseDelayMs * 2 ** (attempt - 1);
    return Math.min(raw, this.#capacityRetry.maxDelayMs);
  }

  /** Cancel and forget any pending auto-retry for a run. */
  #clearCapacityRetry(arcRunId: ArcRunId): void {
    const retry = this.#capacityRetries.get(arcRunId);
    if (!retry) return;
    retry.cancel();
    this.#capacityRetries.delete(arcRunId);
  }

  #resumeParkedRoutine(
    routineId: string,
    continuation?: PausedRoutineContinuation,
  ): Promise<void> {
    return this.#trackTaskInvocation(
      this.#submissionOperation(continuation?.submissionId, () =>
        this.#prepareParkedRoutine(routineId, continuation),
      ),
    );
  }

  async #prepareParkedRoutine(
    routineId: string,
    continuation?: PausedRoutineContinuation,
  ): Promise<void> {
    const routine = await this.#routineStore.getRoutine(routineId);
    if (
      this.#lifecycle !== "started" ||
      scopeCancelled(continuation?.scope) ||
      !this.#ownsContinuation(continuation)
    )
      return;
    if (
      !routine ||
      (routine.status !== "paused" &&
        routine.status !== "capacity-limited" &&
        routine.status !== "transport-lost")
    )
      return;
    const wasPark =
      routine.status === "capacity-limited" ||
      routine.status === "transport-lost";

    routine.status = "running";
    routine.error = undefined;
    routine.updatedAt = new Date().toISOString();
    await this.#saveRoutine(routine);
    if (
      this.#lifecycle !== "started" ||
      scopeCancelled(continuation?.scope) ||
      !this.#ownsContinuation(continuation)
    )
      return;

    const runContext = await this.#arcHost.getRunWorkspaceContext(
      routine.arcRunId,
    );
    if (
      this.#lifecycle !== "started" ||
      scopeCancelled(continuation?.scope) ||
      !this.#ownsContinuation(continuation)
    )
      return;
    const contextKey =
      this.#routineWorkers.get(routine.id)?.contextKey ??
      continuation?.contextKey;
    if (!contextKey) throw new Error("Routine has no retained context key.");
    if (continuation && continuation.contextKey !== contextKey)
      throw new Error("Routine context identity changed.");
    const context = await this.#prepareRoutineContext({
      workspacePath: runContext.workspacePath,
      workspaceBundle: runContext.workspaceBundle,
    });
    const invocation = this.#submissionOperation(
      continuation?.submissionId,
      () =>
        this.#continueParkedRoutine(routine, context, contextKey, {
          requireContinuation: wasPark,
          continuation,
        }),
    ).catch(async (error: unknown) => {
      await this.#recordLapFailure(
        routine.arcRunId,
        error,
        continuation?.scope,
      );
      this.#failContinuation(continuation, error);
      this.#logger.info("worker_hub.routine.resume.failed", {
        routineId: routine.id,
        message: error instanceof Error ? error.message : String(error),
      });
    });
    this.#trackTaskInvocation(invocation);
  }

  async #continueParkedRoutine(
    routine: RoutineState,
    context: RoutineContext,
    contextKey: string,
    opts: {
      requireContinuation?: boolean;
      continuation?: PausedRoutineContinuation;
    } = {},
  ): Promise<void> {
    const continuation =
      opts.continuation ?? this.#pausedContinuations.get(routine.arcRunId);
    if (this.#lifecycle !== "started" || !this.#ownsContinuation(continuation))
      return;
    if (!continuation && opts.requireContinuation) return;
    if (continuation) {
      this.#pausedContinuations.delete(routine.arcRunId);
      const pausedTask = continuation.tasks[continuation.pausedTaskIndex];
      if (!pausedTask || taskId(pausedTask) !== taskId(routine.task)) return;
    }

    const workScope = continuation?.scope;
    if (scopeCancelled(workScope)) return;
    let result: TaskResult;
    try {
      const node = await this.#nodeInfoForTask(routine.task);
      const selected =
        continuation?.selected ?? this.#resolvedWorkerForRoutine(routine);
      result = await this.#runRoutine(
        routine,
        context,
        contextKey,
        node,
        selected,
        workScope?.routines.get(routine.id),
        { resume: true },
      );
    } catch (error) {
      if (
        continuation &&
        !scopeCancelled(workScope) &&
        this.#ownsContinuation(continuation)
      )
        this.#pausedContinuations.set(routine.arcRunId, continuation);
      throw error;
    }
    // A non-queued result means the routine advanced (or failed) rather than
    // re-parking, so the consecutive auto-retry streak is over. A re-park would
    // have re-scheduled its own retry via #parkRoutine.
    if (result.status !== "queued") this.#clearCapacityRetry(routine.arcRunId);

    if (!continuation) return;

    const remainingTasks = continuation.tasks.slice(
      continuation.pausedTaskIndex + 1,
    );
    let remainingResults: TaskResult[] = [];
    if (
      result.status !== "queued" &&
      !isDispositionResult(result) &&
      !scopeCancelled(workScope)
    )
      remainingResults = await this.#handleTasks(
        remainingTasks,
        continuation.frontier.taskContextKeys,
        workScope,
      );
    this.#scheduleRun(routine.arcRunId, [
      {
        kind: "task-results",
        arcRunId: continuation.arcRunId,
        stage: continuation.stage,
        frontier: continuation.frontier,
        scope: workScope,
        tasks: continuation.tasks,
        results: [
          ...continuation.completedResults,
          result,
          ...remainingResults,
        ],
        step: continuation.step,
        openedBy: "resume",
        submissionId: continuation.submissionId,
      },
    ]);
  }

  async #reconcilePauseRequestedIfQuiescent(arcRunId: ArcRunId): Promise<void> {
    const changed = await this.#controlMutations.run(arcRunId, async () => {
      const control = await this.#executionControlFor(arcRunId);
      if (control.status !== "pauseRequested") return false;
      if ((await this.#runningRoutines(arcRunId)).length > 0) return false;
      const now = new Date().toISOString();
      await this.#routineStore.putExecutionControl({
        arcRunId,
        status: "paused",
        requestedAt: control.requestedAt,
        pausedAt: now,
        updatedAt: now,
      });
      this.#emitControlEvent(arcRunId, "control:paused");
      return true;
    });
    if (!changed) return;
    this.#logger.info("worker_hub.pause.paused", {
      arcRunId,
      status: "paused",
    });
  }

  /** Register an observer notified after each durable work event append. */
  registerWorkEventHandler(handler: WorkEventHandler): () => void {
    this.#assertStarted();
    return this.#workEvents.registerWorkEventHandler(handler);
  }

  /** Read originator-visible work activity for one Arc run. */
  async listWorkEvents(arcRunId: ArcRunId): Promise<WorkEvent[]> {
    this.#assertStarted();
    return this.#workEvents.list(arcRunId);
  }

  #emitRoutineEvent(
    routine: RoutineState,
    backend: BackendName,
    node: NodeInfo,
    kind: Exclude<
      Extract<WorkEvent, { kind: `routine:${string}` }>["kind"],
      "routine:usage" | "routine:capacity-limited" | "routine:transport-lost"
    >,
    opts?: {
      outcome?: "completed" | "disposition";
      disposition?: TaskDisposition;
      error?: { code: string; message: string };
    },
  ): void {
    this.#appendWorkEvent(() => ({
      arcRunId: routine.arcRunId,
      kind,
      routineId: routine.id,
      role: routine.role,
      backend,
      nodeName: node.name,
      ...(node.description !== undefined
        ? { nodeDescription: node.description }
        : {}),
      ...(opts?.outcome !== undefined ? { outcome: opts.outcome } : {}),
      ...(opts?.disposition !== undefined
        ? { disposition: opts.disposition }
        : {}),
      ...(opts?.error !== undefined ? { error: opts.error } : {}),
    }));
  }

  #emitRoutineCapacityLimitedEvent(
    routine: RoutineState,
    backend: BackendName,
    node: NodeInfo,
    capacityReason: CapacityLimit,
  ): void {
    this.#appendWorkEvent(() => ({
      arcRunId: routine.arcRunId,
      kind: "routine:capacity-limited",
      routineId: routine.id,
      role: routine.role,
      backend,
      nodeName: node.name,
      ...(node.description !== undefined
        ? { nodeDescription: node.description }
        : {}),
      capacityReason,
    }));
  }

  #emitRoutineTransportLostEvent(
    routine: RoutineState,
    backend: BackendName,
    node: NodeInfo,
    transportReason: TransportLoss,
  ): void {
    this.#appendWorkEvent(() => ({
      arcRunId: routine.arcRunId,
      kind: "routine:transport-lost",
      routineId: routine.id,
      role: routine.role,
      backend,
      nodeName: node.name,
      ...(node.description !== undefined
        ? { nodeDescription: node.description }
        : {}),
      transportReason,
    }));
  }

  #emitBlockedEvent(
    routine: RoutineState,
    backend: BackendName,
    node: NodeInfo,
    input: BlockedEventFields,
  ): void {
    this.#appendWorkEvent(() => ({
      arcRunId: routine.arcRunId,
      routineId: routine.id,
      role: routine.role,
      backend,
      nodeName: node.name,
      ...(node.description !== undefined
        ? { nodeDescription: node.description }
        : {}),
      ...input,
    }));
  }

  #emitControlEvent(
    arcRunId: ArcRunId,
    kind: Exclude<ControlEvent["kind"], "control:parked">,
    routineId?: string,
  ): void {
    this.#appendWorkEvent(() => ({
      arcRunId,
      kind,
      ...(routineId !== undefined ? { routineId } : {}),
    }));
  }

  /** Check optional park visibility without making it a progression barrier. */
  #emitParkedControl(
    event: Extract<CreateWorkEventInput, { kind: "control:parked" }>,
    ownsCause: () => boolean,
  ): void {
    try {
      const captured = structuredClone(event);
      this.#workEvents.publishPrepared(captured.arcRunId, async () => {
        if (this.#lifecycle !== "started" || !ownsCause()) return;
        const control = await this.getExecutionControlView(captured.arcRunId);
        if (
          this.#lifecycle !== "started" ||
          !ownsCause() ||
          control.status !== captured.status
        )
          return;
        return captured;
      });
    } catch (error) {
      try {
        this.#logger.info("worker_hub.work_event.capture_failed", {
          message: String(error),
        });
      } catch {
        /* Optional diagnostics cannot change handback. */
      }
    }
  }

  #appendRoutineToolEvent(
    routine: RoutineState,
    backend: BackendName,
    node: NodeInfo,
    event: ToolEventInput,
  ): void {
    this.#appendWorkEvent(() => ({
      ...event,
      arcRunId: routine.arcRunId,
      routineId: routine.id,
      role: routine.role,
      backend,
      nodeName: node.name,
      ...(node.description !== undefined
        ? { nodeDescription: node.description }
        : {}),
    }));
  }

  #appendRoutineUsageEvent(
    routine: RoutineState,
    backend: BackendName,
    node: NodeInfo,
    tokenUsage: Extract<WorkEvent, { kind: "routine:usage" }>["tokenUsage"],
  ): void {
    this.#appendWorkEvent(() => ({
      arcRunId: routine.arcRunId,
      kind: "routine:usage",
      routineId: routine.id,
      role: routine.role,
      backend,
      nodeName: node.name,
      ...(node.description !== undefined
        ? { nodeDescription: node.description }
        : {}),
      tokenUsage,
    }));
  }

  /** Capture optional activity without awaiting storage or delivery. */
  #appendWorkEvent(
    input: CreateWorkEventInput | (() => CreateWorkEventInput),
  ): void {
    this.#workEvents.publish(input);
  }
}

function routineResumeFor(
  suspension: RoutineReport["suspension"],
): RoutineContext["routineResume"] {
  switch (suspension) {
    case undefined:
      return { delivery: "fresh-start" };
    case "paused":
      return { delivery: "continue" };
    case "capacity-limited":
    case "transport-lost":
      return undefined;
  }
}

function isInactiveRun(run: ArcRunView | undefined): boolean {
  return run?.stage === "actioning" && run.lifecycle !== "active";
}

/** Whether a task result reports a disposition, which ends its batch. */
function isDispositionResult(result: TaskResult): boolean {
  return (
    result.status === "finished" && result.report.outcome === "disposition"
  );
}

/**
 * Why a trigger task result fails its probe, if it does. Trigger tasks accept
 * no disposition, so one fails the probe like failed work.
 */
function triggerFailureReason(result: TaskResult): string | undefined {
  if (result.status !== "finished") return undefined;
  if (result.report.error === "failed") return result.report.message;
  const disposition = reportDisposition(result.report);
  if (disposition === undefined) return undefined;
  return `Worker reported disposition "${disposition}" on a trigger task, which accepts none.`;
}

/** The disposition a report carries, if any. */
function reportDisposition(report: RoutineReport): TaskDisposition | undefined {
  if (report.deflect) return "deflect";
  if (report.interrupt) return "interrupt";
  return undefined;
}

function flatReportLogFields(report: RoutineReport): {
  reportDiscriminator: "outcome" | "suspension" | "cancellation" | "error";
  reportValue: string;
  disposition?: TaskDisposition;
} {
  if (report.outcome !== undefined) {
    const disposition = reportDisposition(report);
    return {
      reportDiscriminator: "outcome",
      reportValue: report.outcome,
      ...(disposition ? { disposition } : {}),
    };
  }
  if (report.suspension !== undefined) {
    return {
      reportDiscriminator: "suspension",
      reportValue: report.suspension,
    };
  }
  if (report.cancellation !== undefined) {
    return {
      reportDiscriminator: "cancellation",
      reportValue: report.cancellation,
    };
  }
  return { reportDiscriminator: "error", reportValue: report.error };
}

function queueRouteCommands(commands: QueueRouteCommands): QueueRouteCommand[] {
  return Array.isArray(commands) ? commands : [commands];
}

/** Yield reason when a lap comes to rest at a frontier with nothing to dispatch. */
function restYieldReason(frontier: RunFrontier): LapYieldReason {
  return frontier.status === "completed" || frontier.status === "poisoned"
    ? "terminated"
    : "awaiting-input";
}

function backendFailureReport(error: unknown): RoutineReport {
  return {
    error: "failed",
    code: "backend-error",
    message: error instanceof Error ? error.message : String(error),
  };
}

function advanceInputFromResults(
  tasks: readonly Task[],
  results: readonly TaskResult[],
):
  | Extract<AdvanceActionInput, { reports: readonly RoutineReport[] }>
  | undefined {
  const reports: RoutineReport[] = [];
  const coverage: InstructionCoverage = {};

  for (let index = 0; index < tasks.length; index += 1) {
    const task = tasks[index];
    const result = results[index];
    if (!task || !result) continue;

    if (result.status === "finished") {
      // A bare completed report carries no semantic or move info; skip the
      // runtime push so we don't litter advancement with no-op reports.
      const isBareCompleted =
        result.report.outcome === "completed" && !result.report.semantic;
      if (!isBareCompleted) reports.push(result.report);
    }

    if (task.kind !== "instruction") continue;
    const coverageIds = task.briefIds;
    if (result.status === "finished") {
      let coverageStatus: InstructionCoverage[string];
      const disposition = reportDisposition(result.report);
      if (disposition === "deflect") {
        coverageStatus = "deflected";
      } else if (disposition === "interrupt") {
        coverageStatus = "ignored";
      } else if (result.report.error === "failed") {
        coverageStatus = "failed";
      } else {
        coverageStatus = "applied";
      }
      for (const briefId of coverageIds) {
        coverage[briefId] = coverageStatus;
      }
      continue;
    }
    if (result.status === "queued") {
      for (const briefId of coverageIds) {
        coverage[briefId] = "ignored";
      }
      continue;
    }
    // status === "skipped": hub never dispatched. Omit coverage so the runtime
    // can retry on the next lap.
  }

  if (reports.length === 0 && Object.keys(coverage).length === 0) {
    return undefined;
  }

  return {
    reports,
    instructionCoverage: coverage,
  };
}

function ensureOutboundNode(
  root: OutboundHandlerNode,
  path: readonly string[],
): OutboundHandlerNode {
  let node = root;
  for (const value of path) {
    if (value === "*") {
      node = node.wildcard ??= { exact: new Map() };
    } else {
      let next = node.exact.get(value);
      if (!next) {
        next = { exact: new Map() };
        node.exact.set(value, next);
      }
      node = next;
    }
  }
  return node;
}

function pruneOutboundPath(
  root: OutboundHandlerNode,
  path: readonly string[],
  leaf: OutboundHandlerNode,
): void {
  const ancestors: Array<{
    parent: OutboundHandlerNode;
    value: string;
    node: OutboundHandlerNode;
  }> = [];
  let current = root;
  for (const value of path) {
    const node = value === "*" ? current.wildcard : current.exact.get(value);
    if (!node) return;
    ancestors.push({ parent: current, value, node });
    current = node;
  }
  if (current !== leaf) return;
  for (const { parent, value, node } of ancestors.reverse()) {
    if (node.handlers?.size || node.exact.size || node.wildcard) return;
    if (value === "*") delete parent.wildcard;
    else parent.exact.delete(value);
  }
}

function countOutboundNodes(node: OutboundHandlerNode): number {
  return (
    1 +
    [...node.exact.values()].reduce(
      (count, child) => count + countOutboundNodes(child),
      0,
    ) +
    (node.wildcard ? countOutboundNodes(node.wildcard) : 0)
  );
}

/** Whether a registered situation matches one under exact-or-`"*"` slots. */
function situationMatches(
  pattern: OutboundSituation,
  situation: OutboundSituation,
): boolean {
  return (
    (pattern.role === "*" || pattern.role === situation.role) &&
    (pattern.audience === "*" || pattern.audience === situation.audience) &&
    (pattern.cause === "*" || pattern.cause === situation.cause)
  );
}

function collectOutboundHandlers(
  node: OutboundHandlerNode,
  path: readonly string[],
  out: OutboundMessageHandler[],
): void {
  if (path.length === 0) {
    if (node.handlers) out.push(...node.handlers);
    return;
  }
  const [head, ...rest] = path;
  const exact = node.exact.get(head!);
  if (exact) collectOutboundHandlers(exact, rest, out);
  if (node.wildcard) collectOutboundHandlers(node.wildcard, rest, out);
}

function readAskIdFromMetadata(
  metadata: InboundMessage["metadata"],
): string | undefined {
  const value = metadata?.["askId"];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function readToolCallIdFromMetadata(
  metadata: InboundMessage["metadata"],
): string | undefined {
  const value = metadata?.["toolCallId"];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function hasReservedAnswerCorrelationMetadata(
  metadata: InboundMessage["metadata"],
): boolean {
  return (
    metadata !== undefined &&
    Object.prototype.hasOwnProperty.call(metadata, "askId")
  );
}

function readPermissionVerdict(
  message: InboundMessage,
): PermissionVerdict | undefined {
  const metadata = message.metadata ?? {};
  const rawDecision = metadata["decision"];
  if (
    rawDecision !== "allow" &&
    rawDecision !== "deny" &&
    rawDecision !== "allow_this_run"
  ) {
    return undefined;
  }
  const updatedInputRaw = metadata["updatedInput"];
  if (
    updatedInputRaw !== undefined &&
    (updatedInputRaw === null ||
      typeof updatedInputRaw !== "object" ||
      Array.isArray(updatedInputRaw))
  ) {
    return undefined;
  }
  const updatedInput =
    updatedInputRaw !== undefined
      ? (updatedInputRaw as Record<string, unknown>)
      : undefined;
  const trimmed = message.content.trim();
  return {
    decision: rawDecision,
    updatedInput,
    message: trimmed.length > 0 ? trimmed : undefined,
  };
}

function outboundContentToDialogText(content: OutboundContent): string {
  return typeof content === "string" ? content : JSON.stringify(content);
}

function describeRoutine(
  routine: RoutineState,
  contextKey: string,
): RoutineDescriptor {
  return deepFreeze(
    structuredClone({
      id: routine.id,
      arcRunId: routine.arcRunId,
      role: routine.role,
      contextKey,
      task: routine.task,
    }),
  );
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) {
    return value;
  }
  for (const nested of Object.values(value)) deepFreeze(nested);
  return Object.freeze(value);
}

function formatPermissionAskContent(
  role: string,
  toolName: string,
  input: Record<string, unknown>,
): string {
  return [
    `The "${role}" worker is requesting permission to use the ${toolName} tool.`,
    "",
    "Input:",
    JSON.stringify(input, null, 2),
    "",
    "Reply with `allow`, `deny`, or `allow_this_run`.",
  ].join("\n");
}

/** Captured scopes remain cancelled after their service index is removed. */
function scopeCancelled(scope: FrontierWorkScope | undefined): boolean {
  return scope !== undefined && (scope.released || scope.superseded);
}

/** A disposition ends worker activity before the frontier itself is retired. */
function workerCancelled(scope: FrontierWorkScope | undefined): boolean {
  return scopeCancelled(scope) || scope?.dispositionSelected === true;
}

function scopeCancellationMessage(
  scope: FrontierWorkScope | undefined,
): string {
  if (scope?.dispositionSelected)
    return "A worker disposition ended this batch.";
  return scope?.superseded
    ? "Run interruption superseded this frontier."
    : "Action execution was released.";
}
