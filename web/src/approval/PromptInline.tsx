/**
 * A prompt in the conversation: the permission, question, plan or dialog
 * card with its actions, at the tool call that raised it (or pinned after
 * the last turn while that call isn't loaded). Once answered here, in the
 * terminal or elsewhere, it collapses to one outcome line. Asked to focus
 * (approval/focus.ts), it scrolls into view and focuses its first control.
 */
import { lazy, Suspense, useEffect, useRef } from "react";
import type { AttentionItem } from "../api/types.ts";
import { route } from "../lib/router.ts";
import { observer } from "../lib/signals.ts";
import { answered } from "./attention.ts";
import { promptFocus, promptOnScreen } from "./focus.ts";
import { OutcomeLine } from "./OutcomeLine.tsx";

const ApprovalCard = lazy(() => import("./ApprovalCard.tsx"));
const HitlCard = lazy(() => import("./HitlCard.tsx"));

function PromptInlineImpl({
	item,
	mobile,
}: {
	item: AttentionItem;
	mobile: boolean;
}) {
	const ap = item.approval ?? null;
	const hitl = item.hitl ?? null;
	const ref = useRef<HTMLDivElement>(null);
	const focus = promptFocus.value;
	const targetAgentId = ap?.agentId ?? hitl?.agentId ?? item.agent.id;
	const want =
		focus?.agentId === targetAgentId && focus.route === route.value
			? focus
			: null;
	useEffect(() => {
		if (!want || want.handled) return;
		let tries = 0;
		// The card's chunk may still be loading: wait for its first control.
		const go = () => {
			const el = ref.current;
			if (!el || want.handled || want.route !== route.peek()) return;
			// The card's own controls first (an answer, Allow): a code block's
			// copy button in a plan is not where focus belongs.
			const enabled =
				"button:not(:disabled), input:not(:disabled), textarea:not(:disabled)";
			const first = el.querySelector<HTMLElement>(
				`:is(.ix-q, .ix-feedback, .ix-actions, .approval-actions, .m-ap-actions) :is(${enabled})`,
			);
			if (first || tries > 20) {
				want.handled = true;
				// Its end (the buttons) in view, above the floating "Jump to
				// latest" lane (scroll-margin-bottom in conversation.css).
				el.scrollIntoView({ block: "end" });
				// No enabled control (this device can't answer): the card itself.
				(first ?? el).focus({ preventScroll: true });
				// Parts load after this (a diff, highlighting) and grow the card:
				// keep its end in view while it settles, unless the person scrolls.
				let last = el.getBoundingClientRect().height;
				grow = new ResizeObserver(() => {
					const h = el.getBoundingClientRect().height;
					if (h > last) el.scrollIntoView({ block: "end" });
					last = h;
				});
				grow.observe(el);
				const opts = { capture: true, signal: done.signal };
				settle = setTimeout(() => done.abort(), 2000);
				addEventListener("wheel", () => done.abort(), opts);
				addEventListener("touchstart", () => done.abort(), opts);
				done.signal.addEventListener("abort", () => grow?.disconnect());
				return;
			}
			tries++;
			timer = setTimeout(go, 50);
		};
		let grow: ResizeObserver | undefined;
		const done = new AbortController();
		let settle: ReturnType<typeof setTimeout> | undefined;
		let timer = setTimeout(go, 0);
		return () => {
			clearTimeout(timer);
			clearTimeout(settle);
			done.abort();
		};
	}, [want]);

	// Tell the page whether the card is on screen (the phone's banner).
	const agentId = targetAgentId;
	const pending = ap ? ap.state === "pending" : hitl?.status === "pending";
	useEffect(() => {
		const el = ref.current;
		if (!el || !pending || typeof IntersectionObserver === "undefined") return;
		const io = new IntersectionObserver(([e]) => {
			if (e?.isIntersecting) promptOnScreen.value = agentId;
			else if (promptOnScreen.peek() === agentId) promptOnScreen.value = null;
		});
		io.observe(el);
		return () => {
			io.disconnect();
			if (promptOnScreen.peek() === agentId) promptOnScreen.value = null;
		};
	}, [agentId, pending]);

	if (ap && ap.state !== "pending" && ap.outcome)
		return (
			<OutcomeLine
				outcome={ap.outcome}
				denied={ap.state === "denied"}
				next={answered(ap.state) ? ap.requestId : undefined}
			/>
		);
	return (
		<div
			ref={ref}
			id="approval"
			tabIndex={-1}
			className={`prompt-inline${mobile ? " prompt-inline--phone" : ""}`}
		>
			<Suspense fallback={<div className="d-approval-loading" />}>
				{ap ? (
					<ApprovalCard item={item} mobile={mobile} inline />
				) : hitl ? (
					<HitlCard item={item} mobile={mobile} />
				) : null}
			</Suspense>
		</div>
	);
}

export const PromptInline = observer(PromptInlineImpl);

/** Same JSON, whatever the key order. */
function canonical(v: unknown): string {
	if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
	if (v && typeof v === "object")
		return `{${Object.keys(v)
			.sort()
			.map(
				(k) =>
					`${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`,
			)
			.join(",")}}`;
	return JSON.stringify(v) ?? "null";
}

/**
 * The transcript's call that raised this prompt: the latest call of the
 * same tool with exactly this input. Null when it isn't loaded (pin the
 * card after the last turn) or the prompt has no tool input (an extension
 * dialog).
 */
export function promptCallId(
	events: readonly {
		kind: string;
		tool?: { name: string; callId: string; input?: unknown };
	}[],
	ap: { tool: string; input: Record<string, unknown> },
): string | null {
	if (!Object.keys(ap.input).length) return null;
	const want = canonical(ap.input);
	for (let i = events.length - 1; i >= 0; i--) {
		const t = events[i]!.tool;
		if (
			events[i]!.kind === "tool_call" &&
			t?.name === ap.tool &&
			canonical(t.input ?? {}) === want
		)
			return t.callId;
	}
	return null;
}
