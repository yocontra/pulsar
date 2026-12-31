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
	const [phase, setPhase] = useState<"idle" | "prove" | "sign" | "send">(
		"idle",
	);
	useInFlight(phase === "sign" || phase === "send");
	const [result, setResult] = useState({
		text: ap.outcome ?? null,
		state: ap.state,
	});
	const [deciding, setDeciding] = useState<ApprovalDecision | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [elsewhere, setElsewhere] = useState(false);
	const s = useSecondsLeft(ap.expiresAt);
	const ref = useRef<HTMLElement>(null);

	useEffect(() => {
		support().then(setSup);
	}, []);
	useEffect(() => {
		const sync = () => {
			const live = approvals.peek().get(ap.requestId)?.approval;
			if (live?.outcome && live.state !== "pending")
				setResult({ text: live.outcome, state: live.state });
		};
		sync();
		return approvals.subscribe(sync);
	}, [ap.requestId]);
	useEffect(() => {
		if (ap.outcome) setResult({ text: ap.outcome, state: ap.state });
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
		setError(null);
		setElsewhere(false);
		setDeciding(decision);
		setPhase("send");
		try {
			const { decide } = await import("../data/index.ts");
			const res = await decide(
				{
					requestId: ap.requestId,
					decision,
					...extra,
					card: ap,
					onStep: setPhase,
				},
				signAndDecide,
			);
			setResult({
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
				setElsewhere(true);
				setPhase("idle");
				return;
			}
			if (err instanceof NeedsProof && !proved) {
				setPhase("prove");
				const r = await proveHuman("approve");
				setPhase("idle");
				if (r === "proven") return sign(decision, extra, done, true);
				setError("Not confirmed, so nothing was sent.");
				return;
			}
			if (err instanceof ProveCancelled) {
				setError("Not confirmed, so nothing was sent.");
				setPhase("idle");
				return;
			}
			if (err instanceof ApiError) {
				const resolved = (
					err.body as { approval?: Pick<Approval, "outcome" | "state"> } | null
				)?.approval;
				if (resolved?.outcome)
					setResult({
						text:
							resolved.state === "awaiting-provider" ||
							resolved.state === "provider-unconfirmed"
								? resolved.outcome
								: `Already answered: ${resolved.outcome}`,
						state: resolved.state,
					});
				else setError(apiErrorText(err, "send your answer"));
			} else if (proved) setError("Tap your answer again to sign it.");
			else if (err instanceof Error && err.name !== "NotAllowedError")
				setError(apiErrorText(err, "send your answer"));
			else
				setError(
					`${verifyName() === "passkey" ? "The passkey step" : verifyName()} was cancelled.`,
				);
		}
		setPhase("idle");
	};

	const pending =
		deciding === "deny"
			? "Denying…"
			: deciding === "answer"
				? "Answering…"
				: deciding
					? "Allowing…"
					: "Sending…";
	return {
		sup,
		phase,
		outcome: result.text,
		state: result.state,
		error,
		elsewhere,
		s,
		ref,
		sign,
		pending,
		next: answered(result.state) ? ap.requestId : undefined,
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
	phase: "idle" | "prove" | "sign" | "send";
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
