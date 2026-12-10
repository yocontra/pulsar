import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { api } from "../api/client.ts";
import { useAgent, useAgents } from "../data/hooks.ts";
import { keys } from "../data/keys.ts";
import { queryClient } from "../data/runtime.ts";
import { useChildMessageRoute } from "../lib/child-message-route.ts";
import { addAgentDraftText } from "../lib/composer-draft.ts";
import { backBy, navigate, stack } from "../lib/router.ts";
import { showToast } from "../lib/store.ts";

/** File line numbers are 1-based. A diff supplies only one side of one hunk. */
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
}: {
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
}) {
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
		// Indented Markdown quotes preserve code containing its own fences.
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
			className="flex items-center gap-2 flex-wrap px-2.5 py-1.5 text-[0.8rem] [&_select]:max-w-full [&_select]:text-[var(--ds-text)] [&_select]:bg-[var(--ds-surface)] [&_input]:w-[5.5em] [&_input]:p-[3px] [&_input]:border [&_input]:border-[var(--ds-code-border)] [&_input]:rounded [&_input]:text-inherit [&_input]:bg-transparent"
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
							? "The parent session is unavailable. Choose another chat."
							: "Checking the parent session. Try again in a moment.",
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
			<span>{source}</span>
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
					<select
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
					</select>
					{agents.hasNextPage && (
						<button
							type="button"
							className="d-btn sm"
							disabled={agents.isFetchingNextPage}
							onClick={() => void agents.fetchNextPage()}
						>
							More chats
						</button>
					)}
					{agents.isError && (
						<button
							type="button"
							className="d-btn sm"
							onClick={() => void agents.refetch()}
						>
							Retry loading chats
						</button>
					)}
				</>
			) : (
				<button
					type="button"
					className="d-btn sm"
					onClick={() => setChooseChat(true)}
				>
					Choose another chat
				</button>
			)}
			<button
				type="submit"
				className="d-btn sm"
				disabled={archived && !(chooseChat && otherId)}
			>
				Add to chat
			</button>
			<button
				type="button"
				className="d-btn sm"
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
			</button>
			{onHandoff && (
				<button
					type="button"
					className="d-btn sm"
					onClick={(e) => {
						if (!e.currentTarget.form?.reportValidity()) return;
						const quote = reviewText();
						if (!quote) return;
						try {
							onHandoff(quote);
							onClose();
						} catch {
							setError("Could not keep the selected quote. Try again.");
						}
					}}
				>
					Add to handoff
				</button>
			)}
			<button type="button" className="d-btn sm" onClick={onClose}>
				Cancel
			</button>
			{error && <span role="alert">{error}</span>}
		</form>
	);
}
