import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useStickToBottomContext } from "use-stick-to-bottom";
import { useLiveEvent, type useTranscript } from "../data/index.ts";
import { route } from "../lib/router.ts";
import { JumpToLatest } from "./ConversationView.tsx";

const NONE: ReadonlySet<string> = new Set();
const WINDOW = 300;

/** Keep parent and child transcript windows anchored while loading, searching and streaming. */
export function useTranscriptWindow(
	id: string,
	t: ReturnType<typeof useTranscript>,
) {
	const { events, cursor } = t;
	const sectionRef = useRef<HTMLElement>(null);
	const [anchor, setAnchor] = useState<string | undefined>();
	const [anchorState, setAnchorState] = useState<"idle" | "loading" | "error">(
		"idle",
	);
	const [anchorRetry, setAnchorRetry] = useState(0);
	useEffect(() => {
		const readAnchor = () => {
			const r = route.peek();
			setAnchor(
				(r.view === "agent" || r.view === "subagent") && r.id === id
					? r.event
					: undefined,
			);
		};
		readAnchor();
		return route.subscribe(readAnchor);
	}, [id]);
	useEffect(() => {
		setAnchorState("idle");
		const root = sectionRef.current;
		if (!root || !anchor) return;
		setAnchorState("loading");
		const abort = new AbortController();
		let target: HTMLElement | null = null;
		let visibility: IntersectionObserver | undefined;
		let addedTabIndex = false;
		void import("../features/search/reveal.ts")
			.then(({ reveal }) => reveal(root, id, anchor, abort.signal))
			.then((el) => {
				if (abort.signal.aborted) return;
				if (!el) return setAnchorState("error");
				setAnchorState("idle");
				target = el;
				addedTabIndex = !el.hasAttribute("tabindex");
				el.setAttribute("data-turn-anchor", "");
				if (addedTabIndex) el.tabIndex = -1;
				el.focus({ preventScroll: true });
				visibility = new IntersectionObserver(([entry]) => {
					if (
						abort.signal.aborted ||
						!entry?.isIntersecting ||
						entry.intersectionRect.height <= 0
					)
						return;
					visibility?.disconnect();
					dispatchEvent(
						new CustomEvent("pulsar:event-visible", {
							detail: { agentId: id, eventId: anchor },
						}),
					);
				});
				visibility.observe(el);
			})
			.catch(() => {
				if (!abort.signal.aborted) setAnchorState("error");
			});
		return () => {
			abort.abort();
			visibility?.disconnect();
			target?.removeAttribute("data-turn-anchor");
			if (addedTabIndex) target?.removeAttribute("tabindex");
		};
	}, [anchor, id, anchorRetry]);
	const [start, setStart] = useState(() => Math.max(0, events.length - WINDOW));
	// Text a live event replaced in place is still streaming; it settles
	// once no update has come for a moment.
	const [streaming, setStreaming] = useState<ReadonlySet<string>>(NONE);
	const settle = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const atEnd = useRef(true);
	const earlierInFlight = useRef(false);
	const [earlierState, setEarlierState] = useState<
		"idle" | "loading" | "error"
	>("idle");
	/** Ids shown at the last render: a live event with one of them grew. */
	const known = useRef<ReadonlySet<string>>(NONE);
	known.current = useMemo(() => new Set(events.map((e) => e.id)), [events]);

	useEffect(() => {
		atEnd.current = true;
		setStart(Math.max(0, events.length - WINDOW));
		setStreaming(NONE);
		// An image 404 means the daemon dropped the id: refetch, at most every 10 s.
		let lastStale = 0;
		const stale = () => {
			if (Date.now() - lastStale < 10_000) return;
			lastStale = Date.now();
			void t.refetch();
		};
		addEventListener("pulsar:transcript-stale", stale);
		return () => {
			removeEventListener("pulsar:transcript-stale", stale);
			clearTimeout(settle.current);
		};
	}, [id]);
	// Following the end: the window moves with new events.
	useEffect(() => {
		if (atEnd.current) setStart(Math.max(0, events.length - WINDOW));
	}, [events.length]);
	// Find in messages (features/search) asks to show one event: move the
	// window to it once the transcript holds it.
	const [show, setShow] = useState<string | null>(null);
	useEffect(() => {
		const on = (e: Event) => {
			const d = (e as CustomEvent<{ agentId: string; eventId: string }>).detail;
			if (d?.agentId === id) setShow(d.eventId);
		};
		addEventListener("pulsar:show-event", on);
		return () => removeEventListener("pulsar:show-event", on);
	}, [id]);
	useEffect(() => {
		if (!show) return;
		const i = events.findIndex((e) => e.id === show);
		if (i < 0) return;
		setShow(null);
		atEnd.current = false;
		setStart(
			Math.max(0, Math.min(i - Math.floor(WINDOW / 2), events.length - WINDOW)),
		);
	}, [show, events]);
	useLiveEvent("transcript", ({ agentId, events: batch }) => {
		if (agentId !== id) return;
		const grew = batch
			.filter(
				(e) =>
					known.current.has(e.id) &&
					(e.kind === "text" || e.kind === "thinking"),
			)
			.map((e) => e.id);
		if (!grew.length) return;
		setStreaming((prev) =>
			prev.size === grew.length && grew.every((g) => prev.has(g))
				? prev
				: new Set(grew),
		);
		clearTimeout(settle.current);
		settle.current = setTimeout(() => setStreaming(NONE), 1500);
	});

	// "Load earlier" keeps the operator's place: the message at the top of
	// the screen stays where it was while earlier ones land above it. (Scroll
	// anchoring can't: the button sits at scroll offset 0, where none applies.)
	const keep = useRef<{
		marks: { el: Element; top: number }[];
		sc: HTMLElement;
	} | null>(null);
	const keepCleanup = useRef<(() => void) | null>(null);
	useEffect(() => () => keepCleanup.current?.(), []);

	const adjustPlace = () => {
		const k = keep.current;
		if (!k) return;
		const m = k.marks.find((mark) => mark.el.isConnected);
		if (!m) return;
		const moved = m.el.getBoundingClientRect().top - m.top;
		if (Math.abs(moved) >= 1) k.sc.scrollTop += moved;
	};

	const loadEarlier = async (e: React.MouseEvent<HTMLButtonElement>) => {
		if (earlierInFlight.current) return;
		earlierInFlight.current = true;
		setEarlierState("loading");
		atEnd.current = false;
		keepCleanup.current?.();
		keepCleanup.current = null;
		const sc = e.currentTarget.closest<HTMLElement>(".ds-scroller > div");
		let observer: ResizeObserver | undefined;
		if (sc) {
			// The turns whose top is on screen. The first turn may be replaced
			// (earlier events can join it, which changes its key); others stay.
			const box = sc.getBoundingClientRect();
			const marks = Array.from(sc.querySelectorAll(".ds-conv > *"))
				.map((el) => ({ el, top: el.getBoundingClientRect().top }))
				.filter((m) => m.top >= box.top && m.top < box.bottom)
				.slice(0, 6);
			const anchor = marks.length ? { marks, sc } : null;
			keep.current = anchor;
			const conv = sc.querySelector(".ds-conv");
			if (anchor && conv && typeof ResizeObserver !== "undefined") {
				// WebKit lacks CSS overflow-anchor: re-anchor if earlier blocks settle after render.
				observer = new ResizeObserver(() => {
					if (keep.current === anchor) adjustPlace();
				});
				observer.observe(conv);
			}
		} else {
			keep.current = null;
		}
		try {
			if (begin > 0) setStart(Math.max(0, begin - 100));
			else if (cursor) setStart(Math.max(0, (await t.loadEarlier()) - 100));
			setEarlierState("idle");
		} catch {
			setEarlierState("error");
		} finally {
			earlierInFlight.current = false;
			// Content above settles over a few frames (code, images): hold the
			// place until then.
			const anchor = keep.current;
			if (!anchor) {
				observer?.disconnect();
			} else {
				const timer = setTimeout(() => {
					observer?.disconnect();
					if (keep.current === anchor) {
						keep.current = null;
						keepCleanup.current = null;
					}
				}, 1000);
				keepCleanup.current = () => {
					clearTimeout(timer);
					observer?.disconnect();
				};
			}
		}
	};

	const begin = atEnd.current ? Math.max(0, events.length - WINDOW) : start;
	useLayoutEffect(() => {
		adjustPlace();
	});
	const windowed = useMemo(
		() => events.slice(begin, begin + WINDOW),
		[events, begin],
	);
	const behind = begin + WINDOW < events.length;
	return {
		windowed,
		streaming,
		sectionRef,
		anchorNotice:
			anchorState === "loading" ? (
				<p className="ds-banner banner" role="status">
					Opening linked message…
				</p>
			) : (
				anchorState === "error" && (
					<p className="ds-banner banner" role="alert">
						Couldn't load the linked message.{" "}
						<button
							type="button"
							className="link"
							onClick={() => setAnchorRetry((n) => n + 1)}
						>
							Retry
						</button>
					</p>
				)
			),
		earlier: !!(begin || cursor) && (
			<>
				{earlierState === "error" && (
					<p className="ds-banner banner" role="alert">
						Couldn't load earlier messages.
					</p>
				)}
				<button
					type="button"
					className="ds-load-earlier load-earlier"
					disabled={earlierState === "loading"}
					onClick={loadEarlier}
				>
					{earlierState === "loading"
						? "Loading earlier messages…"
						: earlierState === "error"
							? "Retry loading earlier messages"
							: "Load earlier messages"}
				</button>
			</>
		),
		pill: (
			<FollowTracker
				atEnd={atEnd}
				behind={behind}
				onLatest={() => setStart(Math.max(0, events.length - WINDOW))}
			/>
		),
	};
}

/**
 * stick-to-bottom follows new events while the reader is at the bottom. When
 * they have scrolled up (or loaded earlier events), keep the render window
 * where it is and offer a way back.
 */
function FollowTracker({
	atEnd,
	behind,
	onLatest,
}: {
	atEnd: { current: boolean };
	behind: boolean;
	onLatest: () => void;
}) {
	const { isAtBottom } = useStickToBottomContext();
	useEffect(() => {
		if (isAtBottom && !behind) atEnd.current = true;
		else if (!isAtBottom) atEnd.current = false;
	}, [isAtBottom, behind]);
	return (
		<JumpToLatest
			force={behind}
			onClick={() => {
				atEnd.current = true;
				if (behind) onLatest();
			}}
		/>
	);
}
