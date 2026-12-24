import { isDeepStrictEqual } from "node:util";

import type { ArcRunId } from "../types/core.js";
import type { HostModule } from "../types/host-module.js";
import type { InboundMessage } from "../types/messaging.js";
import type { ArcHostService } from "./arc-host.js";
import { answerHistoryMessage } from "./dialog-projection.js";
import { intCtrlDeclaration } from "./host-module-declarations.js";
import type { InboundDecision, WorkerHubService } from "./worker-hub.js";

const unsolicitedUserMessage = [
  {
    kind: "hostVar",
    module: "int-ctrl",
    path: ["Cases", "unsolicitedUserMessage"],
  },
];

type Subscription = {
  hostCallId: string;
  signal: AbortSignal;
  role: string;
  interruptionId: string;
};

/** Owns the unsolicitedUserMessage subscription for each live action run. */
export class IntCtrlModule {
  readonly #subscriptions = new Map<ArcRunId, Subscription>();

  readonly #observedSignals = new WeakSet<AbortSignal>();

  constructor(
    private readonly arcHost: ArcHostService,
    private readonly workerHub: WorkerHubService,
  ) {}

  readonly module: HostModule = {
    declaration: intCtrlDeclaration,
    submit: async (submissions, { arcRunId, signal }) => {
      signal.throwIfAborted();
      // A fresh execution receives retained calls in their original order.
      // Publish only the final subscription, after validating the whole batch.
      const prior = this.#subscriptions.get(arcRunId);
      let current = prior?.signal === signal ? prior : undefined;
      const resolutions: string[] = [];
      const acks = submissions.map(({ call, context, effects, worker }) => {
        const { hostCallId, operation } = call;
        if (context.arcRunId !== arcRunId)
          throw new Error("Interruption control requires an action run.");
        if (
          call.target.length ||
          !isDeepStrictEqual(call.arguments[0], unsolicitedUserMessage)
        )
          throw new TypeError("Expected IC.Cases.unsolicitedUserMessage.");
        const failed = effects.some(
          ({ hostCallOutcome }) => hostCallOutcome.kind === "failure",
        );
        if (operation === "subscribe") {
          const id = call.arguments[1];
          if (call.arguments.length !== 2 || typeof id !== "string")
            throw new TypeError("Expected a string interruption ID.");
          if (!failed) {
            if (current && current.hostCallId !== hostCallId)
              throw new Error(
                "IC.Cases.unsolicitedUserMessage already has a subscription in this run.",
              );
            current ??= {
              hostCallId,
              signal,
              role: worker.role,
              interruptionId: id,
            };
          }
        } else if (operation === "unsubscribe" && call.arguments.length === 1) {
          if (!failed && current?.role === worker.role) current = undefined;
        } else throw new TypeError("Invalid interruption control operation.");
        if (
          !failed &&
          !effects.some(
            ({ hostCallOutcome }) => hostCallOutcome.kind === "resolution",
          )
        )
          resolutions.push(hostCallId);
        return { hostCallId };
      });
      if (current !== prior) {
        if (current) {
          this.#subscriptions.set(arcRunId, current);
          if (!this.#observedSignals.has(signal)) {
            this.#observedSignals.add(signal);
            signal.addEventListener(
              "abort",
              () => {
                if (this.#subscriptions.get(arcRunId)?.signal === signal)
                  this.#subscriptions.delete(arcRunId);
              },
              { once: true },
            );
          }
        } else this.#subscriptions.delete(arcRunId);
      }
      for (const hostCallId of resolutions) {
        this.workerHub.enqueueModuleEffect(
          arcRunId,
          {
            hostCallId,
            hostCallOutcome: { kind: "resolution" },
          },
          signal,
        );
      }
      return acks;
    },
    releaseRun: async (arcRunId) => {
      this.#subscriptions.delete(arcRunId);
    },
  };

  /** Record an owner update for the subscribing role and submit its interruption. */
  async admitInbound(
    message: InboundMessage,
    _submissionId: string,
    signal: AbortSignal,
  ): Promise<InboundDecision> {
    const { arcRunId, audience, metadata, content } = message;
    if (arcRunId === undefined) return { kind: "pass" };
    const subscription = this.#subscriptions.get(arcRunId);
    if (!subscription) return { kind: "pass" };
    const principal = metadata?.principal;
    if (
      (audience !== undefined && audience.name !== "originator") ||
      typeof principal !== "string" ||
      !principal
    )
      return {
        kind: "rejected",
        reason: "An originator message requires an authenticated principal.",
      };
    const run = await this.arcHost.getRunView(arcRunId);
    if (
      signal.aborted ||
      run?.stage !== "actioning" ||
      run.lifecycle !== "active" ||
      run.ownerPrincipal !== principal
    )
      return {
        kind: "rejected",
        reason: "Only the owner of an active run can send an update.",
      };
    const control = await this.workerHub.getExecutionControlView(arcRunId);
    if (
      signal.aborted ||
      control.status !== "running" ||
      subscription.signal.aborted ||
      this.#subscriptions.get(arcRunId) !== subscription
    )
      return { kind: "rejected", reason: "The run is not accepting updates." };

    await this.arcHost.recordMessage(
      arcRunId,
      answerHistoryMessage(content, { name: "originator" }, subscription.role),
    );
    this.workerHub.enqueueModuleEffect(
      arcRunId,
      {
        hostCallId: subscription.hostCallId,
        hostCallOutcome: {
          kind: "interruption",
          interruption: { id: subscription.interruptionId },
        },
      },
      subscription.signal,
    );
    return { kind: "handled" };
  }
}
