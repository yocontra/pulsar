import { ArrowDownIcon } from "lucide-react";
import { type ReactNode, useEffect } from "react";
import { StickToBottom, useStickToBottomContext } from "use-stick-to-bottom";
import { SkeletonText } from "../components/ui/skeleton.tsx";
import type { Variant } from "./Transcript.tsx";

/**
 * The scroll container for a conversation: follows new content while the
 * reader is at the bottom, and shows a "Jump to latest" pill when they
 * scroll up. Children go in the content column (`.transcript`); `footer`
 * sits under it inside the scroller (an inline approval, say).
 */
export function ConversationView({
	variant,
	children,
	className,
	label = "Conversation",
	pill,
}: {
	variant: Variant;
	children: ReactNode;
	className?: string;
	label?: string;
	/** Replace the default pill (e.g. one that also moves the render window). */
	pill?: ReactNode;
}) {
	return (
		<StickToBottom
			className={`ds-scroller ds-scroller--${variant} transcript-conv${className ? ` ${className}` : ""}`}
			initial="instant"
			resize="instant"
			role="log"
			aria-label={label}
		>
			<StickToBottom.Content>
				{/* iOS dock insets change the column's padding. Keep it inside the
				    observed content box so the scroll library sees the full resize. */}
				<div className="transcript ds-column">{children}</div>
			</StickToBottom.Content>
			{pill ?? <JumpToLatest />}
			<ConversationScroll />
		</StickToBottom>
	);
}

/** How far above the end the operator counts as reading (use-stick-to-bottom's "near the bottom"). */
const READING_PX = 70;

/**
 * Scroll anchoring only while the operator reads above the end
 * (`data-reading`, conversation.css): content that loads above them (a
 * turn's changes, images, code) leaves what they read in place. At the end,
 * use-stick-to-bottom alone follows it; anchoring there would fight it.
 * Set in the scroll event itself: the library's own state arrives a task
 * later, after content may already have moved.
 */
function ConversationScroll() {
	const { scrollRef, scrollToBottom, state, stopScroll } =
		useStickToBottomContext();
	useEffect(() => {
		const el = scrollRef.current;
		if (!el) return;
		let last = el.scrollTop;
		let reading = el.hasAttribute("data-reading");
		let raf = 0;
		const setReading = (next: boolean) => {
			if (next === reading) return;
			reading = next;
			if (next) el.setAttribute("data-reading", "");
			else el.removeAttribute("data-reading");
		};
		const update = () => {
			if (raf) return;
			raf = requestAnimationFrame(() => {
				raf = 0;
				const top = el.scrollTop;
				const fromEnd = el.scrollHeight - top - el.clientHeight;
				// Only a move up starts reading: use-stick-to-bottom only scrolls down,
				// and content can grow between its scroll and this event.
				if (fromEnd <= READING_PX) setReading(false);
				else if (top < last) setReading(true);
				last = top;
			});
		};
		// The library observes the transcript. A composer, keyboard or window
		// resize can change the visible area while every turn keeps its height.
		let height = el.clientHeight;
		const viewport = new ResizeObserver(() => {
			const next = el.clientHeight;
			// A previous resize can clamp the scroll position at the end. The
			// library treats that upward scroll as a reader leaving the end.
			const atPreviousEnd = state.scrollDifference <= height - next;
			height = next;
			if (
				state.scrollDifference > 0 &&
				(state.isAtBottom || atPreviousEnd) &&
				!reading
			) {
				void scrollToBottom("instant");
			}
		});
		viewport.observe(el);
		// The phone scroller has different overflow values on each axis. The
		// scroll library only detects wheel intent on a single-axis shorthand.
		const leaveEnd = (event: WheelEvent) => {
			if (event.deltaY >= 0 || el.scrollHeight <= el.clientHeight) return;
			let child = event.target instanceof Element ? event.target : null;
			while (child && child !== el) {
				if (
					child.scrollTop > 0 &&
					/auto|scroll/.test(getComputedStyle(child).overflowY)
				)
					return;
				child = child.parentElement;
			}
			setReading(true);
			stopScroll();
		};
		el.addEventListener("wheel", leaveEnd, { passive: true });
		// A transcript search can take the reader away from the newest turn.
		el.addEventListener("pulsar:stop-follow", stopScroll);
		el.addEventListener("scroll", update, { passive: true });
		return () => {
			if (raf) cancelAnimationFrame(raf);
			viewport.disconnect();
			el.removeEventListener("wheel", leaveEnd);
			el.removeEventListener("pulsar:stop-follow", stopScroll);
			el.removeEventListener("scroll", update);
		};
	}, [scrollRef, scrollToBottom, state, stopScroll]);
	return null;
}

/** The floating "Jump to latest" pill; shows only when scrolled up. */
export function JumpToLatest({
	onClick,
	force,
	label = "Jump to latest",
}: {
	/** Called before scrolling (e.g. to move a render window to the end). */
	onClick?: () => void;
	/** Show even at the bottom (there are newer events outside the window). */
	force?: boolean;
	label?: string;
}) {
	const { isAtBottom, scrollToBottom } = useStickToBottomContext();
	if (isAtBottom && !force) return null;
	return (
		<button
			type="button"
			className="ds-jump new-pill"
			onClick={() => {
				onClick?.();
				requestAnimationFrame(() => void scrollToBottom());
			}}
		>
			<ArrowDownIcon aria-hidden="true" />
			{label}
		</button>
	);
}

/**
 * The transcript while its first page loads: the same column, author
 * lines, prose lines, a bubble and a tool card, at the bottom where the
 * newest turn lands. Built from the real classes, so it lines up exactly.
 */
export function TranscriptSkeleton({ variant }: { variant: Variant }) {
	return (
		<div
			className={`ds-conv ds-conv--${variant}${variant === "phone" ? " ds-phone" : ""} transcript-skel ds-sk-group`}
			role="status"
			aria-busy="true"
			aria-label="Loading conversation"
		>
			<div className="ds-turn ds-turn--assistant" aria-hidden="true">
				<div className="ds-author">
					<span className="ds-sk ds-avatar ds-avatar--xs" />
					<SkeletonText w={2} className="ds-author-sk" />
				</div>
				<div className="ds-prose">
					<SkeletonText w={10} />
					<SkeletonText w={9} />
					<SkeletonText w={5} />
				</div>
				<div className="ds-tool ds-sk-tool">
					<div className="ds-tool-head">
						<span className="ds-sk ds-tool-icon" />
						<SkeletonText w={4} />
					</div>
				</div>
			</div>
			<div className="ds-turn ds-turn--user" aria-hidden="true">
				<div className="ds-bubble ds-sk-bubble">
					<SkeletonText w={10} />
				</div>
			</div>
			<div className="ds-turn ds-turn--assistant" aria-hidden="true">
				<div className="ds-prose">
					<SkeletonText w={8} />
					<SkeletonText w={10} />
					<SkeletonText w={3} />
				</div>
			</div>
		</div>
	);
}
