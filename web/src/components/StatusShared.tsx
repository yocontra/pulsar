import { useState } from "react";
import type { FailureKind } from "../api/client.ts";
import { offlineCopy } from "../lib/reach.ts";
import { FAILURE_COPY, type FIRST_RUN_STEPS } from "../lib/status-copy.ts";
import { retry } from "../lib/store.ts";

export function useFailureScreen(kind: FailureKind, mobile: boolean) {
	const [busy, setBusy] = useState(false);
	const copy =
		kind === "offline"
			? { ...FAILURE_COPY.offline, ...offlineCopy(mobile) }
			: FAILURE_COPY[kind];
	const onRetry = async () => {
		setBusy(true);
		await retry();
		setBusy(false);
	};
	return { copy, busy, onRetry };
}

export function FailureMore({
	kind,
	showNote = true,
}: {
	kind: FailureKind;
	showNote?: boolean;
}) {
	const entry = FAILURE_COPY[kind];
	if (entry.bullets)
		return (
			<ul>
				{entry.bullets.map((b) => (
					<li key={b}>{b}</li>
				))}
			</ul>
		);
	if (entry.command)
		return (
			<>
				<p>On that machine, run:</p>
				<pre className={showNote ? "mono" : undefined}>{entry.command}</pre>
				{showNote && entry.note && <p>{entry.note}</p>}
			</>
		);
	return entry.note ? <p>{entry.note}</p> : null;
}

export function FirstRunStepBody({
	step,
	codeClassName,
}: {
	step: (typeof FIRST_RUN_STEPS)[number];
	codeClassName?: string;
}) {
	return (
		<>
			<strong>{step.lead}</strong>{" "}
			{"code" in step ? (
				<>
					{step.bodyPrefix}
					<code className={codeClassName}>{step.code}</code>
					{step.bodySuffix}
				</>
			) : (
				step.body
			)}
		</>
	);
}
