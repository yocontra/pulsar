import { useQuery } from "@tanstack/react-query";
import { ApiError, api, ProveCancelled } from "../../api/client.ts";
import type {
	ChangedFile,
	GitCommentParams,
	GitReplyParams,
	GitResolveParams,
	GitReviewFile,
	GitReviewParams,
	GitReviewThread,
} from "../../api/types.ts";
import { queryClient } from "../../data/hooks.ts";
import { apiErrorText } from "../../lib/api-error.ts";
import { toast } from "../../lib/toast.ts";

const reviewKey = (id: string) => ["git", "review", id] as const;
const fileKey = (id: string, head: string | null, path: string) =>
	["git", "review", id, "file", head, path] as const;

export function useReview(agentId: string) {
	return useQuery(
		{
			queryKey: reviewKey(agentId),
			queryFn: () => api.gitReview(agentId),
			refetchInterval: (q) => (q.state.error ? false : 30_000),
			staleTime: 10_000,
			retry: false,
		},
		queryClient,
	);
}

export function useReviewFile(
	agentId: string,
	head: string | null,
	file: GitReviewFile,
	enabled = true,
) {
	return useQuery(
		{
			queryKey: fileKey(agentId, head, file.path),
			queryFn: () => api.gitReviewFile(agentId, file.path),
			enabled: enabled && !file.binary && !file.tooLarge,
			staleTime: Number.POSITIVE_INFINITY,
			retry: false,
		},
		queryClient,
	);
}

function refresh(agentId: string) {
	void queryClient.invalidateQueries({ queryKey: reviewKey(agentId) });
	void queryClient.invalidateQueries({ queryKey: ["git", "pr", agentId] });
}

type Writes = {
	comment: GitCommentParams;
	reply: GitReplyParams;
	resolve: GitResolveParams;
	review: GitReviewParams;
};

const DONE: Record<keyof Writes, (p: never) => string> = {
	comment: () => "Comment added",
	reply: () => "Reply added",
	resolve: (p: GitResolveParams) =>
		p.resolved ? "Thread resolved" : "Thread reopened",
	review: (p: GitReviewParams) =>
		p.event === "approve"
			? "Approved"
			: p.event === "request_changes"
				? "Changes requested"
				: "Review submitted",
};

const FAILED: Record<keyof Writes, string> = {
	comment: "add the comment",
	reply: "add the reply",
	resolve: "change the thread",
	review: "submit the review",
};

export async function write<K extends keyof Writes>(
	agentId: string,
	what: K,
	params: Writes[K],
): Promise<boolean> {
	try {
		await api.gitAct(agentId, what, params);
		void toast(DONE[what](params as never), { tone: "success" });
		refresh(agentId);
		return true;
	} catch (e) {
		if (e instanceof ProveCancelled) return false;
		void toast(
			(e as Error)?.name === "NotAllowedError"
				? `Couldn't ${FAILED[what]}. The passkey check was cancelled.`
				: apiErrorText(e, FAILED[what]),
			{ tone: "error" },
		);
		if (e instanceof ApiError && e.code === "git_refused") refresh(agentId);
		return false;
	}
}

export function asChanged(f: GitReviewFile): ChangedFile {
	return {
		path: f.path,
		...(f.oldPath ? { oldPath: f.oldPath } : {}),
		status: f.status === "removed" ? "deleted" : f.status,
		staged: false,
		unstaged: false,
		binary: f.binary,
		added: f.tooLarge || f.binary ? null : f.added,
		removed: f.tooLarge || f.binary ? null : f.removed,
		key: f.path,
	};
}

export function threadIndex(threads: GitReviewThread[]) {
	const byFile = new Map<
		string,
		{ at: Map<string, GitReviewThread[]>; loose: GitReviewThread[] }
	>();
	for (const t of threads) {
		let f = byFile.get(t.path);
		if (!f) {
			f = { at: new Map(), loose: [] };
			byFile.set(t.path, f);
		}
		if (t.line === null) f.loose.push(t);
		else {
			const k = `${t.side}:${t.line}`;
			f.at.set(k, [...(f.at.get(k) ?? []), t]);
		}
	}
	return byFile;
}

export const openThreads = (threads: GitReviewThread[], path?: string) =>
	threads.filter((t) => !t.resolved && (path === undefined || t.path === path))
		.length;
