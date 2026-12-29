import { RotateCwIcon, Trash2Icon } from "lucide-react";
import { observer } from "../../base/signals.ts";
import { cancel, drain, ownerOf, pending } from "../../data/outbox.ts";
import { confirmAction } from "../../lib/confirm.ts";
import { hello } from "../../lib/store.ts";
import "./queue.css";

export const Outbox = observer(function Outbox({
	target,
}: {
	target?: string;
}) {
	const owner = ownerOf(hello.value);
	const items = pending.value.filter(
		(e) => e.owner === owner && (!target || e.target === target),
	);
	if (!items.length) return null;
	return (
		<section className="q-strip q-outbox" aria-label="Device outbox">
			<details open>
				<summary className="q-head">
					<span role="status">{items.length} queued on this device</span>
				</summary>
				<ul className="max-h-[24vh] m-0 p-0 overflow-x-hidden overflow-y-auto list-none">
					{items.map((e, i) => {
						const head =
							items.findIndex((other) => other.target === e.target) === i;
						return (
							<li className="q-row" key={e.req.clientId}>
								<div className="min-w-0">
									<strong className="block truncate">{e.label}</strong>
									<div className="whitespace-pre-wrap [overflow-wrap:anywhere]">
										{e.req.body || "Attachment"}
									</div>
									<span className="text-muted-foreground">
										{e.error ||
											(head
												? "Waiting for connection"
												: "Waiting for earlier message")}
									</span>
								</div>
								<div className="q-actions">
									{head && (
										<button
											type="button"
											className="ds-btn is-sm is-primary"
											onClick={() => void drain(e)}
										>
											<RotateCwIcon aria-hidden="true" />
											<span>Retry</span>
										</button>
									)}
									<button
										type="button"
										className="ds-btn is-sm is-danger"
										onClick={async () => {
											if (
												await confirmAction({
													title: "Remove this unsent message?",
													body: `Your message to ${e.label} will not be sent.`,
													confirmLabel: "Remove message",
													destructive: true,
												})
											)
												void cancel(e);
										}}
									>
										<Trash2Icon aria-hidden="true" />
										<span>Remove</span>
									</button>
								</div>
							</li>
						);
					})}
				</ul>
			</details>
		</section>
	);
});
