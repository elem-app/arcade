# Interruption Control

`host:int-ctrl` lets an Arc subscribe to events that interrupt a run. Each subscription pairs a case with an interruption ID that the Arc can match in `this.catchInterruption`.

## Subscription lifetime

Call `IC.$subscribe` during an action. Pass the case as a single interpolated host variable and the interruption ID as a string. Arcade passes the ID through unchanged.

A run can have one subscription per case across all roles. A second subscription to the same case fails host call setup, even with the same role and ID.

A subscription stays active across interruptions. To remove it, call `IC.$unsubscribe` with the same case from the subscribing role. The call has no effect if that role has no subscription to the case. Once the case is free, another role may subscribe with the same interruption ID.

On restart, Arcade reconstructs subscriptions from the run’s recorded calls in order. Reconstruction does not send another interruption.

## Cases

### `IC.Cases.unsolicitedUserMessage`

This case fires when the owner sends a message to the running Arc, excluding replies to questions and permission requests. Subscribe from the role that should see the message.

#### Example

An Arc is comparing ten suppliers. After seeing the first few findings, the owner says, “That's enough research. Recommend suppliers based on the findings so far.”

```js
"arc";
import IC from "host:int-ctrl";

function Main() {
  this.trigger = () => true;

  let reportNow = Bool();
  reportNow.$set(false);

  this.catchInterruption = () => {
    if (this.interruption.id == "user-update") {
      reportNow.$set(
        judge(
          `Does ${user} want recommendations now, without further research?`,
        ),
      );
      return true;
    }
    return false;
  };

  IC.$subscribe(`${IC.Cases.unsolicitedUserMessage}`, "user-update");

  if (!reportNow) {
    $instruct("Research and compare ten potential suppliers.");
  }

  IC.$unsubscribe(`${IC.Cases.unsolicitedUserMessage}`);
  $instruct("Recommend suppliers based on the research completed so far.");
}
```

The catch evaluates the owner's message in the subscribing role's dialog. If the user wants recommendations now, `reportNow` becomes true and the Arc skips the remaining research. Otherwise, research continues. The Arc unsubscribes before asking for recommendations.

#### Message delivery

The connector authenticates the sender as the run’s owner and [submits the message](../service-apis.md#workerhubsubmitinboundmessage-options) with the run ID and the owner’s principal. Only the originator can send an unsolicited message. Omit `metadata.askId` entirely. If the field is present, Arcade treats the message as an answer.

```ts
const events = workerHub.submitInbound({
  arcRunId,
  content:
    "That's enough research. Recommend suppliers based on the findings so far.",
  metadata: { principal },
});
```

Arcade records the message once in the subscribing role’s dialog, shared by that role’s contexts. Two identical submissions produce two turns. If a second message interrupts an unfinished catch, the latest catch can see both turns.

The module sends the authored interruption ID and omits `reason`. Inside `this.catchInterruption`, Arc exposes the ID as `this.interruption.id` and an empty string as `this.interruption.reason`.

A paused run rejects unsolicited messages. Cancellation before the history write prevents delivery. Once writing starts, the connector can disconnect and delivery continues. A failed write fails the submission and sends no interruption.

A `continued` event acknowledges the write and submission of the interruption. A concurrent pause can defer processing until resume, and a run that finishes during delivery can retain the message without running the catch.
