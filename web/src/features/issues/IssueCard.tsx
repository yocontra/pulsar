import { useQuery } from "@tanstack/react-query";
import {
	CircleCheckIcon,
	CircleDotIcon,
	CircleSlashIcon,
	ExternalLinkIcon,
	FolderGitIcon,
} from "lucide-react";
import { useEffect } from "react";
import { api } from "../../api/client.ts";
import type {
	AgentRow,
	ForgeProvider,
	IssueDetails,
	IssueInfo,
	IssueSource,
} from "../../api/types.ts";
import { ExtLink } from "../../components/ExtLink.tsx";
import { queryClient } from "../../data/hooks.ts";
import { ErrorState, LoadingRows } from "../../ds/index.ts";
import { openDraft } from "../../lib/draft-seed.ts";
import { ago } from "../../lib/format.ts";
import { issueAsk } from "../../lib/issue-link.ts";
import { can } from "../../lib/store.ts";
import { MessageResponse } from "../../render/message.tsx";

const PROVIDER_NAME: Record<ForgeProvider, string> = {
	github: "GitHub",
	gitlab: "GitLab",
	linear: "Linear",
	jira: "Jira",
};

export function useIssue(agentId: string, number: string, open: boolean) {
	return useQuery(
		{
			queryKey: ["issue", agentId, number],
			queryFn: () => api.issue(agentId),
			enabled: open,
			refetchInterval: (q) => (open && !q.state.error ? 60_000 : false),
			staleTime: 30_000,
			retry: false,
		},
		queryClient,
	);
}

export function useAsked(agentId: string, open: () => void) {
	const asked = issueAsk.value === agentId;
	useEffect(() => {
		if (!asked) return;
		issueAsk.value = null;
		open();
	}, [asked]);
}

const STATE_ICON = {
	open: CircleDotIcon,
	done: CircleCheckIcon,
	skipped: CircleSlashIcon,
};

/** Icon and color for the issue chip; neutral until the issue is known. */
export function issueMark(i: IssueInfo | null | undefined) {
	const key = i ? stateKey(i) : null;
	return {
		Icon: key ? STATE_ICON[key] : CircleDotIcon,
		tone: key ? ICO_TONE[key] : "text-muted-foreground",
		state: i ? stateText(i) : "",
	};
}

export function stateText(i: IssueInfo): string {
	if (i.state === "open") return "Open";
	return i.stateReason === "not_planned" ? "Closed as not planned" : "Closed";
}

function stateKey(i: IssueInfo): "open" | "done" | "skipped" {
	if (i.state === "open") return "open";
	return i.stateReason === "not_planned" ? "skipped" : "done";
}

const CARD =
	"i-card grid gap-[10px] text-[length:var(--ds-text-secondary)] text-foreground min-w-0";
const CAPTION = "text-[length:var(--ds-text-caption)]";
const STATE_TONE = {
	open: "bg-[var(--ds-success-soft)] text-[var(--ds-success-text)]",
	done: "bg-secondary text-[var(--ds-text-2)]",
	skipped: "bg-secondary text-[var(--ds-text-2)]",
};
const ICO_TONE = {
	open: "text-success",
	done: "text-[var(--ds-text-2)]",
	skipped: "text-muted-foreground",
};

const SOURCE: Record<IssueSource, string> = {
	tag: "Linked by the agent",
	branch: "Linked by the branch name",
	pr: "Closed by its pull request",
	message: "Linked by your first message",
};

// The issue cannot load until the user changes something; not a failed request.
const SETUP_REASON = new Set([
	"no_issue",
	"no_github",
	"gh_missing",
	"gh_logged_out",
]);

export function reasonText(d: IssueDetails, machine?: string): string {
	const on = machine ? `on ${machine}` : "on the agent's machine";
	const n = d.number ? `#${d.number}` : "The issue";
	switch (d.reason) {
		case "no_issue":
			return "This agent isn't linked to an issue any more.";
		case "no_github":
			return "This agent's repo isn't on GitHub.";
		case "gh_missing":
			return `gh isn't installed ${on}.`;
		case "gh_logged_out":
			return `gh is not logged in ${on}. Run gh auth login there.`;
		case "not_found":
			return `${n} wasn't found in this repo.`;
		default:
			return `Couldn't load ${n}.`;
	}
}

function onColor(hex: string): string {
	const r = Number.parseInt(hex.slice(0, 2), 16);
	const g = Number.parseInt(hex.slice(2, 4), 16);
	const b = Number.parseInt(hex.slice(4, 6), 16);
	return (r * 299 + g * 587 + b * 114) / 1000 > 150 ? "#1f2328" : "#ffffff";
}

export function IssueCard({
	agent,
	number,
	mobile,
	onClose,
}: {
	agent: AgentRow;
	number: string;
	mobile: boolean;
	onClose?: () => void;
}) {
	const q = useIssue(agent.id, number, true);
	const d = q.data;
	const i = d?.issue ?? null;
	if (!i)
		return (
			<div
				className={`${CARD}${mobile ? " mobile !text-[length:var(--ds-text-body)]" : ""}`}
			>
				{q.isLoading ? (
					<LoadingRows rows={3} label={`Loading issue #${number}`} />
				) : d?.reason && SETUP_REASON.has(d.reason) ? (
					<>
						<p className="m-0 text-[var(--ds-text-2)]">
							{reasonText(d, agent.machine)}
						</p>
						<button
							type="button"
							className={mobile ? "m-btn gray" : "ds-btn justify-self-start"}
							onClick={() => void q.refetch()}
						>
							Check again
						</button>
					</>
				) : (
					<ErrorState
						inline
						what={
							d?.reason === "not_found"
								? `find issue #${number} in this repo`
								: `load issue #${number}`
						}
						error={q.error ?? undefined}
						onRetry={() => q.refetch()}
					/>
				)}
			</div>
		);
	const key = stateKey(i);
	const Icon = STATE_ICON[key];
	const updated = i.updatedAt ? Date.parse(i.updatedAt) : Number.NaN;
	const providerLabel = i.provider ? PROVIDER_NAME[i.provider] : "GitHub";
	const issueRef = i.key ?? `#${i.number}`;
	return (
		<div
			className={`${CARD}${mobile ? " mobile !text-[length:var(--ds-text-body)]" : ""}`}
		>
			<div className="flex gap-2.5">
				<Icon
					aria-hidden="true"
					className={`size-[18px] mt-[2px] flex-none ${ICO_TONE[key]}`}
				/>
				<div className="i-title grid gap-[3px] min-w-0">
					<ExtLink
						href={i.url}
						className="text-foreground font-semibold no-underline hover:underline [overflow-wrap:anywhere]"
					>
						<span className="text-muted-foreground">{issueRef}</span> {i.title}
					</ExtLink>
					<span className={`text-muted-foreground ${CAPTION}`}>
						<span
							className={`i-state inline-block px-[7px] py-[1px] rounded-full font-semibold ${STATE_TONE[key]}`}
						>
							{stateText(i)}
						</span>
						<span> · {providerLabel}</span>
						{i.author && <> · Opened by {i.author}</>}
						{Number.isFinite(updated) && <> · Updated {ago(updated)}</>}
					</span>
				</div>
			</div>
			{i.labels.length > 0 && (
				<ul
					className="flex flex-wrap gap-1 m-0 p-0 list-none"
					aria-label="Labels"
				>
					{i.labels.map((l) => (
						<li
							key={l.name}
							className="i-label px-2 py-[1px] border border-[var(--ds-border-subtle)] rounded-full text-[length:var(--ds-text-caption)] font-semibold leading-[1.5] max-w-full truncate bg-muted text-[var(--ds-text-2)] shadow-[inset_0_0_0_1px_rgb(0_0_0_/_0.08)]"
							style={
								l.color
									? { background: `#${l.color}`, color: onColor(l.color) }
									: undefined
							}
						>
							{l.name}
						</li>
					))}
				</ul>
			)}
			<p className={`i-assignees m-0 text-[var(--ds-text-2)] ${CAPTION}`}>
				{i.assignees.length
					? `Assigned to ${i.assignees.join(", ")}`
					: "No one assigned"}
			</p>
			{i.body.trim() ? (
				<div className="i-body pt-2 border-t border-border [overflow-wrap:anywhere] min-w-0 [&_pre]:max-w-full [&_pre]:overflow-x-auto">
					<MessageResponse>{i.body}</MessageResponse>
					{i.truncated && (
						<p className="i-more mt-1 mb-0 text-muted-foreground">
							{i.url ? (
								<ExtLink
									href={i.url}
									className="text-[var(--ds-link)] font-semibold no-underline hover:underline"
								>
									Continue reading on {providerLabel}
								</ExtLink>
							) : (
								`The rest is on ${providerLabel}.`
							)}
						</p>
					)}
				</div>
			) : (
				<p className="m-0 text-muted-foreground">No description.</p>
			)}
			<div
				className={`flex flex-wrap items-center justify-between gap-2 min-w-0 text-muted-foreground ${CAPTION}`}
			>
				{d?.source && (
					<span className={`i-source${mobile ? " w-full" : ""}`}>
						{SOURCE[d.source]}
					</span>
				)}
				{can("launch") && (
					<button
						type="button"
						className={mobile ? "m-btn tinted" : "ds-btn is-sm"}
						onClick={() => {
							onClose?.();
							openDraft({
								machine: agent.machine,
								cwd: agent.cwd ?? undefined,
								workspace: "worktree",
								prompt: `Work on ${providerLabel} ${issueRef}: ${i.title}${i.url ? `\n${i.url}` : ""}`,
							});
						}}
					>
						<FolderGitIcon aria-hidden="true" />
						Start agent in worktree
					</button>
				)}
				{i.url && (
					<ExtLink
						href={i.url}
						className={
							mobile
								? "m-btn gray no-underline"
								: "inline-flex items-center gap-1 ml-auto text-[var(--ds-link)] font-semibold no-underline hover:underline [&_svg]:size-3"
						}
					>
						Open on {providerLabel}
						<ExternalLinkIcon aria-hidden="true" />
					</ExtLink>
				)}
			</div>
		</div>
	);
}
