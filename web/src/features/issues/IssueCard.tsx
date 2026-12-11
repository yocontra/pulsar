/**
 * An issue's card: number, title, state, labels, assignees, the body's
 * first part as Markdown (the transcript's hardened renderer: no remote
 * images, safe links) and a link to GitHub. Read-only.
 */
import { useQuery } from "@tanstack/react-query";
import {
	CircleCheckIcon,
	CircleDotIcon,
	CircleSlashIcon,
	ExternalLinkIcon,
	FolderGitIcon,
	LoaderCircleIcon,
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
import { MessageResponse } from "../../components/ai-elements/message.tsx";
import { ExtLink } from "../../components/ExtLink.tsx";
import { queryClient } from "../../data/hooks.ts";
import { ago } from "../../lib/format.ts";
import { can } from "../../lib/store.ts";
import { openDraft } from "../launch/open.ts";
import { issueAsk } from "./open.ts";

const PROVIDER_NAME: Record<ForgeProvider, string> = {
	github: "GitHub",
	gitlab: "GitLab",
	linear: "Linear",
	jira: "Jira",
};

/**
 * The card's data, only while it is open. Read again on `git` notices; the
 * issue itself changes on GitHub, which sends no notice, so a slow poll.
 */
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

/** Opens the card once when `showIssue` asked for this agent's. */
export function useAsked(agentId: string, open: () => void) {
	const asked = issueAsk.value === agentId;
	useEffect(() => {
		if (!asked) return;
		issueAsk.value = null;
		open();
	}, [asked]);
}

export function stateText(i: IssueInfo): string {
	if (i.state === "open") return "Open";
	return i.stateReason === "not_planned" ? "Closed as not planned" : "Closed";
}

function stateKey(i: IssueInfo): "open" | "done" | "skipped" {
	if (i.state === "open") return "open";
	return i.stateReason === "not_planned" ? "skipped" : "done";
}

const CARD = "i-card grid gap-[10px] text-[13px] text-foreground min-w-0";
const STATE_TONE = {
	open: "bg-[var(--ds-success-soft)] text-[var(--ds-success-text)]",
	done: "bg-[var(--ds-accent-soft)] text-[var(--ds-accent-text)]",
	skipped: "bg-secondary text-[var(--ds-text-2)]",
};
const ICO_TONE = {
	open: "text-success",
	done: "text-[var(--ds-accent)]",
	skipped: "text-muted-foreground",
};

const SOURCE: Record<IssueSource, string> = {
	tag: "Set by the agent",
	branch: "From the branch name",
	pr: "Closed by its pull request",
	message: "From your first message",
};

/** Why there is no card, in plain words. */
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
			return d.message ?? `${n} wasn't found in this repo.`;
		default:
			return d.message ?? `Couldn't load ${n}.`;
	}
}

/** Text that reads well on a label's own color. */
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
			<div className={`${CARD}${mobile ? " mobile text-[15px]" : ""}`}>
				{q.isLoading ? (
					<p
						className="flex items-center gap-2 m-0 text-muted-foreground"
						role="status"
					>
						<LoaderCircleIcon
							aria-hidden="true"
							className="ds-spin-anim size-3.5"
						/>
						Loading issue #{number}…
					</p>
				) : (
					<p className="flex items-center gap-2 m-0 text-muted-foreground">
						{d
							? reasonText(d, agent.machine)
							: `Couldn't load issue #${number}.`}
					</p>
				)}
			</div>
		);
	const key = stateKey(i);
	const Icon = {
		open: CircleDotIcon,
		done: CircleCheckIcon,
		skipped: CircleSlashIcon,
	}[key];
	const updated = i.updatedAt ? Date.parse(i.updatedAt) : Number.NaN;
	const providerLabel = i.provider ? PROVIDER_NAME[i.provider] : "GitHub";
	const issueRef = i.key ?? `#${i.number}`;
	return (
		<div className={`${CARD}${mobile ? " mobile text-[15px]" : ""}`}>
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
					<span className="text-muted-foreground text-[12px]">
						<span
							className={`i-state inline-block px-[7px] py-[1px] rounded-full text-[11px] font-semibold ${STATE_TONE[key]}`}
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
							className="i-label px-2 py-[1px] border border-[var(--ds-border-subtle)] rounded-full text-[11px] font-semibold leading-[18px] bg-muted text-[var(--ds-text-2)] shadow-[inset_0_0_0_1px_rgb(0_0_0_/_0.08)]"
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
			<p className="i-assignees m-0 text-[var(--ds-text-2)] text-[12px]">
				{i.assignees.length
					? `Assigned to ${i.assignees.join(", ")}`
					: "No one assigned"}
			</p>
			{i.body.trim() ? (
				<div className="i-body pt-2 border-t border-border [overflow-wrap:anywhere] min-w-0 [&_pre]:max-w-full [&_pre]:overflow-x-auto">
					<MessageResponse>{i.body}</MessageResponse>
					{i.truncated && (
						<p className="i-more mt-1 mb-0 text-muted-foreground">…</p>
					)}
				</div>
			) : (
				<p className="m-0 text-muted-foreground">No description.</p>
			)}
			<div className="flex flex-wrap items-center justify-between gap-2 text-muted-foreground text-[12px]">
				{d?.source && <span className="i-source">{SOURCE[d.source]}</span>}
				{can("launch") && (
					<button
						type="button"
						className={mobile ? "m-btn tinted" : "d-btn sm"}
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
						className="inline-flex items-center gap-1 ml-auto text-[var(--ds-link)] font-semibold no-underline hover:underline [&_svg]:size-3"
					>
						Open on {providerLabel}
						<ExternalLinkIcon aria-hidden="true" />
					</ExtLink>
				)}
			</div>
		</div>
	);
}
