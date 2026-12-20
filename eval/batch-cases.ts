/** Both workers must wait for their own answer before the coordinator can reply. */
export const concurrentWorkersArc = `"arc";
function Main() {
  this.trigger = () => true;
  this.hostParams = { workerRole: "coordinator" };
  batch(
    $instruct(
      \`Ask \${user} for their shipping account code and wait for their answer.
Once they answer, reply to \${user} with exactly "Shipping account: <code>", replacing <code> with the code they provided.
Do not ask about billing or send any other messages.\`,
      { hostParams: { workerRole: "shipping" } },
    ),
    $instruct(
      \`Ask \${user} for their billing account code and wait for their answer.
Once they answer, reply to \${user} with exactly "Billing account: <code>", replacing <code> with the code they provided.
Do not ask about shipping or send any other messages.\`,
      { hostParams: { workerRole: "billing" } },
    ),
  );
  $instruct(\`Reply to \${user} with exactly "Account collection complete."\`);
}`;

/** Nonadjacent instructions for the writer address different audiences. */
export const consolidatedInstructionsArc = `"arc";
import Audience from "host:audience";
function Main() {
  this.trigger = () => true;
  batch(
    $instruct(
      \`Reply to \${user} with exactly "Tracking: <tracking number>", using the tracking number from the shipment details.\`,
      { hostParams: { workerRole: "writer" } },
    ),
    $instruct(
      \`Reply to \${user} with exactly "Warehouse: <warehouse>", using the dispatch warehouse from the shipment details.\`,
      { hostParams: { workerRole: "dispatcher" } },
    ),
    $instruct(
      \`Notify \${Audience.supervisor} with exactly "Reconciliation: <reference>", using the internal reconciliation reference from the shipment details.\`,
      { hostParams: { workerRole: "writer" } },
    ),
  );
}`;

/** Arc requests another application after observing a refusal. */
export const independentLoopArc = `"arc";
function Main() {
  this.trigger = () => true;
  this.hostParams = { workerRole: "coordinator" };
  let approved = Bool();
  let quantity = Num();

  batch(
    $instruct(
      \`Reply to \${user} with exactly "Order received: <order ID>", using the order ID from their request.\`,
      { hostParams: { workerRole: "writer" } },
    ),
    $instructLoop(
      \`Ask \${user} exactly "Do you approve releasing this order now?" and wait for their answer.
Ask once each time you receive this instruction, even if the user previously declined.
After receiving their answer, finish this instruction without sending another message or asking another question.\`,
      {
        hostParams: { workerRole: "reviewer" },
        resolveWhen: () => {
          $observe(approved, \`Does the most recent answer from \${user} to the release approval question explicitly approve release?\`);
          return approved == true;
        },
      },
    ),
    $observe(quantity, \`How many units did \${user} request in the original order?\`),
  );
  $instruct(\`Reply to \${user} with exactly "Release approved for \${quantity} units."\`);
}`;
