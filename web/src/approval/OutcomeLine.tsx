import {
	CircleCheckIcon,
	CircleMinusIcon,
	CircleSlashIcon,
	ClockIcon,
} from "lucide-react";
import { useState } from "react";
import { useNow } from "../data/clock.ts";
import { hrefFor, route } from "../lib/router.ts";
import { observer } from "../lib/signals.ts";
import { attention } from "../lib/store.ts";
import { nextAttention } from "./attention.ts";
import { openAttention } from "./focus.ts";

export const awaitingProvider = (outcome: string) =>
	outcome.startsWith("Answer submitted. Waiting for provider confirmation.");
export const unconfirmedProvider = (outcome: string) =>
	outcome.startsWith("Provider did not confirm your answer.");

/** An answered prompt in the conversation: one line where its card was. */
export function OutcomeLine({
	outcome,
	denied,
	next,
}: {
	outcome: string;
	denied?: boolean;
	next?: string;
}) {
	const no =
		denied ||
		/^(Denied|Declined|Keep|Expired|Already answered: (Denied|Declined))/i.test(
			outcome,
		);
	return (
		<>
			<p
				className={`prompt-outcome flex items-center gap-2 mt-1 mb-2 px-3 py-2 rounded-[var(--ds-radius-md)] text-[length:var(--ds-text-secondary)] font-medium [&_svg]:flex-none [&_svg]:size-4 ${no ? "no bg-[var(--ds-surface-2)] text-[var(--ds-text-2)]" : "bg-[var(--ds-success-soft)] text-[var(--ds-success-text)]"}`}
				role="status"
				id="approval"
			>
				{awaitingProvider(outcome) ? (
					<ClockIcon aria-hidden="true" />
				) : unconfirmedProvider(outcome) ||
					/^(Connection closed|Closed:)/.test(outcome) ? (
					<CircleMinusIcon aria-hidden="true" />
				) : no ? (
					<CircleSlashIcon aria-hidden="true" />
				) : (
					<CircleCheckIcon aria-hidden="true" />
				)}
				<span>{outcome}</span>
			</p>
			{next && <NextRequest requestId={next} />}
		</>
	);
}

export const NextRequest = observer(function NextRequest({
	requestId,
}: {
	requestId: string;
}) {
	const [busy, setBusy] = useState(false);
	const [notice, setNotice] = useState("");
	const now = useNow();
	const hasNext = !!nextAttention(attention.value, requestId, now);
	if (!hasNext && !busy && !notice) return null;

	async function next() {
		const from = hrefFor(route.peek());
		setBusy(true);
		setNotice("");
		try {
			const [{ queryClient }, { defs }] = await Promise.all([
				import("../data/hooks.ts"),
				import("../data/queries.ts"),
			]);
			const { items } = await queryClient.fetchQuery({
				...defs.attention(),
				staleTime: 0,
			});
			attention.value = items;
			if (from !== hrefFor(route.peek())) return;
			const item = nextAttention(items, requestId, Date.now());
			if (item) await openAttention(item, true);
		} catch {
			setNotice("Couldn’t check requests. Try again.");
		} finally {
			setBusy(false);
		}
	}
	return (
		<div className="flex flex-wrap items-center gap-2 text-[var(--ds-text-2)]">
			<button
				type="button"
				className="d-btn sm [[data-platform=phone]_&]:min-h-[44px]"
				disabled={busy}
				onClick={() => void next()}
			>
				{busy ? "Checking requests…" : "Next request"}
			</button>
			{notice && <span role="status">{notice}</span>}
		</div>
	);
});
