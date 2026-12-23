import type { AgentRow, SubagentRow, TreeNode } from "../api/types.ts";
import { apiErrorText } from "../ds/index.ts";
import { issueOf, showIssue } from "../features/issues/open.ts";
import { fileRoute } from "../lib/file-links.ts";
import { stopResultText, tagValue } from "../lib/format.ts";
import { branchLink, prLink, repoLink } from "../lib/links.ts";
import { navigate } from "../lib/router.ts";
import { agentNode, showToast, togglePin } from "../lib/store.ts";
import { harnessName } from "../mobile-ui/agent-rows.tsx";
import { canStop, isPinned, messageGroup } from "./nav-actions.ts";

export {
	canStop,
	isPinned,
	messageGroup,
	openNeeds,
} from "./nav-actions.ts";

import {
	type ActionButton,
	actionsRequest,
	showActions,
} from "../lib/actions.ts";

export async function stopAgent(a: AgentRow | SubagentRow) {
	showToast(`Stopping ${a.name}'s turn…`, "ok", 0);
	try {
		const { stopAgentTurn } = await import("../data/index.ts");
		const r = await stopAgentTurn(a);
		showToast(
			stopResultText(a.name, r),
			r.result === "unsupported" ? "warn" : "ok",
		);
	} catch (e) {
		showToast(apiErrorText(e, `stop ${a.name}`), "warn");
	}
}

export async function confirmStop(
	a: AgentRow | SubagentRow,
	signal?: AbortSignal,
) {
	if (signal?.aborted) return;
	const closed = showActions({
		header: `Stop ${a.name}'s turn?`,
		subHeader: "Stop the current turn and keep the session open.",
		buttons: [
			{
				text: "Stop this turn",
				role: "destructive",
				handler: () => {
					if (!signal?.aborted) void stopAgent(a);
				},
			},
			{ text: "Cancel", role: "cancel" as const },
		],
	});
	const dismiss = actionsRequest.peek()?.done;
	if (dismiss) signal?.addEventListener("abort", dismiss, { once: true });
	try {
		await closed;
	} finally {
		if (dismiss) signal?.removeEventListener("abort", dismiss);
	}
}

async function copy(text: string, what: string) {
	try {
		await navigator.clipboard.writeText(text);
		showToast(`Copied ${what}`);
	} catch {
		showToast(`Couldn't copy ${what}`, "warn");
	}
}

function openExternal(url: string) {
	window.open(url, "_blank", "noopener,noreferrer");
}

export type ActionId =
	| "files"
	| "pr"
	| "branch"
	| "repo"
	| "issue"
	| "pin"
	| "unpin"
	| "mode"
	| "copy"
	| "stop";
export type AgentButton = ActionButton & { kind: ActionId };

function linkButtons(a: AgentRow) {
	const pr = tagValue(a.tags, "pr");
	const links: [ActionId, string, string | null][] = [
		["pr", `Open pull request #${pr}`, prLink(a.repoUrl, pr)],
		["branch", "Open branch", branchLink(a.repoUrl, a.branch)],
		["repo", "Open repository", repoLink(a.repoUrl)],
	];
	return links
		.filter((l): l is [ActionId, string, string] => l[2] !== null)
		.map(([kind, text, url]) => ({
			kind,
			text,
			handler: () => openExternal(url),
		}));
}

const MODE_HARNESSES = new Set([
	"antigravity",
	"claude",
	"codex",
	"opencode",
	"omp",
]);

export async function agentMenu(a: AgentRow) {
	const inRepo =
		a.repoUrl || issueOf(a)
			? await import("../changes/data.ts")
					.then(({ inRepository }) => inRepository(a.id))
					.catch(() => false)
			: false;
	await showActions({
		header: a.name,
		subHeader: [harnessName(a.harness), a.machine, a.project]
			.filter(Boolean)
			.join(" · "),
		buttons: [
			{
				text: "Open conversation",
				handler: () => navigate({ view: "agent", id: a.id }),
			},
			...agentButtons(a, !!inRepo),
			{ text: "Cancel", role: "cancel" as const },
		],
	});
}

export function agentButtons(a: AgentRow, inRepo: boolean): AgentButton[] {
	const node = agentNode(a.id);
	const pinned = node ? isPinned(node.id) : false;
	return [
		...(a.cwd && !a.id.includes("/sub:")
			? [
					{
						kind: "files" as const,
						text: "Files",
						handler: () => navigate(fileRoute(a.id, "")),
					},
				]
			: []),
		...(inRepo ? linkButtons(a) : []),
		...(inRepo && issueOf(a)
			? [
					{
						kind: "issue" as const,
						text: `Issue #${issueOf(a)}`,
						handler: () => showIssue(a.id),
					},
				]
			: []),
		...(node
			? [
					{
						kind: pinned ? ("unpin" as const) : ("pin" as const),
						text: pinned ? "Unpin" : "Pin",
						handler: () => togglePin(node),
					},
				]
			: []),
		...(!a.id.includes("/sub:") &&
		(MODE_HARNESSES.has(a.harness) ||
			a.capabilities?.modes ||
			a.capabilities?.approvals ||
			a.yolo)
			? [
					{
						kind: "mode" as const,
						text: "Mode…",
						handler: () =>
							void import("../features/slash/data.ts").then((m) =>
								m.chooseMode(a),
							),
					},
				]
			: []),
		{
			kind: "copy" as const,
			text: "Copy name",
			handler: () => void copy(a.name, "name"),
		},
		...(canStop(a)
			? [
					{
						kind: "stop" as const,
						text: "Stop turn…",
						role: "destructive" as const,
						handler: () => void confirmStop(a),
					},
				]
			: []),
	];
}

export async function groupMenu(n: TreeNode) {
	const pinned = isPinned(n.id);
	await showActions({
		header: n.label,
		subHeader: n.kind === "machine" ? "Machine" : "Project",
		buttons: [
			{
				text: `Message everyone on ${n.label}`,
				handler: () => messageGroup(n),
			},
			{ text: pinned ? "Unpin" : "Pin", handler: () => togglePin(n) },
			{ text: "Cancel", role: "cancel" as const },
		],
	});
}
