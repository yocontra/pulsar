import { MessageCircleQuestionIcon } from "lucide-react";
import type { ReactNode } from "react";
import type { AttentionItem, InteractionAnswer } from "../api/types.ts";
import { ApprovalDetails, WhereLine } from "../approval/ApprovalDetails.tsx";
import { NextRequest, OutcomeLine } from "../approval/OutcomeLine.tsx";
import { PromptTerminal } from "../approval/PromptTerminal.tsx";
import {
	formatClock,
	MobileOutcome,
	MobileSheetHead,
	PromptFeedback,
	usePromptCard,
} from "../approval/promptCard.tsx";
import { can } from "../lib/store.ts";
import { interactionTitle, rendererFor } from "./registry.ts";
import "./interactions.css";

export default function InteractionCard({
	item,
	mobile,
	autofocus,
	inline,
}: {
	item: AttentionItem;
	mobile: boolean;
	autofocus?: boolean;
	inline?: boolean;
}) {
	const ap = item.approval!;
	const prompt = ap.prompt ?? null;
	const readOnly = ap.readOnly === true;
	const a = item.agent;
	const {
		sup,
		phase,
		outcome,
		state,
		error,
		elsewhere,
		s,
		ref,
		sign,
		pending,
		next,
	} = usePromptCard(ap, autofocus);
	const label = formatClock(s);
	const submit = (answer: InteractionAnswer) =>
		sign("answer", { answer }, "Answered");

	const expired = s === 0 && !outcome;
	const canAnswer = sup === "platform";
	const busy = phase !== "idle";
	const title = interactionTitle(a.harness, ap);
	const Renderer = prompt ? rendererFor(a.harness, prompt) : null;
	const declined = state === "denied";

	let body: ReactNode = null;
	if (!outcome && readOnly)
		body = (
			<>
				<p className={mobile ? "m-ap-note" : "warn"} role="note">
					Waiting for an answer in the terminal on {a.machine}.
				</p>
				<PromptTerminal agent={a} />
				{prompt?.kind === "question" ? (
					<ul>
						{prompt.questions.map((q) => (
							<li key={q.id}>{q.question}</li>
						))}
					</ul>
				) : (
					<ApprovalDetails
						approval={ap}
						agent={a}
						variant={mobile ? "phone" : "desktop"}
						showRules={false}
					/>
				)}
			</>
		);
	else if (!outcome && !expired && can("approvals") && Renderer && prompt)
		body = (
			<Renderer
				approval={ap}
				prompt={prompt}
				agent={a}
				mobile={mobile}
				disabled={!canAnswer || busy}
				submit={(answer) => void submit(answer)}
			/>
		);

	const status = (
		<>
			{outcome ? (
				mobile ? (
					<MobileOutcome outcome={outcome} denied={declined} next={next} />
				) : (
					<>
						<p className="outcome" role="status">
							{outcome}
						</p>
						{next && <NextRequest requestId={next} />}
					</>
				)
			) : expired ? (
				<p className={mobile ? "m-ap-note" : "muted"}>
					This expired here. Answer on {a.machine}'s screen.
				</p>
			) : !can("approvals") ? (
				<p className={mobile ? "m-ap-note" : "muted"} role="note">
					Read only: this Pulsar can't answer from the app yet. Answer on{" "}
					{a.machine}'s screen.
				</p>
			) : null}
			<PromptFeedback
				sup={!outcome && !expired && !readOnly ? sup : null}
				canSign={canAnswer}
				busy={busy}
				phase={phase}
				pending={pending}
				elsewhere={!outcome && elsewhere}
				machine={ap.machine}
				error={error}
				mobile={mobile}
				verb="answer"
				proveLabel="Prove you're human first…"
				confirmLabel="Confirm with Face ID / Touch ID…"
			/>
		</>
	);

	const who =
		prompt?.kind === "select" &&
		Array.isArray(ap.input.acpPermissionOptions) ? (
			<ApprovalDetails
				approval={ap}
				agent={a}
				variant={mobile ? "phone" : "desktop"}
			/>
		) : (
			<div className="flex flex-col gap-0.5 mb-2 text-[var(--fg-2)] [overflow-wrap:anywhere]">
				<p className="m-0">
					<strong>{a.name}</strong> on {a.machine}
				</p>
				<WhereLine project={a.project} cwd={ap.cwd} branch={ap.branch} />
			</div>
		);

	if (inline && outcome)
		return <OutcomeLine outcome={outcome} denied={declined} next={next} />;
	if (mobile && !inline)
		return (
			<article
				ref={ref}
				className="approval-card mobile m-approval interaction-card"
				data-kind={prompt?.kind ?? ap.kind}
				aria-label={`${title}: ${a.name}`}
			>
				<MobileSheetHead
					title={title}
					s={s}
					label={label}
					outcome={outcome}
					expired={expired}
				/>
				<div className="m-sheet-scroll m-ap-body">
					{who}
					{body}
				</div>
				<footer className="m-ap-actions">{status}</footer>
			</article>
		);

	return (
		<article
			ref={ref}
			className={`approval-card interaction-card${mobile ? " phone" : ""}`}
			data-kind={prompt?.kind ?? ap.kind}
			aria-label={`${title}: ${a.name}`}
		>
			<header>
				<MessageCircleQuestionIcon size={16} />
				<strong>{title}</strong>
				<span
					className={`countdown${s < 30 ? " soon" : ""}`}
					role="timer"
					aria-label={`Expires in ${label}`}
				>
					{outcome ? "" : expired ? "Expired" : `Expires ${label}`}
				</span>
			</header>
			{who}
			{body}
			{status}
		</article>
	);
}
