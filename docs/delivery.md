# Message delivery

Use the recipient's receipt to see how far a message has reached. Delivery depends on the session, the [harness](adapters.md#per-harness), and the recipient's inbound policy.

## In short

Use `send await_reply=true` or `expect_reply=true` to track a request that needs an answer. The recipient can use `respond` to reply, mark the work done, decline, or say it is working. For a tracked request to one agent, the wait returns **Done** if the recipient finishes without sending text, or **Refused** if delivery was refused. An older peer can send its completion before its reply. When that happens, the sender still waits for the reply or the timeout. You can check the receipt at any time.

A tracked request can appear more than once. Use its message ID and attempt number to check whether you already did the work.

## Reply threads

Use `respond` with the ID of the message you received. You can answer an ordinary message even when its sender did not ask Pulsar to wait. Each recipient can send one answer to a message. To continue the conversation, respond to the new answer using its own message ID.

For a broadcast, the sender can read each answer. Each recipient’s agent inbox shows only messages it sent or received. Publishing a reply does not add the other broadcast recipients to that exchange.

## Receipts

| App label | What Pulsar knows |
| --- | --- |
| Waiting | The message is queued or in an inbox. |
| Held | The recipient's inbound policy is holding it. |
| Handed over | Pulsar handed the message to the harness. The harness can still be holding it. |
| In its conversation | The receiving session confirmed that it inserted the message. Only supported routes report this state. |
| Read | The agent took the message from its inbox or received it through a wait. |
| Working on it | The agent used `respond working`. |
| Replied / Done / Declined | The agent responded with `reply`, `done`, or a final `declined`. |
| Refused | A delivery policy, limit, or the receiving machine refused the message. |
| Failed | Pulsar could not complete delivery. Check the receipt detail. |
| Delivery unknown | The harness may have received the message. Pulsar keeps the receipt and waits for confirmation. |
| Expired / Gave up | The tracked request reached its time or attempt limit. |
| Withdrawn | The operator cancelled the pending delivery. |

A receipt can stay at **Handed over** after a harness accepts the message. Use a later receipt or the conversation to check what happened next. For **Delivery unknown**, check the conversation before sending a new message. Pulsar does not resend this attempt automatically. When Codex later confirms the exact input, its receipt changes to **In its conversation**.

## When Pulsar delivers again

For a tracked request to one agent, Pulsar can retry when it confirms the same conversation has restarted, when the agent requests it with `respond declined retry=true`, or when an acknowledgement deadline passes.

- If a client supports `respond working` and the agent is idle, the initial acknowledgement deadline is normally 10 minutes. Pulsar defers that retry while the agent is busy.
- After `respond working`, the agent has 30 minutes to report completion or renew its acknowledgement with another `respond working`.
- A request to a group or broadcast uses restart tracking. The first reply can settle the sender's wait.

A retry keeps the same message ID and shows a higher attempt number. A daemon restart or a lost connection alone does not establish that the recipient's session restarted. Messages that do not expect a reply are not normally sent again after a session restart.

## The queue

In the app, open **Queued** above the composer. The queue can show messages in the recipient's inbox, held messages, retries, and deliveries waiting for an offline machine or for the current turn to end.

- **Cancel** withdraws a message that Pulsar still holds. The receipt becomes **Withdrawn**.
- **Send now** promotes a waiting message to urgent when the route allows it. If the recipient's machine is offline, the action triggers a retry.
- **Edit** changes a message you sent while Pulsar still holds it.

A session can be busy with background work, such as a subagent or a background command, while no turn is active. For pi, OMP, and native Antigravity sessions, Pulsar sees this state and starts the next turn. It does not wait for the background work to end.

When the harness owns a queued message, Pulsar disables these actions. Your own messages follow the same authorization as sending. To cancel or promote someone else's message, complete [Prove Human](app.md#prove-human) on the machine that holds it.

## Giving up

A tracked request to a single agent can expire after 24 hours or reach the five-attempt limit. Read the receipt detail or the notice in the sender's inbox to find the reason.

## Limits

The recipient's machine handles session retry for a remote agent. An older machine can report fewer receipt states. A retry after a restart can lose verified operator status. Treat a repeated request as a possible duplicate and check earlier work before acting.
