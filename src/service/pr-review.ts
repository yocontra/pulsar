import type {
	GitCommentParams,
	GitPrReview,
	GitReplyParams,
	GitResolveParams,
	GitReviewParams,
	GitReviewPatch,
} from "../http/wire.ts";
import {
	addComment,
	empty,
	NODE_ID,
	prReview,
	prReviewFile,
	replyThread,
	resolveThread,
	SHA,
	submitReview,
} from "../pr-review.ts";
import { fail } from "../rpc.ts";
import type { Principal } from "./caller.ts";
import {
	gitBad,
	gitPlain,
	gitText,
	RemoteGitBase,
	type RemoteGitOptions,
} from "./git-common.ts";

function int(o: Record<string, unknown>, k: string): number {
	const v = o[k];
	if (!Number.isSafeInteger(v) || (v as number) < 1)
		gitBad(`${k}: expected a positive whole number`);
	return v as number;
}

const body = (o: Record<string, unknown>, required: boolean) => {
	const b = gitText(o, "body", 20_000, true)!;
	if (required && !b.trim()) gitBad("body: write something");
	return b;
};

const thread = (o: Record<string, unknown>) => {
	const t = gitText(o, "thread", 200, true)!;
	if (!NODE_ID.test(t)) gitBad("thread: expected a thread id");
	return t;
};

export function commentParams(v: unknown): GitCommentParams {
	const o = gitPlain(
		v,
		["number", "head", "path", "line", "side", "body"],
		"comment",
	);
	const head = gitText(o, "head", 40, true)!;
	if (!SHA.test(head)) gitBad("head: expected a commit id");
	const path = gitText(o, "path", 4096, true)!;
	if (!path) gitBad("path: expected a path");
	const side = o.side;
	if (side !== "LEFT" && side !== "RIGHT") gitBad("side: LEFT or RIGHT");
	return {
		number: int(o, "number"),
		head,
		path,
		line: int(o, "line"),
		side: side as "LEFT" | "RIGHT",
		body: body(o, true),
	};
}

export function replyParams(v: unknown): GitReplyParams {
	const o = gitPlain(v, ["number", "thread", "body"], "reply");
	return { number: int(o, "number"), thread: thread(o), body: body(o, true) };
}

export function resolveParams(v: unknown): GitResolveParams {
	const o = gitPlain(v, ["number", "thread", "resolved"], "resolve");
	const resolved = o.resolved;
	if (typeof resolved !== "boolean") gitBad("resolved: expected true or false");
	return {
		number: int(o, "number"),
		thread: thread(o),
		resolved: resolved as boolean,
	};
}

export function reviewParams(v: unknown): GitReviewParams {
	const o = gitPlain(v, ["number", "head", "event", "body"], "review");
	const head = gitText(o, "head", 40, true)!;
	if (!SHA.test(head)) gitBad("head: expected a commit id");
	const rawEvent = o.event;
	if (
		rawEvent !== "comment" &&
		rawEvent !== "approve" &&
		rawEvent !== "request_changes"
	)
		gitBad("event: comment, approve or request_changes");
	const event = rawEvent as GitReviewParams["event"];
	return {
		number: int(o, "number"),
		head,
		event,
		body: body(o, event !== "approve"),
	};
}

export class PrReviewOps extends RemoteGitBase {
	constructor(o: RemoteGitOptions) {
		super(o);
		this.offs = [
			o.acting.register("git.comment", async ({ agent, params }) =>
				addComment(this.local(agent!).cwd, commentParams(params)),
			),
			o.acting.register("git.reply", async ({ agent, params }) =>
				replyThread(this.local(agent!).cwd, replyParams(params)),
			),
			o.acting.register("git.resolve", async ({ agent, params }) =>
				resolveThread(this.local(agent!).cwd, resolveParams(params)),
			),
			o.acting.register("git.review", async ({ agent, params }) =>
				submitReview(this.local(agent!).cwd, reviewParams(params)),
			),
		];
	}

	async review(
		id: string,
		as?: Principal,
		fresh = false,
	): Promise<GitPrReview> {
		const address = this.remote(id);
		if (!address) return prReview(id, this.local(id).cwd, fresh);
		const r = await this.readRemote((pool) =>
			pool.gitReview?.(address, null, as),
		);
		if (!r) return empty(id, "gh_error", "That machine runs an older Pulsar.");
		return { ...(r as GitPrReview), agent: id };
	}

	async file(
		id: string,
		path: string,
		as?: Principal,
	): Promise<GitReviewPatch> {
		const address = this.remote(id);
		if (!address) return prReviewFile(id, this.local(id).cwd, path);
		const r = await this.readRemote((pool) =>
			pool.gitReview?.(address, path, as),
		);
		if (!r) fail("unsupported", "That machine runs an older Pulsar.");
		return { ...(r as GitReviewPatch), agent: id };
	}
}
