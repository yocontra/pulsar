import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { api } from "../api/client.ts";
import { Btn } from "../components/ui/kit.tsx";
import { Select } from "../components/ui/select.tsx";
import { useChildMessageRoute } from "../data/child-message-route.ts";
import { useAgent, useAgents } from "../data/hooks.ts";
import { keys } from "../data/keys.ts";
import { queryClient } from "../data/runtime.ts";
import { addAgentDraftText } from "../lib/composer-draft.ts";
import { backBy, navigate, stack } from "../lib/router.ts";
import { showToast } from "../lib/store.ts";

type ReviewP = {
	agentId: string;
	path: string;
	source: string;
	excerpt?: string;
	first?: number;
	at: number;
	through?: number;
	lines: string[];
	onClose: () => void;
	onHandoff?: (quote: string) => void;
};

export function ReviewLines({
	agentId,
	path,
	source,
	excerpt,
	first = 1,
	at,
	through = at,
	lines,
	onClose,
	onHandoff,
}: ReviewP) {
	const [start, setStart] = useState(String(at));
	const [end, setEnd] = useState(String(through));
	const [error, setError] = useState("");
	const firstInput = useRef<HTMLInputElement>(null);
	useEffect(() => firstInput.current?.focus(), []);
	const pages = stack.peek();
	const found = pages.findLastIndex(
		(r) => r.view === "agent" || r.view === "subagent",
	);
	const origin = pages[found];
	const childId = agentId.includes("/sub:")
		? agentId
		: typeof history.state?.reviewChild === "string"
			? (history.state.reviewChild as string)
			: origin?.view === "subagent"
				? origin.id
				: "";
	const child = useQuery(
		{
			queryKey: keys.subagent(childId),
			queryFn: () => api.subagent(childId),
			enabled: !!childId,
		},
		queryClient,
	).data;
	const childRoute = useChildMessageRoute(child);
	const [chooseChat, setChooseChat] = useState(false);
	const [otherId, setOtherId] = useState("");
	const agents = useAgents({ selector: "", sort: "name", enabled: chooseChat });
	const sourceAgent = useAgent(
		!childId || (chooseChat && childId !== agentId) ? agentId : null,
	).data;
	const archived = childId ? child?.archived : sourceAgent?.archived;
	const last = first + lines.length - 1;
	function reviewText() {
		const lo = Number(start),
			hi = Number(end);
		if (
			!Number.isSafeInteger(lo) ||
			!Number.isSafeInteger(hi) ||
			lo < first ||
			hi > last ||
			lo > hi
		)
			return null;
		const snippet = lines.slice(lo - first, hi - first + 1).join("\n");
		const range = hi === lo ? String(lo) : `${lo}-${hi}`;
		const location = excerpt
			? `${path} (${source}, excerpt ${lo === hi ? "line" : "lines"} ${range})`
			: `${path}:${range} (${source})`;
		return `${location}\n\n${snippet
			.split("\n")
			.map((l) => `    ${l}`)
			.join("\n")}\n\n`;
	}

	return (
		<form
			className="cv-review-form flex items-center gap-2 flex-wrap min-w-0 px-2.5 py-1.5 text-[length:var(--ds-text-secondary)] [&_input]:w-[5.5em] [&_input]:p-[3px] [&_input]:border [&_input]:border-[var(--ds-code-border)] [&_input]:rounded [&_input]:text-inherit [&_input]:bg-transparent"
			aria-label="Review lines"
			onSubmit={(e) => {
				e.preventDefault();
				const quote = reviewText();
				if (!quote) return;
				const destination = chooseChat ? otherId : "";
				if (archived && !destination) return;
				if (
					destination &&
					!agents.items.some((a) => a.id === destination && !a.archived)
				) {
					setError("Choose an open chat.");
					return;
				}
				const recipient =
					!destination &&
					child &&
					(child.id === agentId || child.parentId === agentId)
						? child
						: null;
				if (
					(!destination && childId && !recipient) ||
					(recipient && !recipient.messaging)
				) {
					setError("Open the chat again to check where this review will go.");
					return;
				}
				if (recipient && childRoute.unavailable) {
					setError(
						childRoute.parent || childRoute.parentError
							? "Choose another chat because the parent session is unavailable."
							: "Try again after Pulsar checks the parent session.",
					);
					return;
				}
				const sourceLocation =
					child?.id === agentId
						? [child.name, child.cwd].filter(Boolean).join(" · ")
						: sourceAgent
							? [sourceAgent.name, sourceAgent.machineId, sourceAgent.cwd]
									.filter(Boolean)
									.join(" · ")
							: agentId;
				const issue = addAgentDraftText(
					destination || recipient?.id || agentId,
					destination && destination !== agentId
						? `From ${sourceLocation}\n${quote}`
						: quote,
					recipient ? childRoute.viaParent : false,
				);
				if (issue) {
					setError(issue);
					return;
				}
				onClose();
				if (
					!destination &&
					((recipient &&
						origin?.view === "subagent" &&
						origin.id === recipient.id) ||
						(!recipient &&
							origin?.view === "agent" &&
							origin.id === agentId)) &&
					found >= 0 &&
					found < pages.length - 1
				)
					backBy(pages.length - 1 - found);
				else
					navigate(
						recipient
							? { view: "subagent", id: recipient.id }
							: { view: "agent", id: destination || agentId },
					);
			}}
		>
			<span className="min-w-0 [overflow-wrap:anywhere]">{source}</span>
			<label>
				From{" "}
				<input
					ref={firstInput}
					aria-label="First review line"
					type="number"
					inputMode="numeric"
					required
					min={first}
					max={last}
					value={start}
					onChange={(e) => {
						setStart(e.target.value);
						if (Number(end) < Number(e.target.value)) setEnd(e.target.value);
					}}
				/>
			</label>
			<label>
				To{" "}
				<input
					aria-label="Last review line"
					type="number"
					inputMode="numeric"
					required
					min={Math.max(first, Number(start))}
					max={last}
					value={end}
					onChange={(e) => setEnd(e.target.value)}
				/>
			</label>
			{chooseChat ? (
				<>
					<Select
						wrapClassName="min-w-0 max-w-full"
						aria-label="Destination chat"
						value={otherId}
						onChange={(e) => {
							setOtherId(e.target.value);
							setError("");
						}}
					>
						<option value="">
							{archived ? "Choose a chat" : "Current chat"}
						</option>
						{agents.items
							.filter((a) => !a.archived)
							.map((a) => (
								<option key={a.id} value={a.id}>
									{a.name} · {a.project || a.harness} · {a.machineId}
								</option>
							))}
					</Select>
					{agents.hasNextPage && (
						<Btn
							cls="ds-btn is-sm"
							disabled={agents.isFetchingNextPage}
							onClick={() => void agents.fetchNextPage()}
						>
							More chats
						</Btn>
					)}
					{agents.isError && (
						<Btn cls="ds-btn is-sm" onClick={() => void agents.refetch()}>
							Retry loading chats
						</Btn>
					)}
				</>
			) : (
				<Btn cls="ds-btn is-sm" onClick={() => setChooseChat(true)}>
					Choose another chat
				</Btn>
			)}
			<button
				type="submit"
				className="ds-btn is-sm"
				disabled={archived && !(chooseChat && otherId)}
			>
				Add to chat
			</button>
			<Btn
				cls="ds-btn is-sm"
				onClick={async (e) => {
					if (!e.currentTarget.form?.reportValidity()) return;
					const quote = reviewText();
					if (!quote) return;
					try {
						await navigator.clipboard.writeText(quote);
						showToast("Review lines copied");
					} catch {
						setError("Clipboard access is unavailable.");
					}
				}}
			>
				Copy quote
			</Btn>
			{onHandoff && (
				<Btn
					cls="ds-btn is-sm"
					onClick={(e) => {
						if (!e.currentTarget.form?.reportValidity()) return;
						const quote = reviewText();
						if (!quote) return;
						try {
							onHandoff(quote);
							onClose();
						} catch {
							setError("Select the quote again to retry.");
						}
					}}
				>
					Add to handoff
				</Btn>
			)}
			<Btn cls="ds-btn is-sm" onClick={onClose}>
				Cancel
			</Btn>
			{error && <span role="alert">{error}</span>}
		</form>
	);
}
