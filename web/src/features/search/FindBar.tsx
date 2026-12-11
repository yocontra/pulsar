/**
 * Find in messages, in a session: a header button (session.header slot) and
 * a find bar over the conversation (top right on desktop, along the top on
 * the phone). The daemon searches the agent's whole indexed transcript
 * (`GET /search/messages?agent=`); Previous / Next step through the matches
 * oldest to newest, loading older pages until the match is on screen.
 */
import {
	ChevronDownIcon,
	ChevronUpIcon,
	SearchIcon,
	XIcon,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { observer } from "../../lib/signals.ts";
import { can } from "../../lib/store.ts";
import {
	findSessionMessages,
	type MessageHit,
	queryWords,
	searchable,
} from "./api.ts";
import { clearHighlight, highlight, reveal } from "./reveal.ts";
import { closeFind, type FindState, find, openFind } from "./state.ts";
import "./search.css";

type Status = "idle" | "loading" | "ready" | "error";

export function useFindButton(agent: { id: string; hasTranscript?: boolean }) {
	const ref = useRef<HTMLElement | null>(null);
	const [root, setRoot] = useState<Element | null>(null);
	const state = find.value;
	const open = state?.agentId === agent.id;
	// Leaving the session closes its find bar (reopening the agent starts at its end).
	useEffect(
		() => () => {
			if (find.value?.agentId === agent.id) closeFind();
		},
		[agent.id],
	);
	useEffect(() => {
		if (!open) return;
		// The session this header belongs to (a phone keeps earlier pages in the DOM).
		const shell = ref.current?.closest(".d-session, .ion-page");
		setRoot(
			ref.current?.closest("section.session") ??
				shell?.querySelector("section.session") ??
				null,
		);
	}, [open, agent.id]);
	const close = () => {
		closeFind();
		const target = state?.opener?.isConnected
			? state.opener
			: ref.current?.querySelector<HTMLElement>("button, ion-button");
		(target?.shadowRoot?.querySelector("button") ?? target)?.focus({
			preventScroll: true,
		});
	};
	const toggle = () => (open ? close() : openFind(agent.id));
	const off = !can("search");
	const disabled = off || !agent.hasTranscript;
	const why = off
		? "Message search is off on this machine (PULSAR_NO_SEARCH)"
		: !agent.hasTranscript
			? "This agent's harness keeps no transcript"
			: undefined;
	return { ref, root, state, open, close, toggle, disabled, why };
}

export function FindOverlayPortal({
	open,
	state,
	root,
	mobile,
	onClose,
}: {
	open: boolean;
	state: FindState | null;
	root: Element | null;
	mobile: boolean;
	onClose: () => void;
}) {
	if (!open || !state || !root) return null;
	return createPortal(
		<Bar
			key={state.seq}
			state={state}
			root={root}
			mobile={mobile}
			onClose={onClose}
		/>,
		root,
	);
}

function FindButtonImpl({
	agent,
}: {
	agent: { id: string; hasTranscript?: boolean; archived?: boolean };
	mobile: boolean;
}) {
	const { ref, root, state, open, close, toggle, disabled, why } =
		useFindButton(agent);
	return (
		<>
			<span
				ref={(el) => {
					ref.current = el;
				}}
				title={why ?? "Find in messages"}
			>
				<button
					type="button"
					className={`d-btn sm msr-toggle${open ? " on" : ""}`}
					aria-label="Find in messages"
					title={why ?? "Find in messages"}
					aria-pressed={open}
					disabled={disabled}
					onClick={toggle}
				>
					<SearchIcon aria-hidden="true" />
					<span className="d-btn-label">Find</span>
				</button>
			</span>
			<FindOverlayPortal
				open={open}
				state={state}
				root={root}
				mobile={false}
				onClose={close}
			/>
		</>
	);
}

export default observer(FindButtonImpl);

function Bar({
	state,
	root,
	mobile,
	onClose,
}: {
	state: FindState;
	root: Element;
	mobile: boolean;
	onClose: () => void;
}) {
	const [q, setQ] = useState(state.q);
	const [partial, setPartial] = useState(false);
	const [hits, setHits] = useState<MessageHit[]>(() =>
		state.hit ? [state.hit] : [],
	);
	const [status, setStatus] = useState<Status>("idle");
	const [idx, setIdx] = useState(state.hit ? 0 : -1);
	const [retry, setRetry] = useState(0);
	const [jumpRetry, setJumpRetry] = useState(0);
	const [jumpError, setJumpError] = useState(false);
	const bar = useRef<HTMLDivElement>(null);
	const input = useRef<HTMLInputElement>(null);
	/** The hit to land on, once (the one chosen in search results). */
	const target = useRef(state.hit);
	const words = useMemo(() => queryWords(q), [q]);
	const ok = searchable(q);
	// The phone's nav bar overlays the conversation: sit just below it.
	const [top, setTop] = useState<number | null>(null);
	useEffect(() => {
		if (!mobile) return;
		const head = root.closest(".ion-page")?.querySelector("ion-header");
		if (!head) return;
		const place = () =>
			setTop(
				Math.max(
					8,
					head.getBoundingClientRect().bottom -
						root.getBoundingClientRect().top +
						8,
				),
			);
		place();
		const ro = new ResizeObserver(place);
		ro.observe(head);
		return () => ro.disconnect();
	}, [mobile, root]);

	useEffect(() => {
		input.current?.focus();
		return clearHighlight;
	}, []);

	useEffect(() => {
		if (!ok) {
			setHits([]);
			setIdx(-1);
			setStatus("idle");
			clearHighlight();
			return;
		}
		const ctrl = new AbortController();
		setStatus("loading");
		const t = setTimeout(
			() => {
				findSessionMessages(q, state.agentId, ctrl.signal)
					.then(({ hits, partial }) => {
						if (ctrl.signal.aborted) return;
						const selected = q === state.q ? target.current : null;
						if (selected && !hits.some((h) => h.eventId === selected.eventId))
							hits = [...hits, selected].sort((a, b) => a.ts - b.ts);
						const at = selected
							? hits.findIndex((h) => h.eventId === selected.eventId)
							: -1;
						target.current = null;
						setPartial(partial);
						setHits(hits);
						setIdx(at >= 0 ? at : hits.length - 1);
						setStatus("ready");
					})
					.catch(() => {
						if (ctrl.signal.aborted) return;
						const selected = q === state.q ? target.current : null;
						if (selected) {
							setPartial(true);
							setHits([selected]);
							setIdx(0);
							setStatus("ready");
						} else {
							setHits([]);
							setIdx(-1);
							setStatus("error");
						}
					});
			},
			target.current ? 0 : 200,
		);
		return () => {
			clearTimeout(t);
			ctrl.abort();
		};
	}, [q, ok, state.agentId, retry]);

	// Show the current match, then mark the words on screen.
	const hit = idx >= 0 ? hits[idx] : undefined;
	useEffect(() => {
		setJumpError(false);
		if (!hit) {
			// No matches (or an error): nothing stays marked.
			clearHighlight();
			return;
		}
		const ctrl = new AbortController();
		reveal(root, state.agentId, hit.eventId, ctrl.signal)
			// Older pages failed to load: as if the match isn't on screen.
			.catch(() => null)
			.then((el) => {
				if (ctrl.signal.aborted) return;
				setJumpError(!el);
				highlight(root, el, words, bar.current);
			});
		return () => ctrl.abort();
	}, [hit?.eventId, root, state.agentId, words, jumpRetry]);

	const n = hits.length;
	const step = (d: 1 | -1) => {
		if (n > 0) setIdx((i) => (i + d + n) % n);
	};
	const busy = status === "loading";
	const label = !q.trim()
		? ""
		: !ok
			? "3+ letters"
			: busy
				? "Searching…"
				: status === "error"
					? "Couldn't search"
					: n === 0
						? partial
							? "Search incomplete"
							: "No matches"
						: `${idx + 1} of ${n}${partial ? "+" : ""}`;
	const spoken =
		jumpError && !busy
			? `Could not load match ${label}.`
			: status === "ready"
				? partial && n
					? `${label}, search incomplete`
					: label
				: status === "error"
					? "Couldn't search messages"
					: "";
	const navOff = n === 0 || busy;
	return (
		<div
			ref={bar}
			className={`msr-find${mobile ? " is-phone" : ""}`}
			style={top === null ? undefined : { top }}
			role="search"
			aria-label="Find in messages"
			aria-busy={busy}
			onKeyDown={(e) => {
				if (e.key !== "Escape" || e.nativeEvent.isComposing) return;
				e.preventDefault();
				e.stopPropagation();
				onClose();
			}}
		>
			<SearchIcon className="size-4 flex-none opacity-60" aria-hidden="true" />
			<input
				ref={input}
				type="search"
				value={q}
				placeholder="Find in messages"
				aria-label="Find in messages"
				maxLength={200}
				spellCheck={false}
				autoComplete="off"
				enterKeyHint="search"
				onChange={(e) => {
					target.current = null;
					setHits([]);
					setIdx(-1);
					setQ(e.target.value);
				}}
				onKeyDown={(e) => {
					if (e.nativeEvent.isComposing) return;
					if (e.key === "Enter") {
						e.preventDefault();
						step(e.shiftKey ? -1 : 1);
					}
				}}
			/>
			<span className="ds-sr" aria-live="polite">
				{spoken}
			</span>
			<span
				className={`msr-count${n === 0 && status === "ready" ? " is-none" : ""}`}
				title={status === "ready" && partial ? "Search incomplete" : undefined}
				aria-hidden="true"
			>
				{label}
			</span>
			{jumpError && !busy && (
				<button
					type="button"
					className="msr-btn msr-retry"
					onClick={() => setJumpRetry((r) => r + 1)}
				>
					Couldn't load match. Retry
				</button>
			)}
			{status === "error" && (
				<button
					type="button"
					className="msr-btn msr-retry"
					onClick={() => setRetry((r) => r + 1)}
				>
					Retry
				</button>
			)}
			<button
				type="button"
				className="msr-btn"
				aria-label="Previous match"
				title={navOff ? "No matches to go to" : "Previous match (Shift+Enter)"}
				disabled={navOff}
				onClick={() => step(-1)}
			>
				<ChevronUpIcon aria-hidden="true" />
			</button>
			<button
				type="button"
				className="msr-btn"
				aria-label="Next match"
				title={navOff ? "No matches to go to" : "Next match (Enter)"}
				disabled={navOff}
				onClick={() => step(1)}
			>
				<ChevronDownIcon aria-hidden="true" />
			</button>
			<button
				type="button"
				className="msr-btn"
				aria-label="Close find"
				title="Close (Esc)"
				onClick={onClose}
			>
				<XIcon aria-hidden="true" />
			</button>
		</div>
	);
}
