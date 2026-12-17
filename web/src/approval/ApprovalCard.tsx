import { ScanFaceIcon, ShieldIcon } from "lucide-react";
import { Fragment, lazy, Suspense, useId, useState } from "react";
import type { ApprovalDecision, AttentionItem } from "../api/types.ts";
import { Btn } from "../components/ui/kit.tsx";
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

const InteractionCard = lazy(
	() => import("../interactions/InteractionCard.tsx"),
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
	const noRuleId = useId();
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
			proveLabel="Prove you're human to answer…"
			confirmLabel={
				mobile ? "Confirm with Face ID" : "Confirm with Face ID / Touch ID…"
			}
		/>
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
								{asks && <ScanFaceIcon className="size-5 faceid-mark" />} Deny
							</Btn>
						</div>
					</div>
				) : (
					<>
						<Btn
							cls="m-btn wide m-allow"
							disabled={!canApprove || busy}
							onClick={() => decide("allow-once")}
							aria-label={faceIdLabel(
								turnGrant ? "Allow for turn" : "Allow once",
								asks,
							)}
						>
							{asks && <ScanFaceIcon className="size-5 faceid-mark" />}{" "}
							{turnGrant ? "Allow for Turn" : "Allow Once"}
						</Btn>
						<div className="m-ap-row">
							<Btn
								cls="m-btn tinted"
								disabled={!canApprove || !canSession || busy}
								onClick={() => decide("allow-session")}
								aria-describedby={canSession ? undefined : noRuleId}
							>
								{canSession
									? persistent
										? "Always allow"
										: "Allow for Session"
									: "No Session Rule"}
							</Btn>
							<Btn
								cls="m-btn danger"
								disabled={!canApprove || busy}
								onClick={() => setDenying(true)}
								aria-label="Deny + note…"
							>
								Deny…
							</Btn>
						</div>
						{canSession && ruleWarning && (
							<p className="m-ap-note warn" role="note">
								{ruleWarning}
							</p>
						)}
						{!canSession && (
							<p className="m-ap-note" id={noRuleId}>
								{NO_RULE}
							</p>
						)}
					</>
				)}
				{feedback}
			</>
		);
		if (inline) {
			return (
				<article
					ref={ref}
					className="approval-card phone"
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
							{expired ? "Expired" : `Expires ${label}`}
						</span>
					</header>
					{guardrail}
					<ApprovalDetails
						approval={ap}
						agent={a}
						variant="phone"
						showRules={canSession}
					/>
					<div className="m-ap-actions m-ap-actions--inline">{actionsBody}</div>
				</article>
			);
		}
		return (
			<article
				ref={ref}
				className="approval-card mobile m-approval"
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
						showRules={canSession && !outcome}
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
					{outcome ? "" : expired ? "Expired" : `Expires ${label}`}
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
						<Btn
							cls="btn primary wide"
							disabled={!canApprove || busy}
							onClick={() => decide("allow-once")}
						>
							{faceIdLabel(turnGrant ? "Allow for turn" : "Allow once", asks)}
						</Btn>
						<div className="row2">
							<Btn
								cls="btn"
								disabled={!canApprove || !canSession || busy}
								title={
									canSession
										? persistent
											? ap.sessionRules!.join(", ")
											: `Adds for this session: ${ap.sessionRules!.join(", ")}`
										: undefined
								}
								aria-describedby={canSession ? undefined : noRuleId}
								onClick={() => decide("allow-session")}
							>
								{canSession
									? persistent
										? "Always allow"
										: "Allow for session"
									: "No session rule"}
							</Btn>
							<Btn
								cls="btn danger-outline"
								disabled={!canApprove || busy}
								onClick={() => setDenying(!denying)}
							>
								Deny + note…
							</Btn>
						</div>
						{canSession ? (
							<>
								<p className="muted mono small session-rules">
									{persistent ? "Provider rule" : "For session"}:{" "}
									{ap.sessionRules!.map((r, i) => (
										<Fragment key={i}>
											{i ? ", " : ""}
											<Exact value={r} />
										</Fragment>
									))}
								</p>
								{ruleWarning && (
									<p className="warn" role="note">
										{ruleWarning}
									</p>
								)}
							</>
						) : (
							<p className="muted small" id={noRuleId}>
								{NO_RULE}
							</p>
						)}
						{denying && (
							<div className="deny-note">
								{noteInput}
								<Btn
									cls="btn danger"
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
