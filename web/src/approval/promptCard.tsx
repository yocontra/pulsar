import {
	CircleCheckIcon,
	CircleMinusIcon,
	CircleXIcon,
	ClockIcon,
	TimerIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { ApiError, ProveCancelled } from "../api/client.ts";
import { proveHuman } from "../api/prove-state.ts";
import type {
	Approval,
	ApprovalDecision,
	InteractionAnswer,
} from "../api/types.ts";
import { useNow } from "../data/clock.ts";
import {
	NeedsProof,
	RemoteNeedsProof,
	type Support,
	signAndDecide,
	support,
} from "../data/passkey.ts";
import { apiErrorText } from "../lib/api-error.ts";
import { CloseX } from "../lib/CloseX.tsx";
import { useInFlight } from "../lib/inflight.ts";
import { back } from "../lib/router.ts";
import { approvals } from "../lib/store.ts";
import {
	type AnswerEvent,
	type AnswerState,
	type AnswerStep,
	answerStep,
	isExpired,
	nextAnswer,
} from "./answer-state.ts";
import { answered } from "./attention.ts";
import { confirmWithLabel, verifyName } from "./faceid.ts";
import { machineUrl } from "./machine.ts";
import {
	awaitingProvider,
	NextRequest,
	unconfirmedProvider,
} from "./OutcomeLine.tsx";
import { VerifyMark } from "./VerifyMark.tsx";

function useSecondsLeft(until: number) {
	const now = useNow();
	return Math.max(0, Math.round((until - now) / 1000));
}

export function usePromptCard(ap: Approval, autofocus: boolean | undefined) {
	const [sup, setSup] = useState<Support | null>(null);
	const [answer, setAnswer] = useState<AnswerState>(() =>
		ap.outcome
			? { kind: "answered", text: ap.outcome, state: ap.state }
			: { kind: "idle" },
	);
	const latest = useRef(answer);
	/** False when the event is not allowed now, for example a second answer. */
	const dispatch = (event: AnswerEvent): boolean => {
		const next = nextAnswer(latest.current, event);
		if (!next) return false;
		latest.current = next;
		setAnswer(next);
		return true;
	};
	const phase = answerStep(answer);
	useInFlight(phase === "sign" || phase === "send");
	const s = useSecondsLeft(ap.expiresAt);
	const ref = useRef<HTMLElement>(null);

	useEffect(() => {
		support().then(setSup);
	}, []);
	useEffect(() => {
		const sync = () => {
			const live = approvals.peek().get(ap.requestId)?.approval;
			if (live?.outcome && live.state !== "pending")
				dispatch({ type: "outcome", text: live.outcome, state: live.state });
		};
		sync();
		return approvals.subscribe(sync);
	}, [ap.requestId]);
	useEffect(() => {
		if (ap.outcome)
			dispatch({ type: "outcome", text: ap.outcome, state: ap.state });
	}, [ap.outcome, ap.state]);
	useEffect(() => {
		if (autofocus) ref.current?.scrollIntoView({ block: "center" });
	}, [autofocus]);

	const sign = async (
		decision: ApprovalDecision,
		extra: { note?: string; answer?: InteractionAnswer },
		done: string,
		proved = false,
	): Promise<void> => {
		if (!dispatch(proved ? { type: "proved" } : { type: "answer", decision }))
			return;
		const fail = (error: string) => void dispatch({ type: "failed", error });
		try {
			const { decide } = await import("../data/index.ts");
			const res = await decide(
				{
					requestId: ap.requestId,
					decision,
					...extra,
					card: ap,
					onStep: (step) => void dispatch({ type: "step", step }),
				},
				signAndDecide,
			);
			dispatch({
				type: "outcome",
				state: res.approval.state,
				text:
					res.won ||
					res.approval.state === "awaiting-provider" ||
					res.approval.state === "provider-unconfirmed"
						? (res.approval.outcome ?? done)
						: `Already answered: ${res.approval.outcome ?? `${done.toLowerCase()} elsewhere`}`,
			});
		} catch (err) {
			if (err instanceof RemoteNeedsProof) {
				dispatch({ type: "elsewhere" });
				return;
			}
			if (err instanceof NeedsProof && !proved) {
				if (!dispatch({ type: "step", step: "prove" })) return;
				const r = await proveHuman("approve");
				if (r === "proven") return sign(decision, extra, done, true);
				return fail("Not confirmed, so nothing was sent.");
			}
			if (err instanceof ProveCancelled)
				return fail("Not confirmed, so nothing was sent.");
			if (err instanceof ApiError) {
				const resolved = (
					err.body as { approval?: Pick<Approval, "outcome" | "state"> } | null
				)?.approval;
				if (resolved?.outcome)
					dispatch({
						type: "outcome",
						text:
							resolved.state === "awaiting-provider" ||
							resolved.state === "provider-unconfirmed"
								? resolved.outcome
								: `Already answered: ${resolved.outcome}`,
						state: resolved.state,
					});
				else fail(apiErrorText(err, "send your answer"));
			} else if (proved) fail("Tap your answer again to sign it.");
			else if (err instanceof Error && err.name !== "NotAllowedError")
				fail(apiErrorText(err, "send your answer"));
			else
				fail(
					`${verifyName() === "passkey" ? "The passkey step" : verifyName()} was cancelled.`,
				);
		}
	};

	const deciding = "decision" in answer ? answer.decision : null;
	const state = answer.kind === "answered" ? answer.state : ap.state;
	return {
		sup,
		phase,
		outcome: answer.kind === "answered" ? answer.text : null,
		state,
		error: answer.kind === "failed" ? answer.error : null,
		elsewhere: answer.kind === "elsewhere",
		s,
		expired: isExpired(answer, s),
		ref,
		sign,
		pending:
			deciding === "deny"
				? "Denying…"
				: deciding === "answer"
					? "Answering…"
					: "Allowing…",
		next: answered(state) ? ap.requestId : undefined,
	};
}

export function MobileSheetHead({
	title,
	s,
	label,
	outcome,
	expired,
}: {
	title: string;
	s: number;
	label: string;
	outcome: string | null;
	expired: boolean;
}) {
	return (
		<header className="m-sheet-head">
			<span
				className={`countdown m-countdown${s < 30 ? " soon" : ""}${outcome ? " done" : ""}`}
				role="timer"
				aria-label={`Expires in ${label}`}
			>
				{outcome ? null : expired ? (
					"Expired"
				) : (
					<>
						<TimerIcon className="size-3.5" aria-hidden="true" /> {label}
					</>
				)}
			</span>
			<h2>{title}</h2>
			<CloseX onClick={() => back()} />
		</header>
	);
}

export function MobileOutcome({
	outcome,
	denied,
	next,
}: {
	outcome: string;
	denied: boolean;
	next?: string;
}) {
	return (
		<div className={`m-outcome${denied ? " denied" : ""}`} role="status">
			{awaitingProvider(outcome) ? (
				<ClockIcon className="size-9" aria-hidden="true" />
			) : unconfirmedProvider(outcome) ? (
				<CircleMinusIcon className="size-9" aria-hidden="true" />
			) : denied ? (
				<CircleXIcon className="size-9" />
			) : (
				<CircleCheckIcon className="size-9" />
			)}
			<p className="outcome">{outcome}</p>
			{next && <NextRequest requestId={next} />}
		</div>
	);
}

export function formatClock(s: number): string {
	const m = Math.floor(s / 60);
	return m >= 60
		? `${Math.floor(m / 60)}:${String(m % 60).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`
		: `${m}:${String(s % 60).padStart(2, "0")}`;
}

export function PromptFeedback({
	sup,
	canSign,
	busy,
	phase,
	pending,
	elsewhere,
	machine,
	error,
	mobile,
	verb,
	proveLabel,
	confirmLabel = `${confirmWithLabel()}…`,
}: {
	sup: Support | null;
	canSign: boolean;
	busy: boolean;
	phase: AnswerStep | "idle";
	pending: string;
	elsewhere: boolean;
	machine: string;
	error: string | null;
	mobile: boolean;
	verb: "approve" | "answer";
	proveLabel: string;
	confirmLabel?: string;
}) {
	const name = verifyName();
	const noteCls = mobile ? "m-ap-note" : "";
	const warnCls = mobile ? "m-ap-note warn" : "warn";
	return (
		<>
			{sup && !canSign && (
				<p className={warnCls} role="note">
					{sup === "unsupported"
						? `This browser doesn't support passkeys, so it can't ${verb}.`
						: `This device has no ${name}, so it can't ${verb}.`}{" "}
					{verb === "approve" ? "Approve" : "Answer"} from your phone or a Mac
					with Touch ID.
				</p>
			)}
			{busy && (
				<p className={`passkey-step${mobile ? " m-faceid" : ""}`} role="status">
					{mobile ? (
						<VerifyMark className="size-8" />
					) : (
						<span className="spinner" aria-hidden="true" />
					)}{" "}
					{phase === "prove"
						? proveLabel
						: phase === "send"
							? pending
							: confirmLabel}
				</p>
			)}
			{elsewhere && <ElsewhereNote machine={machine} className={warnCls} />}
			{error && (
				<p className={`error${noteCls ? ` ${noteCls}` : ""}`} role="alert">
					{error}
				</p>
			)}
		</>
	);
}

export function ElsewhereNote({
	machine,
	className,
}: {
	machine: string;
	className: string;
}) {
	const url = machineUrl(machine);
	return (
		<p className={className} role="alert">
			This prompt is on {machine}, which doesn't know this device yet.{" "}
			{url ? (
				<a href={url} target="_blank" rel="noreferrer">
					Confirm it's you on {machine}
				</a>
			) : (
				`Open Pulsar on ${machine} and confirm it's you there`
			)}
			, then answer here.
		</p>
	);
}
