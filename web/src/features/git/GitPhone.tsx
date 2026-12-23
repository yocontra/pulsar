import { Button, List, ListItem } from "konsta/react";
import {
	GitBranchIcon,
	GitPullRequestIcon,
	LoaderCircleIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { AgentRow, GitStatus } from "../../api/types.ts";
import { observer } from "../../base/signals.ts";
import { useChangesPeek } from "../../changes/data.ts";
import { can } from "../../lib/store.ts";
import { IonButton } from "../../mobile-ui/ionic.ts";
import { SheetShell } from "../../mobile-ui/SheetShell.tsx";
import { CommitForm } from "./CommitForm.tsx";
import {
	gitRemoteText,
	gitStepReasons,
	prOpen,
	quickAction,
	type Step,
} from "./model.ts";
import { gitAsk, offerGit } from "./open.ts";
import {
	AskFixForm,
	GitStat,
	MOBILE_FOOT_CLS,
	PR_STATE,
	PrCard,
} from "./PrCard.tsx";
import { Progress } from "./Progress.tsx";
import { type GitRunner, useGitRunner, useGitStatus } from "./run.ts";
import "./git.css";

type View = "overview" | "commit" | "pr" | "ask";
const TITLE: Record<View, string> = {
	overview: "Git",
	commit: "Commit changes",
	pr: "Pull request",
	ask: "Ask to fix",
};
const ROW_VAL_CLS =
	"inline-flex items-center justify-end gap-2 min-w-0 max-w-[62vw] text-[0.94rem] text-right";
const WHY_CLS = "m-0 text-muted-foreground text-[0.82rem] text-center";

function Overview({
	agent,
	status,
	run,
	go,
}: {
	agent: AgentRow;
	status: GitStatus;
	run: GitRunner;
	go: (v: View) => void;
}) {
	const peek = useChangesPeek(agent.id).data;
	const quick = quickAction(status, agent.machine);
	const reasons = gitStepReasons(status, agent.machine);
	const rows: { step: Step; label: string; why: string | null }[] = [
		{ step: "commit", label: "Commit", why: reasons.commit },
		{ step: "push", label: "Push", why: reasons.push },
		{ step: "pr", label: "Create PR", why: reasons.pr },
	];
	const start = (steps: Step[]) => {
		run.start(steps);
		if (steps[0] === "commit") go("commit");
	};
	return (
		<>
			<List
				strong
				inset
				className="g-rows"
				role="group"
				aria-label="Git status"
			>
				<ListItem
					titleWrapClassName="p-li-wrap"
					title="Branch"
					after={
						<span className={ROW_VAL_CLS}>
							<span className="min-w-0 [overflow-wrap:anywhere]">
								{status.branch ?? "Detached HEAD"}
							</span>
							{status.onDefault && (
								<span className="ds-pill g-chip warn flex-none">Default</span>
							)}
						</span>
					}
				/>
				<ListItem
					titleWrapClassName="p-li-wrap"
					title="Changes"
					after={
						<span className={ROW_VAL_CLS}>
							{status.dirty === 0 ? (
								"Clean"
							) : (
								<>
									{status.dirty} {status.dirty === 1 ? "file" : "files"}
									{peek?.available && (
										<GitStat added={peek.added} removed={peek.removed} />
									)}
								</>
							)}
						</span>
					}
				/>
				<ListItem
					titleWrapClassName="p-li-wrap"
					title="Remote"
					after={
						<span
							className={`${ROW_VAL_CLS} block max-w-[62vw] whitespace-normal break-words`}
						>
							{gitRemoteText(status)}
						</span>
					}
				/>
				{status.pr && (
					<ListItem
						titleWrapClassName="p-li-wrap"
						link
						linkComponent="button"
						linkProps={{ type: "button" }}
						onClick={() => go("pr")}
						media={
							<GitPullRequestIcon
								aria-hidden="true"
								className={`g-pr-ico size-5 ${status.pr.state}`}
							/>
						}
						title={`PR #${status.pr.number}`}
						after={PR_STATE[status.pr.state]}
					/>
				)}
			</List>
			{run.phase.kind !== "idle" ? (
				<div className="p-sheet-pad">
					<Progress phase={run.phase} run={run} mobile />
				</div>
			) : (
				<div className="p-sheet-pad grid gap-2.5 pt-2">
					{quick.href ? (
						<Button
							large
							rounded
							component="a"
							{...{
								href: quick.href,
								target: "_blank",
								rel: "noopener noreferrer",
							}}
						>
							{quick.label}
						</Button>
					) : (
						<Button
							large
							rounded
							disabled={!!quick.disabled}
							onClick={() => start(quick.steps)}
						>
							{quick.label}
						</Button>
					)}
					{quick.disabled && <p className={WHY_CLS}>{quick.disabled}</p>}
					<div className="flex flex-wrap gap-2 justify-center">
						{rows.map((r) =>
							r.step === "pr" && status.pr && prOpen(status) ? null : (
								<Button
									key={r.step}
									tonal
									rounded
									inline
									className="p-tonal"
									disabled={!!r.why}
									onClick={() => start([r.step])}
								>
									{r.label}
								</Button>
							),
						)}
					</div>
					{rows
						.filter((r) => r.why && r.why !== quick.disabled)
						.map((r) => (
							<p key={r.step} className={WHY_CLS}>
								{r.label}: {r.why}
							</p>
						))}
				</div>
			)}
		</>
	);
}

function GitPhoneImpl({ agent }: { agent: AgentRow; mobile: boolean }) {
	const status = useGitStatus(agent.id).data;
	const run = useGitRunner(agent, status);
	const [open, setOpen] = useState(false);
	const [mounted, setMounted] = useState(false);
	const [view, setView] = useState<View>("overview");
	const [ask, setAsk] = useState("");
	const modal = useRef<HTMLIonModalElement | null>(null);
	useEffect(() => {
		if (open && view !== "overview")
			void modal.current?.setCurrentBreakpoint(1).catch(() => {});
	}, [open, view]);
	useEffect(() => {
		if (run.confirm) {
			setMounted(true);
			setOpen(true);
		}
	}, [run.confirm]);
	const offered = can("git") && !!status?.available;
	const reasons = gitStepReasons(status, agent.machine);
	const enabled =
		offered &&
		!!status &&
		(run.phase.kind !== "idle" ||
			!!status.pr ||
			!reasons.commit ||
			!reasons.push ||
			!reasons.pr);
	useEffect(() => {
		offerGit(agent.id, offered ? enabled : undefined);
		return () => offerGit(agent.id, undefined);
	}, [agent.id, offered, enabled]);
	const asked = enabled && gitAsk.value === agent.id;
	useEffect(() => {
		if (!asked) return;
		gitAsk.value = null;
		setView("overview");
		setMounted(true);
		setOpen(true);
	}, [asked]);
	if (!offered || !status) return null;
	const close = () => {
		if (view === "commit") run.closeCommit();
		setOpen(false);
		setView("overview");
	};
	const label = [
		`Git: ${status.branch ?? "detached HEAD"}`,
		status.dirty ? `${status.dirty} changed` : null,
		status.pr && prOpen(status) ? `PR #${status.pr.number} open` : null,
	]
		.filter(Boolean)
		.join(", ");
	return (
		<>
			<IonButton
				className="g-phone-btn"
				aria-label={label}
				disabled={!enabled}
				onClick={() => {
					setView("overview");
					setMounted(true);
					setOpen(true);
				}}
			>
				{run.phase.kind === "running" ? (
					<LoaderCircleIcon
						aria-hidden="true"
						className="ds-spin-anim size-[15px] text-[var(--ds-busy)]"
					/>
				) : (
					<GitBranchIcon aria-hidden="true" />
				)}
			</IonButton>
			{mounted && (
				<SheetShell
					open={open}
					onClose={close}
					onClosed={() => setMounted(false)}
					title={view === "ask" ? `Ask ${agent.name} to fix` : TITLE[view]}
					label="Git"
					detents={[0, 0.65, 1]}
					initial={0.65}
					className="g-modal"
					modalRef={modal}
					testId="git-sheet"
					onBack={
						view === "overview"
							? undefined
							: () => {
									if (view === "commit") run.closeCommit();
									setView(view === "ask" ? "pr" : "overview");
								}
					}
					footer={
						run.confirm && (
							<div
								className="p-sheet-foot shadow-(--ds-shadow-lg) [&_p]:m-0 [&_p]:text-(--ds-text-2)"
								role="alertdialog"
								aria-label={run.confirm.title}
							>
								<strong>{run.confirm.title}</strong>
								<p className="max-h-[40dvh] overflow-y-auto whitespace-pre-wrap break-words">
									{run.confirm.body}
								</p>
								<div className={MOBILE_FOOT_CLS}>
									<Button
										large
										rounded
										tonal
										className="p-tonal"
										onClick={() => run.confirm?.resolve(false)}
									>
										Cancel
									</Button>
									<Button
										large
										rounded
										onClick={() => run.confirm?.resolve(true)}
									>
										{run.confirm.ok}
									</Button>
								</div>
							</div>
						)
					}
				>
					{view === "overview" && (
						<Overview agent={agent} status={status} run={run} go={setView} />
					)}
					{view === "commit" && run.commitThen && (
						<div className="p-sheet-pad">
							<CommitForm
								agent={agent}
								status={status}
								mobile
								onCommit={(c) => {
									run.commit(c);
									setView("overview");
								}}
								onCancel={() => {
									run.closeCommit();
									setView("overview");
								}}
							/>
						</div>
					)}
					{view === "pr" && (
						<div className="p-sheet-pad">
							<PrCard
								agent={agent}
								fallback={status.pr}
								mobile
								onAsk={(t) => {
									setAsk(t);
									setView("ask");
								}}
								onReview={close}
							/>
						</div>
					)}
					{view === "ask" && (
						<div className="p-sheet-pad">
							<AskFixForm
								agent={agent}
								initial={ask}
								mobile
								onDone={() => setView("pr")}
							/>
						</div>
					)}
				</SheetShell>
			)}
		</>
	);
}

export default observer(GitPhoneImpl);
