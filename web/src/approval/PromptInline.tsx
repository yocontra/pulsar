import { lazy, Suspense, useEffect, useRef } from "react";
import type { AttentionItem } from "../api/types.ts";
import { observer } from "../base/signals.ts";
import { route } from "../lib/router.ts";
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
		const go = () => {
			const el = ref.current;
			if (!el || want.handled || want.route !== route.peek()) return;
			const enabled =
				"button:not(:disabled), input:not(:disabled), textarea:not(:disabled)";
			const first = el.querySelector<HTMLElement>(
				`:is(.ix-q, .ix-feedback, .ix-actions, .approval-actions, .m-ap-actions) :is(${enabled})`,
			);
			if (first || tries > 20) {
				want.handled = true;
				el.scrollIntoView({ block: "end" });
				(first ?? el).focus({ preventScroll: true });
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
					<HitlCard key={hitl.id} item={item} mobile={mobile} />
				) : null}
			</Suspense>
		</div>
	);
}

export const PromptInline = observer(PromptInlineImpl);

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
