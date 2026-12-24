# Service APIs Reference

Use this reference when integrating Arcade into an application, writing a connector, or supplying a backend. It describes what callers provide, what each operation returns, and how to continue after it completes. The three interfaces follow the [mental model](./arcade.md#mental-model):

- The **connector interface**: connectors call `WorkerHubService` to submit inbound messages, receive outbound messages, control execution, and observe work. They read run views from `ArcHostService`.
- The **host interface**: execution drivers call `ArcHostService` to activate and advance runs.
- The **worker interface**: registered backends receive tasks and return routine reports to the worker hub.

Before any run exists, the application registers Arc documents with the arc host, usually through `DiscoveryService`.

Each method explains its purpose and the inputs and results callers need. The exported TypeScript types define exact data shapes. Methods used only by tests or internal wiring are omitted.

## Composition

### `startArcade(options)`

```ts
startArcade(options: StartArcadeOptions): Promise<Arcade>
```

Starts Arcade with the supplied stores, backends, in-process role workers, and worker slots. The built-in modules are available automatically. A configured slot naming a backend the caller did not supply fails startup. Startup also prunes orphaned run workspaces.

Returns an `Arcade` instance with `arcade.arcHost` (`ArcHostService`), `arcade.discovery` (`DiscoveryService`), `arcade.workerHub` (`WorkerHubService`), and `arcade.simulator` (`SimulatorService`). It also provides `arcade.logger`, `arcade.stop()`, and `arcade.done`. The caller registers Arcs and constructs connectors.

A startup failure cleans up services already started and rejects with the startup error. Call `arcade.stop()` to stop accepting work, cancel ongoing execution, and await worker and host module cleanup. It attempts all cleanup and rejects with one aggregate error if any part failed. `arcade.done` resolves once cleanup settles, including when `arcade.stop()` rejects.

## Arc Registration

An inbound message can activate only Arcs registered with the arc host. Applications usually register through `DiscoveryService`, which finds Arc bundles on disk and passes their parsed documents to the arc host. An embedder holding parsed documents calls the arc host's registration methods directly.

Registration makes Arcs available for activation without starting a run.

### Discovery

#### `discovery.discoverArcadeWorkspaces(workingRoots, arcsDir)`

```ts
discoverArcadeWorkspaces(
  workingRoots: string | readonly string[],
  arcsDir: string,
): Promise<string[]>
```

Returns the supplied absolute working roots that are Arcade workspaces, deduplicated. A working root is a workspace when its relative `arcsDir` exists as a directory. Only the supplied roots are checked; include each nested workspace as a separate working root.

#### `discovery.registerArcsFromWorkspace(workspacePath, arcsDir)`

```ts
registerArcsFromWorkspace(workspacePath: string, arcsDir: string): Promise<number>
```

Registers every Arc bundle under the workspace's `arcsDir` as one batch and returns the bundle count. The workspace path becomes available to arc-scoped workspace policy.

#### `discovery.registerArcsFromDirectory(arcsDir)`

```ts
registerArcsFromDirectory(arcsDir: string): Promise<number>
```

Registers every Arc bundle in one directory as one batch and returns the bundle count. These Arcs carry no workspace.

#### `discovery.upsertArcFromDirectory(arcsDir, source)`

```ts
upsertArcFromDirectory(arcsDir: string, source: string): Promise<void>
```

Reloads one discovered Arc source and replaces its registered document.

### Host Registration

#### `arcHost.registerArcs(registrations, opts?)` and `arcHost.registerArc(source, document, manifest?, opts?)`

```ts
registerArcs(
  registrations: readonly ArcRegistrationInput[],
  opts?: { dryRun?: boolean },
): Promise<void>

registerArc(
  source: string,
  document: Document,
  manifest?: ArcManifest,
  opts?: { workspacePath?: string; replace?: boolean; dryRun?: boolean },
): Promise<void>
```

Registers every root Arc in a parsed document under its source name. `registerArc` handles one document; `registerArcs` applies a batch of source changes.

A batch can add sources, replace existing sources with `replace: true`, and remove sources with `{ source, delete: true }`. Each source appears at most once. Related documents are validated together, regardless of entry order; a rejected batch leaves the live registry unchanged.

Pass `{ dryRun: true }` to validate the prospective registry without installing it. Dry runs share normal registration's input, manifest, worker-role, import, and host-module checks, using the currently registered host modules, and throw the same validation errors. They construct and discard the prospective runtime without writing registration records, changing the live registry, executing Arc work, or logging registration. Dry runs share the registration queue and validate against the registry committed by preceding calls. Omitting `dryRun` or setting it to `false` performs normal registration. A later installation is a separate normal call that validates again against the registry current at that time.

Each registration names:

- The `source`, which Arc refs and imports use as the runtime source name.
- The parsed `document` containing the root Arcs to register.
- An optional manifest, normally derived from `arcade.json` during discovery. It chooses run-scoped workspaces or an arc-scoped connector workspace, supplies the workspace bundle, and sets the run-wide [managed context isolation](./arcade.md#managed-context-isolation) floor.
- An optional workspace path for arc-scoped workspace policy.

The activating root's manifest governs workspace policy, bundle mappings, and context isolation throughout the run. Existing runs retain their captured documents and manifest.

Registration also validates the document's worker roles, tool selections, and context-isolation declarations, which control how its work is dispatched.

#### `arcHost.registerHostModule(module, impl)`

```ts
registerHostModule(module: string, impl: HostModule): Promise<() => Promise<void>>
```

Registers the Arc-visible declaration and host implementation of one `host:*` module and returns an asynchronous unregister function. Await registration before using the module and await the unregister call when removing it. See [host module implementation](./host-modules/README.md) for the module contract.

#### `arcHost.knownWorkerRoles()`

```ts
knownWorkerRoles(): Set<string>
```

Returns the worker roles referenced by registered Arc documents, including the default worker role.

#### `arcHost.nodeInfoForRef(ref, arcRunId?)`

```ts
nodeInfoForRef(ref: NodeRef, arcRunId?: ArcRunId): Promise<NodeInfo>
```

Returns a node's name and description. Supply a run or probe ID to read its captured Arc version; omit it to read the latest registered version.

## Connector Interface

`WorkerHubService` is the main connector entry point for submitting inbound messages, answering asks, resolving handshakes, pausing or resuming execution, and removing runs. It delivers outbound messages and WorkEvents to registered handlers. Connectors can also read run views from the arc host and use the discovery service.

### Messaging API

#### `workerHub.submitInbound(message, options?)`

```ts
submitInbound(
  message: InboundMessage,
  options?: { signal?: AbortSignal; arcRefs?: readonly ArcRef[] },
): AsyncIterable<InboundLifecycleEvent>
```

Submits one inbound message and returns its lifecycle event stream. An inbound message carries content, an optional run ID, an optional logical audience, and connector metadata. The worker hub routes messages by run ID and metadata.

- An **activation request** has no run ID and no `metadata.askId`. It enters Arc trigger evaluation and may settle idle, activate a fresh run, re-enter a deflected run, or stage an activation handshake. If activation commits the message to run history, the message's audience is its logical author.
- An **ask answer** has a run ID and a hub-generated `metadata.askId`. It settles only the live ask identified by that exact pair. The ask, rather than the connector, supplies the logical audience and asking role recorded in history.
- **Other targeted messages** have a run ID and omit `metadata.askId`. Additional inbound admitters configured at worker hub startup decide whether to admit each message based on current conditions. Message shape alone does not guarantee admission.

An activation request carrying `metadata.askId` is rejected. For targeted messages, any own `askId` field, even one set to `undefined`, requires a valid answer to a matching live ask. The hub rejects invalid answers and messages that no admitter accepts.

Activation options may supply `arcRefs` to select trigger roots from the registered documents. Omission considers all roots; an empty array admits none. The hub captures the array before asynchronous routing. Imports remain available from the complete registered document set. The same selection applies to fresh activation, active-run choices, and pinned deflected-run probes. Selection is captured for the admission. Applications can abort its signal to retire remaining probes and choices when their admission policy changes. Existing action sessions and ask answers remain independent of admission selection. Recorded trigger episodes preserve the selected roots for replay.

Processing starts immediately and proceeds independently of event consumption. Consume the returned stream for activation decisions and trigger failures, or one `continued` or `rejected` targeted outcome. An activation request with no match produces no events. The stream ends, or throws an infrastructure error, after admission or targeted delivery and owned cleanup finish. Activated runs continue independently.

Lifecycle events:

- `activated`: a fresh activation or deflected re-entry produced a run and scheduled Arc work.
- `joined`: an active run was attached to the originating client session without Arc actioning.
- `continued` reports that an answer settled its ask or an additional inbound admitter handled the message.
- `handshake-required`: activation awaits a handshake until its absolute ISO `expiresAt` deadline. Alongside `arcRef`, the event carries the selected root’s authored description in the optional `arcDescription` field. Resolution or expiry produces follow-on events on the same stream.
- `handshake-settled`: the named `handshakeId` has ended; remove its pending decision. Its outcome is `proceeded`, `joined`, `declined`, `expired`, `cancelled`, or `unavailable`. It follows any resulting branch event.
- `rejected` reports that a match was refused, an admitter rejected the message, or no admitter claimed it.
- `failed`: one trigger routine failed, carrying the run ID, routine ID, and the report message as the reason. Other trigger evaluations continue, so further events may follow. The `routine:failed` work event retains the code and message.

`activated` and `handshake-required` arrive in no guaranteed order. A consumer that needs the full activation set accumulates events until the channel closes.

To abandon a submission, abort the supplied signal and consume through stream termination. An already-aborted signal prevents admission. Cancellation stops unclaimed work; claimed operations finish with their actual outcomes. Exiting the iterator alone leaves the submission active.

`WorkerHubServiceOptions.submissionQueue` sets the buffer limits, defaulting to 256 events and 1 MiB of UTF-8 JSON. Overflow cancels uncommitted admission and fails the stream. Stream failure discards buffered events; connectors also discard their pending handshake entries.

To follow an admitted activation, retain `(arcRunId, reactivationCount)` from `activated` or `joined` and compare with the same run's actioning view from [`arcHost.getRunView`](#archostgetrunviewarcrunid). An equal count means its current lifecycle describes that activation. A greater count proves the followed activation deflected, because only deflection permits same-ID reactivation. A missing or preparation view, or a smaller count, is unavailable or inconsistent with the receipt and establishes no activation outcome. This comparison applies to a receipt-established activation, not an arbitrary lower number: successors can start at nonzero counts.

Pause, parks, interruption, resume, and reconstruction preserve the count. Completed and poisoned runs cannot reactivate under the same ID. These service results and views let a caller follow an activation without reading or subscribing to WorkEvents. The identity confers no reservation or precondition for a later control action.

#### Answering Questions And Permission Asks

A worker asks by emitting an outbound message with cause `question` or by calling the permission effect. The outbound message carries an Arcade-generated `metadata.askId`, which is the answer-routing identity, and is ready to accept an answer when it reaches the registered handlers. A provider-local tool-call ID may appear as `metadata.toolCallId` as correlation evidence.

The connector answers through `workerHub.submitInbound` with the ask's `askId` and run ID. The first valid answer claims the ask; cancellation before that claim leaves it available. A connector that may hold stale asks, for example after joining a run or after Arcade restarts, reads the asks still live through [`workerHub.listAsks`](#workerhublistasksarcrunid-situation).

- A question answer appends one role-private history entry under the ask's audience and role before the worker receives it. If that append fails, the submission fails and the connector can retry while the routine remains live.
- A permission answer carries its verdict in `metadata.decision` as `allow`, `deny`, or `allow_this_run`, optionally with `metadata.updatedInput`, and uses `content` as an optional human-readable message. A missing or unknown decision is rejected and leaves the ask live. Permission answers write no dialog history.

#### `workerHub.registerOutboundHandler(situation, handler)`

```ts
registerOutboundHandler(
  situation: OutboundSituation,
  handler: OutboundMessageHandler,
): () => void
```

Registers delivery for outbound messages matching one [outbound situation](./arcade.md#outbound-situations) and returns its unregister function. Any of the situation's `role`, `audience`, and `cause` may be `"*"` to match every value. Each outbound message is delivered to every handler whose situation matches.

A handler's promise settles once the connector has accepted delivery and never waits for an answer. A rejection means delivery failed, and the hub rejects the ask the message carries.

#### `workerHub.listAsks(arcRunId, situation)`

```ts
listAsks(arcRunId: ArcRunId, situation: OutboundSituation): OutboundMessage[]
```

Returns the run's live question and permission asks whose situation matches, under the same exact-or-`"*"` rule as `registerOutboundHandler`, in registration order. Each entry is the outbound message the ask was dispatched with, including `metadata.askId`. An ask that is settled, released by supersession, or disposed with its routine is absent. Asks live only within this process, so the result is empty after a restart or a rebuild until a worker asks again.

An ask is registered before its outbound dispatch completes, so a listed ask may still be on its way to the connector's handler. The shared `askId` identifies the repeat.

#### `workerHub.handshake(id, values, clientId?)`

```ts
handshake(
  id: string,
  values: HandshakeResolution,
  clientId?: string,
): Promise<HandshakeReceipt>
```

Resolves a pending activation [handshake](./arcade.md#handshakes). `HandshakeResolution` supports these forms:

- `workspace`: an absolute path for a workspace requirement.
- `runChoice`: `{ action: "join", arcRunId }` selects an offered candidate; `{ action: "fresh" }` starts fresh when available and may also require `workspace`.
- `arcChoice`: `{ activate: true }` accepts the matched Arc; `{ activate: false }` declines it.
- `decline`: literal `true` declines any pending handshake and is exclusive with all answer fields.

The receipt reports whether the resolution was accepted:

- `ok`: accepted. The resulting activation, join, rejection, or next-round handshake arrives on the originating submission channel.
- `invalid`: the values failed validation. The handshake stays available for another answer.
- `missing`: the handshake no longer exists, which ends its branch. Repeating a consumed decision produces no additional lifecycle outcome.

Fresh activation and deflected re-entry continue with the original inbound. Joining an active run emits `joined` and attaches the originating client session without advancing Arc work or delivering the inbound. Decline emits `rejected` with the Arc ref and diagnostic `"Arc activation declined by client."`; candidate runs remain unchanged. Connectors own presentation of requirements and diagnostics.

The first accepted decision consumes the handshake; later resolutions return `missing`. The hub expires unanswered decisions 24 hours after adoption. Invalid answers preserve that deadline, expiry during validation returns `missing`, and a claim accepted before expiry completes with its actual outcome.

Each handshake settles only its own activation branch; other outstanding branches and completed activations or joins are unaffected. The submission channel closes when no branch remains outstanding. A submission or lifecycle delivery failure fails the originating channel, after which resolving its handshakes returns `missing`.

### Execution Control API

Execution control pauses, parks, and resumes a run. A run's execution-control status is one of:

- `running`.
- `pauseRequested`: a cooperative pause awaits the next pause boundary.
- `paused`.
- A park, which names what stopped the run:
  - `capacity-limited` or `transport-lost`: a worker could not continue because of a recoverable provider condition.
  - `uncaught-interruption`: an uncaught interruption ended the lap and left the run active.
  - `internal-error`: a lap of the run failed on an internal error.
  - `hub-restarted`: the run was executing when Arcade restarted.
- `inactive`: the run is completed, deflected, or poisoned.

See [execution control](./arcade.md#execution-control---pause-park-and-resume) for pause boundaries and park retry policy.

#### `workerHub.getExecutionControlView(arcRunId)`

```ts
getExecutionControlView(arcRunId: ArcRunId): Promise<ExecutionControlView>
```

Returns the run's execution-control status.

#### `workerHub.requestPause(arcRunId)`

```ts
requestPause(arcRunId: ArcRunId): Promise<RequestPauseResult>
```

Requests a cooperative pause. Outcomes:

- `requested`: accepted. The returned status is already `paused` when no routine was running.
- `duplicate-request`: a pause was already pending.
- `not-running`: the run is already paused or parked.
- `inactive`: the run is completed, deflected, or poisoned.
- `missing`: no eligible run is known.

#### `workerHub.resume(arcRunId)`

```ts
resume(arcRunId: ArcRunId): Promise<ResumeResult>
```

Resumes a paused or parked run. Resume uses the exact continuation when this process still holds one, and otherwise rebuilds the run from durable state and dispatches its current work again. Outcomes:

- `resumed`: the run is `running` again and continuation was attempted.
- `not-paused`: the view reads `running`.
- `not-ready`: live work in this process has not yet stored the run's continuation. Nothing advanced, and a later resume continues the run.
- `inactive`: the run is completed, deflected, or poisoned.
- `missing`: no eligible run is known.

### Run Removal

#### `workerHub.removeRun(arcRunId)`

```ts
removeRun(arcRunId: ArcRunId): Promise<RemoveRunResult>
```

Reclaims a paused, parked, or inactive run and its associated data. The connector verifies the caller owns the run using `workerHub.getRunOwnerPrincipal(arcRunId)` before calling. Each result includes the requested `arcRunId`.

- `removed` means Arcade finished reclaiming a paused, parked, or inactive run. Inactive runs include completed, deflected, and poisoned runs.
- `in-use` means the run is running or still approaching a requested pause boundary. Its work continues. If the owner wants to pause it, use `requestPause` separately and wait for `paused` before retrying.
- `missing` means the ID is unknown, provisional, or fully reclaimed. This includes a trigger that parked before activation.

The worker hub calls `arcHost.freezeRun`. Once frozen, ordinary run and owner lookup return `undefined`. The hub discards the saved continuation, waits for admitted writes to settle, and reclaims routine records, execution control, backend worker state, and routine diagnostics. It then calls `arcHost.removeRun` to delete the dialog history, replay steps, checkpoints, and frozen run state. WorkEvents remain readable through `workerHub.listWorkEvents`. Workspace files, sibling runs, and existing replay forks are preserved.

Concurrent calls share an attempt. A busy run returns `in-use` to each caller. A failure throws the same error to each caller. After cleanup, one receives `removed` and the others receive `missing`.

##### Retrying failed cleanup

A storage failure throws the original error. The authorized caller can retry `workerHub.removeRun(arcRunId)`. Once the run is frozen, the worker hub also retries cleanup with backoff and recovers pending removals at startup.

After repairing storage, a deployer can list frozen runs through the arc host and ask the worker hub to finish cleanup for each one.

```ts
for (const run of await arcade.arcHost.listRunViews({ frozen: true })) {
  await arcade.workerHub.removeRun(run.arcRunId);
}
```

### Work Events API

Work events are durable records of run activity. Connectors use them to render activity without exposing backend transcripts or operator diagnostics, and each connector authorizes access for its own audience. The kinds cover run and routine lifecycle, uncaught interruptions, parks, host-module calls and admitted outcomes, tool activity, question and permission waits, token usage, execution-control transitions, and node entry and exit. See [WorkEvent semantics](./observability.md#workevent).

#### `workerHub.registerWorkEventHandler(handler)`

```ts
registerWorkEventHandler(handler: WorkEventHandler): () => void
```

Notifies the handler after a retained work event is recorded and readable from history, and returns its unregister function. Each handler receives an isolated copy. Its retained deliveries follow append order within each run, independently of storage and other subscribers. Pending or failed callbacks cannot hold operational work; bounded queues may drop observations. Unregistering discards queued deliveries, while an already running callback may finish.

#### `workerHub.listWorkEvents(arcRunId)`

```ts
listWorkEvents(arcRunId: ArcRunId): Promise<WorkEvent[]>
```

Returns one run's work events in append order. Timestamps and generated IDs do not define ordering. The method applies no principal policy; the connector authorizes the caller.

### Run Views

A run view reports a run's stage and identity. `ArcHostService` serves run views; the worker hub exposes the owner lookup connectors use for authorization.

#### `workerHub.getRunOwnerPrincipal(arcRunId)`

```ts
getRunOwnerPrincipal(arcRunId: ArcRunId): Promise<string | undefined>
```

Returns the connector-supplied principal from the live run view. An unknown ID or a run whose removal has committed returns `undefined`.

#### `arcHost.getRunView(arcRunId)`

```ts
getRunView(arcRunId: ArcRunId): Promise<ArcRunView | undefined>
```

Returns the run's current view, or `undefined` if the run ID is unknown. Every view carries the run ID and owner principal. The stages are:

- `triggering`: trigger evaluation is in progress. Includes any known Arc ref and workspace.
- `handshaking`: activation awaits a handshake answer. Includes the Arc ref and handshake ID.
- `preparing`: activation is being prepared. Includes the Arc ref and any resolved workspace.
- `actioning`: execution has started, including completed, deflected, and poisoned runs. Includes the Arc ref, lifecycle, `reactivationCount`, timestamps, workspace, and artifact count. Lifecycle and count come from the same persisted state snapshot. Drivers can compare `generation` across reads to detect a new action session for the same run. Frozen runs and runs without an action session omit `generation`.

The view includes `returns` only when the run has completed and the root declares at least one key on its `returns` channel. The map contains only the values the root committed. Unset keys are omitted. If all declared keys are unset, the map is `{}`.

A preparation ID becomes unknown if preparation ends without starting execution under that ID. A failed authoritative read rejects; it does not become a missing view.

#### `arcHost.listRunViews(filter?)`

```ts
listRunViews(filter?: { ownerPrincipal?: string; frozen?: boolean | "all" } | string): Promise<ArcRunView[]>
```

Lists current run views, optionally for one owner. Each view includes `returns` under the same conditions as `getRunView`.

Passing an owner string is equivalent to `{ ownerPrincipal }`. By default, the list includes only unfrozen runs. Use `{ frozen: true }` for frozen durable views, or `{ frozen: "all" }` to include both. A frozen view retains its owner, lifecycle, and timestamps and carries `frozen: true`. The listing captures action session generations when the call begins. Views in `triggering`, `handshaking`, or `preparing` come first, ordered by run ID. `actioning` views follow, ordered by `updatedAt` descending, then run ID.

## Host Interface

Use `ArcHostService` directly when supplying your own execution driver. Applications using `WorkerHubService` let it handle this protocol. Address runs and frontiers with the IDs returned by the host.

To drive a run:

1. Call `begin` to open execution and receive a worklist of steps. Each step carries at most one run; several runs appear as several steps.
2. Handle each step by kind:
   - `trigger`: dispatch the trigger tasks and pass their reports to `advanceTrigger`.
   - `handshake`: present the handshake and pass the answer to `resolveHandshake`.
   - `action`: check `step.signal.aborted` before dispatching queued work. The signal belongs to the action session that produced the step. Dispatch its frontier tasks while the signal is live and pass each result to `advanceAction`.
   - `rejected`: the match was refused.
3. Deliver host module outcomes through advancement as they arrive. Host operations can leave a frontier `blocked` with no worker tasks; this frontier remains live while waiting for an outcome. Frontiers expose worker tasks, but no host-call briefs.
4. Stop the current lap when the frontier reports `canProgress: false`. Read `frontier.status` for its outcome.
5. Call `releaseTrigger(arcRunId)` to abandon pending trigger or handshake work, or `releaseAction(arcRunId, frontierId)` when finished with an action session.

Advancement accepts worker feedback or one host module outcome; trigger advancement also accepts an explicit step skip. Worker feedback carries the routine reports and, for action advancement, the per-instruction coverage for the frontier's tasks; a disposition among the reports decides the move and leaves the other results unacknowledged. A host module outcome carries one host call's resolution, interruption, or failure.

Both release methods abort the identified work immediately and resolve after cleanup, preserving durable progress and history. Repeated calls join ongoing cleanup and are harmless after retirement. Release returns no successor steps.

Each synchronous runtime call uses one ordered history snapshot. The arc host projects it by effective worker role for evaluations and tasks. Every transition acknowledgement takes a fresh snapshot, including pending activation messages exactly once. Exceeding the per-call transition limit poisons the run with `transition-limit-exceeded`.

### Arc Run API

#### `arcHost.recordMessage(arcRunId, message)`

```ts
await arcHost.recordMessage(arcRunId, {
  from: { kind: "audience", name: "originator" },
  to: { kind: "role", role: "reviewer" },
  content: "Use quarterly figures.",
});
```

The arc host timestamps and appends a `HistoryMessage`. For a live trigger probe, the host keeps the message in memory with that probe. For an activated run, it appends to the run’s history store. The returned `Promise<void>` resolves when recording completes. Recording leaves the frontier and its replay checkpoint unchanged. Tasks already on that frontier keep their original dialog, even if dispatch is still pending. Await the write before submitting feedback that needs the message. An interruption can proceed while a write is pending.

Use `to: { kind: "arcade" }` for a shared inbound. A worker reply names the role as sender and the audience as recipient. An answer names the audience as sender and the asking role as recipient. Permission decisions stay outside the dialog.

#### `arcHost.begin(input)`

```ts
begin(input: BeginInput): Promise<ArcHostStep[]>
```

Opens execution and returns the step worklist. The input either targets a run or requests activation.

A **targeted** begin takes `{ arcRunId }` to continue an active run without adding a message. It returns the run’s `action` step, or `[]` when the run is inactive or has no frontier to hand off. Concurrent begins for the same run are serialized.

The arc host reuses a retained action session when possible. Otherwise it opens a new one from durable state. Each action session has its own `generation`, which stays the same as the frontier advances. When resuming saved work, `begin` returns the frontier before delivering overdue host module outcomes; continue handling those outcomes through advancement.

An **activation** begin takes `{ principal, message }` and optional activation settings. The message starts each probe’s history. The host preserves the entire conversation for each match through any handshake rounds. Each fresh run receives its own copy. Deflected re-entry appends the selected probe’s conversation once to the existing run. Idle, rejected and joined outcomes leave existing histories unchanged.

The host appends the selected conversation one entry at a time. If a write fails during deflected re-entry, the host attempts to restore the prior run state. Entries already written remain in the history.

The host considers fresh runs under the latest registered documents and eligible deflected runs belonging to the same principal. Deflected runs use their existing Arc version and progress, so they can remain eligible after their source is replaced, even when the latest document no longer matches. Fresh and deflected evaluations keep separate run IDs, each with one current frontier. Activation choices become available when their trigger evaluations settle, including through explicit step skips.

A `handshake` step identifies the offered root by `arcRef` and exposes its authored `description` as `arcDescription`, preserving an empty string and omitting the field when the root supplies none. Matches sharing an `arcRef` produce one offer. The fresh selection represents the offer when it matches, otherwise the first matching deflected selection’s pinned revision represents it. A follow-on handshake uses the same selection.

Activation input accepts a cancellation `signal` that aborts unclaimed admission, including module setup before run IDs are returned. The call settles after cleanup; accepted actions complete independently. Returned pending work remains available until advancement or release, with the worker hub applying its waiting policy.

The host releases any trigger probe or action session it opened without handing off a step, including when `begin` rejects. Previously saved run progress is preserved.

#### `arcHost.advanceTrigger(arcRunId, input)`

```ts
advanceTrigger(
  arcRunId: ArcRunId,
  input: AdvanceTriggerInput,
): Promise<ArcHostStep[]>
```

Advances the named run's current trigger step with semantic feedback, a host module outcome, or `{ skip: { frontierId } }`. A skip relinquishes that step's unanswered work and preserves established matches. A stale skip returns `[]` without effects. Skip cannot be mixed with reports or module outcomes.

Each new trigger step projects the probe’s conversation for its worker roles. The call returns another `trigger` step, resulting handshake/action steps, or `[]` while other evaluations remain pending or no result is available. Process every returned step as part of the originating request.

A failed or deflected report ends only that trigger evaluation; successful siblings can still activate when the last evaluation settles. Keep the submitted report if you need its failure details. Existing deflected runs change only after successful re-entry.

#### `arcHost.releaseTrigger(arcRunId)`

```ts
releaseTrigger(arcRunId: ArcRunId): Promise<void>
```

Abandons the named run's pending trigger, handshake, or unclaimed activation preparation. Already claimed actions continue independently. Other pending evaluations can still advance their established matches; releasing the last pending evaluation discards unused collected matches. Use a step skip for best-effort continuation.

#### `arcHost.advanceAction(arcRunId, frontierId, input)`

```ts
advanceAction(
  arcRunId: ArcRunId,
  frontierId: string,
  input: AdvanceActionInput,
): Promise<ArcHostStep>
```

Applies worker feedback or one host module outcome, serialized per run. A skip input throws `TypeError` before mutation. Worker feedback names the frontier its routine was dispatched from; a host module outcome names the current frontier.

Only the current frontier can be advanced. Targeting a superseded frontier within the same action session returns the current frontier unchanged.

Returns one `action` step for the same run. Its `frontier.transitions` lists the position changes acknowledged during the call, which the worker hub records as node entered and exited work events under the Arc version the run executed. An uncaught interruption can end the lap with `canProgress: false` while the run lifecycle remains `active`; the frontier then carries the interruption's `id` and `reason` in `interruption`.

#### `arcHost.releaseAction(arcRunId, frontierId)`

```ts
releaseAction(arcRunId: ArcRunId, frontierId: string): Promise<void>
```

Releases an action session after its final result or when a failure prevents continuation. Further results from that session cannot advance the run. The worker hub calls this automatically. Keep the action session open during a pause or worker park so the run can resume.

Pass the ID of any frontier from the action session you want to release. A frontier from an earlier session cannot release its replacement. Call `begin` before further advancement. It waits for cleanup before opening a new action session.

#### `arcHost.resolveHandshake(id, values, opts)`

```ts
resolveHandshake(
  id: string,
  values: HandshakeResolution,
  opts?: { clientId?: string; signal?: AbortSignal },
): Promise<ResolveHandshakeResult>
```

Validates the answer to a staged activation handshake and returns:

- `ok` with the next step: a fresh activation's `action` step, a next-round `handshake` step, or a `rejected` step.
- `joined` with the run ID and captured `reactivationCount` of the selected active run, and no step.
- `missing` when the handshake is unavailable.
- `invalid` when the answer can be corrected while the handshake remains pending.

#### `arcHost.getRunWorkspaceContext(arcRunId)`

```ts
getRunWorkspaceContext(arcRunId: ArcRunId): Promise<{
  workspacePath: string;
  workspaceBundle: Record<string, string>;
  reactivationCount: number;
}>
```

Returns the workspace path, resolved workspace bundle, and reactivation count used to prepare work for a run. Trigger work uses the Arcade process directory; action work uses the run's workspace. The count starts at zero and increases when a deflected run re-enters; trigger-stage calls report zero.

The activating root's manifest in the captured snapshot supplies the bundle, including for imported tasks; an ambiguous trigger probe returns an empty bundle. Each result owns its bundle map.

#### `arcHost.freezeRun(arcRunId, expected?)`

Freezes a durable run for removal and retires its action session, if present. Drivers cannot begin or advance work on a frozen run, the worker hub cannot pause or resume it, and callers cannot join it, reactivate it through deflected re-entry, or use it as a replay source. Freeze persists across restart and hides the run from ordinary lookup.

A driver coordinates eligibility with its own execution control. Pass the observed actioning view to check that its lifecycle, reactivation count, update time, and action session `generation` still match. Passing `null` retries an ID absent from ordinary lookup while protecting any newly visible run. Omitting the precondition freezes the current durable run.

The result contains `arcRunId` and an `outcome` of `frozen`, `changed`, or `missing`. Repeated calls on a frozen run return `frozen`. A `changed` result leaves any current action session intact and tells the driver to read the run again and reassess eligibility.

Freeze waits for an in-flight progress write. During host-module submission, a successful freeze commits before aborting the submission. A failed freeze write leaves its acknowledgment eligible to advance the run.

#### `arcHost.removeRun(arcRunId)`

Deletes a frozen run's replay steps and checkpoints, then its durable state. A custom driver finishes its own cleanup before calling this method. Returns `{ outcome, arcRunId }` with `removed` on success, `missing` for an absent run, or `in-use` for an unfrozen run. A storage failure throws and leaves the frozen state available for retry.

### Replay API

Use replay to inspect where a run would continue under an updated Arc, create a continuation on that Arc, or return to an earlier point under the original Arc. These operations leave the source run unchanged. See [replay, jump, and rewind](./arcade.md#replay-jump-and-rewind) for the model.

Record runs with a replay store and retain the corresponding history store across restarts. Verification reuses recorded results without dispatching workers or executing host operations. Creating a continuation leaves pending work unstarted. Call `begin` to continue an active run. Host module resources in the new run operate independently of the source run. See [replay limitations](./host-modules/time.md#replay-limitations) for how recorded time values and deadlines affect continuation.

An `ActionReplayPosition` identifies an action point by `reactivationCount` and `index`, with `stage: "action"`. Reactivation count zero is the initial activation; each re-entry starts another count. Index zero is the start of that activation or re-entry, before any action work. Later indexes identify recorded action outputs, before any associated report is applied. Use positions from the run's recorded history; an invalid or unavailable position rejects the operation.

#### `arcHost.verifyReplay(sourceArcRunId, candidateArcRef, opts?)`

```ts
verifyReplay(
  sourceArcRunId: ArcRunId,
  candidateArcRef: ArcRef,
  opts?: { untilPosition?: ActionReplayPosition },
): Promise<CompatibleReplay | FailedReplay>
```

Checks the source run's recorded progress against the registered candidate Arc and returns:

- `status: "incompatible"`: the candidate cannot reproduce the initial activation. `reason` explains the mismatch and `position` identifies where it occurred.
- `status: "compatible"`: the candidate has a handoff point, identified by the final entry in `result.regenerated.checkpoints`. A `handoff` of `"reproduced"` means replay reached the end of the recorded path or the requested position. A `handoff` of `"diverged"` means replay stopped at the first change, preserving every completion successfully reused before it.

`untilPosition` limits how far replay proceeds. If reproduced, replay stops before applying the report at that position, if any. Divergence before or at the requested position returns the actual candidate handoff with `"diverged"`; inspect the returned position rather than assuming the requested one was reached.

Verification creates no run and starts no pending work. Unusable replay history and execution failures reject the promise rather than returning a compatibility result.

#### `arcHost.jump(sourceArcRunId, candidateArcRef, opts?)`

```ts
jump(
  sourceArcRunId: ArcRunId,
  candidateArcRef: ArcRef,
  opts?: { untilPosition?: ActionReplayPosition },
): Promise<JumpedReplay | FailedReplay>
```

Checks the candidate using the same rules as `verifyReplay`. A compatible result includes the new run's `arcRunId`; an incompatible result creates no run.

The new run continues from the candidate handoff with reused work already completed. For example, if the source completed A and then reached B, and the candidate replaces B with C, the new run keeps A completed and waits at C. Call `begin` to execute its pending work. A completed handoff needs no further work; a deflected handoff requires ordinary re-entry.

The last entry of the successful result's `regenerated.checkpoints` is the installed handoff; its position supplies the successor's initial `reactivationCount`. The new run uses the candidate Arc version checked by this call and has its own replay history. The successor inherits the source conversation through the handoff checkpoint. Live work sees the candidate role’s projection of those entries. A jump fails if the required history is unavailable. It can be verified, jumped, or rewound again.

#### `arcHost.rewind(sourceArcRunId, atPosition)`

```ts
rewind(
  sourceArcRunId: ArcRunId,
  atPosition: ActionReplayPosition,
): Promise<{ arcRunId: ArcRunId }>
```

Creates a new run at the selected recorded action position under the source run's Arc version and returns its `arcRunId`. Work before that position stays completed; work at or after it can run again. Call `begin` to continue an active rewound run.

The successor receives the ordered history through the selected checkpoint. Each role sees its own projection of that history, including when execution switches roles. A rewind fails if the required history is unavailable. Rewind leaves the workspace and external effects in place.

## Worker Interface

The worker hub turns registered backends into live workers at startup and dispatches each routine to the worker selected for its task. Backend implementations import this protocol from `arcade`.

### Backend Registration And Startup

#### `workerHub.addBackend(name, backend)`

```ts
addBackend(name: string, backend: Backend): void
```

Registers one trusted backend under a name accepted by `BackendNameSchema`. Registration closes when `start()` begins.

Declare the supported slot kinds: default, role, and fast-trigger. An optional synchronous worker-slot schema validates and normalizes backend-specific configuration. Its output must be canonical JSON and preserve the reserved `backend`, `kind`, and `role` fields. Use `createWorkerSlotSchema(...)` to define the schema and `defineBackend(...)` to apply validation to direct factory calls as well as worker startup through the hub. Implement `createWorker(host, slot)` to return a distinct worker for each slot.

#### `workerHub.start(options?)`

```ts
start(options?: {
  workers?: RawWorkersConfig;
}): Promise<void>
```

Starts the configured workers and captures the `generation` of each current action session through `arcHost.listRunViews({ frozen: "all" })` before admitting new work. The worker hub finishes removal of frozen runs and announces eligible restart parks for active runs. A failed cleanup is scheduled for retry while startup continues with the remaining runs. All slots must validate and all workers must start successfully before work can be dispatched. A startup failure cleans up workers already created and rejects with the startup error. Each worker receives a canonical JSON state store scoped to its backend and slot.

Routing sends trigger-stage semantic work to the fast-trigger slot, and other work to the explicit role slot, then an in-process role worker, then the default slot. Work with no available worker is reported as unavailable.

### Routine Execution

Implement `Worker.run(input)` to prepare and execute the supplied task using its routine context, effects, and diagnostics, and return one routine report. Treat the task descriptor as immutable. A throw signals an unexpected worker failure.

The hub serializes invocation preparation, execution, and continuity updates by worker instance, run, and context key. Distinct contexts may call `run` concurrently, so keep effects, diagnostics, and retained state associated with their routine. Supplied workspaces may be shared; deployments provide filesystem isolation when required.

Follow the routine context's resume instruction: `fresh-start` reruns work that paused before its worker began; `continue` asks the worker to continue retained work through its own mechanism. Neither carries text; which turn, if any, continues a provider session is the backend's choice.

`disposeRoutine` releases the routine's ownership after its invocation settles. It must be idempotent and preserve other invocations, including a successor using the same context. Backends may retain reusable resources in bounded idle caches after detaching the routine's handlers and payloads. Worker shutdown releases the remaining resources.

### Command Execution

Workers may implement `command(input: CommandInput): Promise<CommandResult>`. Commands share routine context ordering. The backend owns environment preparation, execution, and cleanup; its promise must settle only after releasing active context use.

### Routine Reports

Return a `RoutineReport` matching `RoutineReportSchema`. Each report belongs to exactly one category, named by its discriminator field:

| Report | Meaning |
| --- | --- |
| `outcome: "completed"` | The work completed. Semantic work supplies the requested results under `semantic`. |
| `outcome: "disposition", deflect: {}` | The worker concluded that the frontier's work does not belong at its node. |
| `outcome: "disposition", interrupt: { id, reason? }` | The worker reports an interruption, identified by `id` with an optional `reason`. |
| `suspension: "paused"` | The worker retained its exact continuation for an explicit resume. |
| `suspension: "capacity-limited"` | Provider capacity prevented completion. The worker hub parks the run and applies its retry policy. |
| `suspension: "transport-lost"` | Provider transport was lost. The worker hub parks the run and applies its retry policy. |
| `cancellation: "superseded"` | The work was superseded and retains no continuation. |
| `error: "failed"` | The worker reached a known terminal failure, with a code and message. |
| `error: "unavailable"` | The selected worker cannot accept the task, with a code and message. The worker hub treats the task as undispatched. |

A disposition completes the routine but concludes the task's whole frontier rather than answering the task. Arc decides the run's resulting state through its catch and propagation rules. A worker reports only the dispositions its task lists in `allowedDispositions`. The worker hub runs no further tasks of the batch after a disposition, and the disposition overrides the batch's other results, including failures.

Any report may carry `backendDetails`, a patch over the routine's durable backend evidence: omitting it keeps the prior value, `null` clears it, and any other canonical JSON value replaces it.

Agent-authored reports use `AgentRoutineReportSchema`, which admits only completed and failed reports and excludes dispositions, control outcomes, and `backendDetails`.

The package also exports task renderers, stock instruction and semantic prompt builders, structural report validators, and `parseAgentJsonOutput(...)`. Use these helpers to prepare tasks and validate report structure. Completed semantic reports must also supply results for every requested item; unrequested results are ignored.

## Branch Simulation

### `simulator.simulate(options)`

```ts
simulate(options: SimulationOptions): Promise<SimulationResult>
```

Explores an Arc from its trigger under modeled inputs and returns path comparisons, scenario results and coverage. Supply `arcRef` and `dialog`; see the [Simulation API reference](./simulation.md) for options, related types, limits and draft setup.

### `simulator.getPath(id)`

```ts
getPath(id: SimulationPathId): Promise<SimulationPath>
```

Pass an ID from `result.paths` or either side of a comparison. The path contains the replay recording (`arcRef`, recorded `steps`, and action `checkpoints`), the modeled choices, the stopping outcome, and an ordered JSONL trace in `traceJsonl`. Use `result.unexplored[].prefixId` to inspect where exploration stopped early.

### `simulator.release(id)`

```ts
release(id: SimulationId): Promise<void>
```

Pass `result.id` after inspecting its paths. Releasing the simulation frees its retention slot and invalidates all its path IDs.
