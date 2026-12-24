# Host Modules

Host modules implement Arc's `host:*` operations. The arc host submits calls and records their admitted outcomes. Each module sends resolutions, interruptions, and failures after successful submission directly to the worker hub; the hub serializes those outcomes with worker feedback and advances the host. Submission errors return directly to the host.

See the built-in modules for [audiences](./audience.md), [interruption control](./int-ctrl.md) and [time](./time.md).

## Wiring

Construct the host and hub, construct each module with its hub dependency, then register the module with the host:

```ts
const host = new ArcHostService(hostOptions);
const hub = new WorkerHubService({ ...hubOptions, arcHost: host });
const time = new TimeModule(hub, nowMillis, scheduleTimeout);
await host.registerHostModule("time", time.module);
```

The module calls the hub's internal `enqueueModuleEffect(arcRunId, effect, signal)` capability. This capability belongs to the module's dependency on the hub. The host owns submission and advancement and has no delivery callback. Delivery enqueues work synchronously; it does not await host advancement. The hub waits for the returned frontier and committed activation history before applying queued effects.

## Contract

`HostCall` describes a submitted occurrence. `HostModuleEffect` describes an outcome that the hub supplies through the host-call variant of `AdvanceTriggerInput` and `AdvanceActionInput`. The primary advancement contract belongs to the arc host.

```ts
/** Per-interaction context handed to a host-module implementer. */
type HostModuleContext = {
  /** Run the interaction belongs to; absent during trigger evaluation. */
  arcRunId?: ArcRunId;
  /**
   * Arc the interaction belongs to, supplied by the host — authoritative and
   * available even before the run's state is persisted. Absent during trigger
   * evaluation across multiple matchable arcs.
   */
  arcRef?: ArcRef;
};

/** One host module outcome, correlated with its submitted occurrence. */
type HostModuleEffect = {
  hostCallId: string;
  hostCallOutcome:
    | { kind: "resolution"; value?: PayloadValue }
    | { kind: "interruption"; interruption: ActionInterruption }
    | { kind: "failure"; reason: string };
};

/** Module-facing occurrence. Runtime report addressing remains host-owned. */
type HostCall = {
  hostCallId: string;
  sourceRef: NodeRef;
  module: string;
  target: string[];
  operation: string;
  arguments: PayloadValue[];
  hostParams: PayloadValue;
  moduleData?: PayloadValue;
};

/** Setup acknowledgment with private reconstruction data and optional public activity. */
type HostCallAck = {
  hostCallId: string;
  /** Retained privately for reconstruction. */
  moduleData?: PayloadValue;
  /** Omitted publishes nothing; null publishes the call without data. */
  publishedData?: PayloadValue | null;
};

/** Registered module implementation. Setup acknowledges before operation completion. */
type HostModule = {
  declaration: HostModuleSpec;
  submit?: (
    submissions: readonly {
      call: HostCall;
      effects: readonly HostModuleEffect[];
      context: HostModuleContext;
      worker: { role: string; contextKey: string };
    }[],
    options: {
      /** Current action run or volatile trigger probe whose execution owns this batch. */
      arcRunId: ArcRunId;
      signal: AbortSignal;
    },
  ) => Promise<readonly HostCallAck[]>;
  releaseRun?: (arcRunId: ArcRunId) => Promise<void>;
};
```

Arcade submits a host call in an instruction’s `deflectWhen` or `resolveWhen` only after Arc accepts that instruction’s application. Other calls in the same brief can proceed independently.

The host validates concrete arguments before submission. Operation names are unsigiled. `submit` acknowledges setup with one entry per call in input order. Optional serializable `moduleData` is retained opaquely for reconstruction. Successful operation completion reaches the hub through an effect, including completion during setup. Validation and immediate execution may throw from `submit`. The host handles that rejection within the current `begin` or advancement call: it records a poison transition for an action run, persists its terminal state, and returns the ordinary terminal frontier. The frontier remains stable until the driver calls `releaseAction`, which retires the action session. A trigger submission rejection ends its probe before activation.

`options.arcRunId` identifies the current execution for effect delivery: an action run or a volatile trigger probe. `options.signal` identifies its process-local lifetime. Each effect uses that identity and signal together with its call's `hostCallId`. `context` describes the authored interaction: trigger calls have neither an action-run ID nor a selected Arc, while action calls carry both. A trigger probe's delivery identity does not imply that an action run exists.

The arc host decides whether to admit, defer or discard each action module effect. The worker hub checks that decision before interrupting running workers. It keeps temporarily inapplicable effects queued, including outcomes for calls hidden by an interruption. It discards repeated resolutions and failures and late outcomes from calls retired by deflection. A resolved registration can emit multiple interruptions with identical payloads. Each admitted emission is recorded against the original call. On reconstruction the module uses that record to determine what remains outstanding. For example, a fired timer stays retired while a message subscription continues to accept new updates.

The arc host rechecks admission against the current frontier when advancing the run. Only accepted effects enter the recorded history. Reconstruction omits calls retired by deflection.

## Worker-supported host calls

A module can await `hub.dispatchModuleWork(options.arcRunId, work, options.signal)` inside or after `submit`. Each submission supplies `worker.role` and `worker.contextKey`, calculated by the arc host from the source's effective ownership. Forward these values with the call's `hostCallId`; the hub validates the live occurrence, selects the role worker and supplies its pinned workspace context. The original submission signal identifies the execution lifetime.

```ts
const { call, worker } = submissions[0];
const result = await hub.dispatchModuleWork(
  options.arcRunId,
  {
    ...worker,
    hostCallId: call.hostCallId,
    executable: "git",
    args: ["rev-parse", "HEAD"],
  },
  options.signal,
);
if (result.exitCode !== 0) throw new Error("Unable to read revision.");
hub.enqueueModuleEffect(
  options.arcRunId,
  {
    hostCallId: call.hostCallId,
    hostCallOutcome: { kind: "resolution", value: result.stdout.trim() },
  },
  options.signal,
);
```

The command result returns directly to the module. The separate effect advances Arc through its normal progression queue. Commands share a worker/run/context serializer with agent routines: a long routine delays a command in the same context, and cancellation retains exclusion until backend cleanup settles. Different contexts remain concurrent, including when they share a workspace.

Registered module code executes under the selected backend's native process authority. Module authors validate Arc arguments before constructing commands. The general Claude and OpenAI workers support commands on Unix, using their effective cwd and inherited environment; execution does not start a model turn or use model-tool permission callbacks. Other workers may omit the capability, including the current external Circular transport, in which case dispatch rejects. Environment preparation and deployment restrictions belong to the backend. Workspace secret-store loading is not provided by this API.

Arguments are passed directly without an implicit shell. Optional `stdin` is UTF-8 text; `stdout` and `stderr` are buffered strings. The local implementation limits combined output to 1 MiB and execution to 60 seconds after queue admission. Cancellation rejects the module's wait promptly while backend cleanup retains the context. Limit or I/O failure rejects after process cleanup; a normal nonzero exit returns a result. Inputs and outputs are not automatically published in history or WorkEvents. The module chooses the data it exposes through acknowledgments and effects.

## Publishing activity

A module opts into public activity separately on each acknowledgment by supplying `publishedData`. Omission publishes nothing; `null` publishes the call without additional data. The host validates this field as finite, acyclic payload data. Invalid optional data is diagnosed and omitted for that call while its valid acknowledgment and effects proceed. Required `moduleData`, acknowledgment identity/order, and persistence failures retain their operational effect. Private `moduleData` remains part of the run's reconstruction state; `publishedData` appears only in work events and is not retained in the call record.

For action calls, the host publishes `host-module:call` with the occurrence ID, module, target path, operation, and published data after committing the acknowledgment. It publishes `host-module:effect` with the occurrence ID and outcome kind after committing an admitted outcome for a call whose publication opt-in committed in the current execution. The marker records opt-in rather than successful event storage; bounded optional publication may leave incomplete call/effect pairs. Calls can have multiple outcomes, such as a timeout's registration resolution followed by its interruption. Trigger calls publish neither event.

Modules make the publication choice again on resubmission and republish outstanding work with its current public data. The host treats that data opaquely; each module documents its meaning. See [work-event semantics](../observability.md#host-module-activity) for ordering and interpretation.

## Declaration and registration

A module binds its implementation to a normalized `HostModuleSpec`. Host code can construct the declaration with `hmd` from `arc/host-utils`:

```ts
const declaration = hmd.define({
  lookup: (name = hmd.Str()) => hmd.Artifact(),
});
```

Registration validates the declaration and rejects duplicate module names. Adding or removing a module succeeds only if every registered Arc document remains valid. Arc registration requires a submission handler for every host operation used by the document. Existing runs require declarations structurally identical to those captured at activation, and use the current matching implementation.

## Reconstruction and cleanup

`HostModuleState` retains submitted calls, setup acknowledgments, module data, and admitted effects alongside traversal state. Fresh calls have empty effect arrays. Reconstruction selects the retained prefix and batches its calls per module, preserving occurrence identities and their complete admitted effects. A module establishes the whole batch before enabling new emissions. Completed historical work emits nothing; outstanding work resumes from retained module data.

Replay projects this state alongside candidate traversal progress. Setup is transferred only after the complete corresponding frontier matches; outcomes are retained only after their recorded inputs are admitted. Occurrence identities, occurrence order, and opaque module data are preserved, while runtime addresses and source references follow the accepted correspondence. A mismatch retains the preceding progress and outstanding resources. New candidate calls acquire setup during live submission. Verification and successor materialization invoke no module implementation.

A module observes the execution signal before and after asynchronous setup and before emission. Abort cancels local resources and unwinds setup; `releaseRun` awaits remaining action-run cleanup. Trigger probes use signal cleanup without an action-run identity. The hub rejects effects from aborted lifetimes, including effects already queued before abort. Cleanup preserves committed calls and effects.

After a poisoned action handback, the driver releases the action session through `releaseAction`. Release retires every participating module, including those that already acknowledged setup, and fences queued effects. Abort remains cancellation, and storage failures propagate as host-operation errors. Failure after successful submission produces a correlated `failure` outcome through the same hub path as resolutions and interruptions.
