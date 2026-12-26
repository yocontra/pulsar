import { ShieldIcon } from "lucide-react";
import { Fragment, lazy, Suspense, useState } from "react";
import type { ApprovalDecision, AttentionItem } from "../api/types.ts";
import { Btn } from "../ds/ui/kit.tsx";
import { can } from "../lib/store.ts";
import { ApprovalDetails, Exact } from "./ApprovalDetails.tsx";
import { faceIdLabel, useAsksFaceId } from "./faceid.ts";
import { NextRequest, OutcomeLine } from "./OutcomeLine.tsx";
import {
	formatClock,
	MobileOutcome,
	MobileSheetHead,
	PromptFeedback,
	usePromptCard,
} from "./promptCard.tsx";
import { VerifyMark } from "./VerifyMark.tsx";

const InteractionCard = lazy(
	() => import("./interactions/InteractionCard.tsx"),
);

const NO_RULE =
	"The agent offers no session rule for this prompt, so it can only be allowed once.";

interface CardProps {
	item: AttentionItem;
	mobile: boolean;
	autofocus?: boolean;
	inline?: boolean;
}

export default function ApprovalCard(props: CardProps) {
	const ap = props.item.approval!;
	if (ap.readOnly || ((ap.kind ?? "permission") !== "permission" && ap.prompt))
		return (
			<Suspense fallback={<div className="d-approval-loading" />}>
				<InteractionCard key={ap.requestId} {...props} />
			</Suspense>
		);
	return <PermissionCard key={ap.requestId} {...props} />;
}

function PermissionCard({ item, mobile, autofocus, inline }: CardProps) {
	const ap = item.approval!;
	const a = item.agent;
	const [note, setNote] = useState("");
	const [denying, setDenying] = useState(false);
	const { sup, phase, outcome, error, elsewhere, s, ref, sign, pending, next } =
		usePromptCard(ap, autofocus);
	const label = formatClock(s);
	const decide = (decision: ApprovalDecision) =>
		sign(decision, decision === "deny" && note ? { note } : {}, "Decided");

	const expired = s === 0 && !outcome;
	const canSession = Boolean(ap.sessionRules?.length) && !ap.guardrail;
	const turnGrant =
		ap.tool === "request_permissions" && ap.input.scope === "turn";
	const persistent = Array.isArray(ap.input.acpPermissionOptions);
	const ruleWarning =
		typeof ap.input.sessionRuleWarning === "string" &&
		ap.input.sessionRuleWarning
			? ap.input.sessionRuleWarning
			: null;
	const asks = useAsksFaceId(ap);
	const canApprove = sup === "platform";
	const busy = phase !== "idle";
	if (inline && outcome) return <OutcomeLine outcome={outcome} next={next} />;

	const guardrail = ap.guardrail && (
		<p className={mobile ? "m-ap-note warn" : "warn"} role="note">
			Guardrail requires confirmation ({ap.guardrail.pattern})
			{ap.guardrail.reason ? `: ${ap.guardrail.reason}` : ""}
		</p>
	);
	const expiredMsg =
		"This request expired in Pulsar and now depends on the agent's prompt.";
	const readOnlyMsg = `Answer on ${a.machine}'s screen because this app only supports viewing the request.`;
	const feedback = (
		<PromptFeedback
			sup={sup}
			canSign={canApprove}
			busy={busy}
			phase={phase}
			pending={pending}
			elsewhere={elsewhere}
			machine={ap.machine}
			error={error}
			mobile={mobile}
			verb="approve"
			proveLabel="Confirm it's you to answer…"
		/>
	);
	// The effect of the session button, above the buttons and at body size:
	// the rule is wider than the command on the card.
	const sessionEffect = canSession && (
		<p className="ap-effect" data-testid="session-effect">
			{persistent
				? "“Always allow” saves this rule: "
				: "“Allow for session” also allows, until this session ends: "}
			{ap.sessionRules!.map((r, i) => (
				<Fragment key={i}>
					{i ? ", " : ""}
					<Exact value={r} />
				</Fragment>
			))}
		</p>
	);
	const noteInput = (
		<textarea
			rows={2}
			value={note}
			aria-label="Note for the agent"
			placeholder="Tell the agent why (optional)"
			onChange={(e) => setNote(e.target.value)}
		/>
	);

	if (mobile) {
		const denied = outcome ? /^Denied|deny/i.test(outcome) : false;
		const actionsBody = outcome ? (
			<MobileOutcome outcome={outcome} denied={denied} next={next} />
		) : expired ? (
			<p className="m-ap-note">{expiredMsg}</p>
		) : !can("approvals") ? (
			<p className="m-ap-note" role="note">
				{readOnlyMsg}
			</p>
		) : (
			<>
				{denying ? (
					<div className="deny-note m-deny">
						{noteInput}
						<div className="m-ap-row">
							<Btn cls="m-btn gray" onClick={() => setDenying(false)}>
								Cancel
							</Btn>
							<Btn
								cls="m-btn danger filled"
								disabled={busy}
								onClick={() => decide("deny")}
							>
								{asks && <VerifyMark />} Deny
							</Btn>
						</div>
					</div>
				) : (
					<>
						{sessionEffect}
						<input
							type="text"
							className="cw-ask-note"
							value={note}
							aria-label="Note if you deny"
							placeholder="If you deny: what should it do instead?"
							onChange={(e) => setNote(e.currentTarget.value)}
						/>
						<div className="m-ap-row cw-ask-row">
							<Btn
								cls="m-btn gray cw-ask-deny"
								disabled={!canApprove || busy}
								onClick={() => decide("deny")}
							>
								Deny
							</Btn>
							<Btn
								cls="m-btn cw-ask-allow"
								disabled={!canApprove || busy}
								onClick={() => decide("allow-once")}
								aria-label={faceIdLabel(
									turnGrant ? "Allow for turn" : "Allow once",
									asks,
								)}
							>
								{asks && <VerifyMark />}{" "}
								{turnGrant ? "Allow for turn" : "Allow"}
							</Btn>
						</div>
						{canSession && (
							<Btn
								cls="m-btn tinted wide cw-ask-session"
								disabled={!canApprove || busy}
								onClick={() => decide("allow-session")}
							>
								{persistent ? "Always allow" : "Allow for session"}
							</Btn>
						)}
						{canSession && ruleWarning && (
							<p className="m-ap-note warn" role="note">
								{ruleWarning}
							</p>
						)}
						{!canSession && <p className="m-ap-note">{NO_RULE}</p>}
					</>
				)}
				{feedback}
			</>
		);
		if (inline) {
			return (
				<article
					ref={ref}
					className="approval-card phone cw-ask"
					aria-label={`Approval: ${a.name} wants to run ${ap.tool}`}
				>
					<header>
						<span className="cw-ask-dot" aria-hidden="true" />
						<strong>Wants to run {ap.tool}</strong>
						<span
							className={`countdown${s < 30 ? " soon" : ""}`}
							role="timer"
							aria-label={`Expires in ${label}`}
						>
							{expired ? "Expired" : label}
						</span>
					</header>
					{guardrail}
					<ApprovalDetails
						approval={ap}
						agent={a}
						variant="phone"
						showRules={false}
					/>
					<div className="m-ap-actions m-ap-actions--inline">{actionsBody}</div>
				</article>
			);
		}
		return (
			<article
				ref={ref}
				className="approval-card mobile m-approval cw-ask"
				aria-label={`Approval: ${a.name} wants to run ${ap.tool}`}
			>
				<MobileSheetHead
					title="Approval"
					s={s}
					label={label}
					outcome={outcome}
					expired={expired}
				/>
				<div className="m-sheet-scroll m-ap-body">
					{guardrail}
					<ApprovalDetails
						approval={ap}
						agent={a}
						variant="phone"
						showRules={false}
					/>
				</div>
				<footer className="m-ap-actions">{actionsBody}</footer>
			</article>
		);
	}
	return (
		<article
			ref={ref}
			className={`approval-card${mobile ? " phone" : ""}`}
			aria-label={`Approval: ${a.name} wants to run ${ap.tool}`}
		>
			<header>
				<ShieldIcon size={16} />
				<strong>Approval</strong>
				<span
					className={`countdown${s < 30 ? " soon" : ""}`}
					role="timer"
					aria-label={`Expires in ${label}`}
				>
					{outcome ? "" : expired ? "Expired" : `Expires in ${label}`}
				</span>
			</header>
			{guardrail}
			<ApprovalDetails
				approval={ap}
				agent={a}
				variant="desktop"
				showRules={false}
			/>
			{outcome ? (
				<>
					<p className="outcome" role="status">
						{outcome}
					</p>
					{next && <NextRequest requestId={next} />}
				</>
			) : expired ? (
				<p className="muted">{expiredMsg}</p>
			) : !can("approvals") ? (
				<p className="muted" role="note">
					{readOnlyMsg}
				</p>
			) : (
				<>
					<div className="approval-actions">
						{sessionEffect}
						<Btn
							cls="ds-btn is-primary w-full"
							disabled={!canApprove || busy}
							onClick={() => decide("allow-once")}
						>
							{faceIdLabel(turnGrant ? "Allow for turn" : "Allow once", asks)}
						</Btn>
						<div className="row2">
							{canSession && (
								<Btn
									cls="ds-btn"
									disabled={!canApprove || busy}
									onClick={() => decide("allow-session")}
								>
									{persistent ? "Always allow" : "Allow for session"}
								</Btn>
							)}
							<Btn
								cls="ds-btn is-danger"
								disabled={!canApprove || busy}
								onClick={() => setDenying(!denying)}
							>
								Deny…
							</Btn>
						</div>
						{canSession ? (
							ruleWarning && (
								<p className="warn" role="note">
									{ruleWarning}
								</p>
							)
						) : (
							<p className="muted small">{NO_RULE}</p>
						)}
						{denying && (
							<div className="deny-note">
								{noteInput}
								<Btn
									cls="ds-btn is-danger-fill"
									disabled={busy}
									onClick={() => decide("deny")}
								>
									{faceIdLabel("Deny", asks)}
								</Btn>
							</div>
						)}
					</div>
					{feedback}
				</>
			)}
		</article>
	);
}
