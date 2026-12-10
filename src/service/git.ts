import {
	commit,
	createPr,
	gitStatus,
	mergeBranchOrPr,
	prDetails,
	push,
} from "../git-actions.ts";
import type {
	GitCommitParams,
	GitMergeParams,
	GitPrDetails,
	GitPrParams,
	GitPushParams,
	GitStatus,
} from "../http/wire.ts";
import { fail } from "../rpc.ts";
import type { Agent } from "../types.ts";
import type { Principal } from "./caller.ts";
import {
	gitBad,
	gitFlag,
	gitPlain,
	gitText,
	RemoteGitBase,
	type RemoteGitOptions,
} from "./git-common.ts";
import { defined } from "./util.ts";

export function commitParams(v: unknown): GitCommitParams {
	const o = gitPlain(
		v,
		["files", "message", "newBranch", "confirmBusy", "confirmDefault"],
		"commit",
	);
	const rawFiles = o.files;
	if (!Array.isArray(rawFiles) || rawFiles.length === 0)
		gitBad("files: pick at least one file");
	const files = rawFiles as unknown[];
	if (files.length > 5000) gitBad("files: at most 5000");
	for (const f of files)
		if (typeof f !== "string" || !f || f.length > 4096 || f.includes("\0"))
			gitBad("files: expected paths");
	const message = gitText(o, "message", 20_000, true)!;
	if (!message.trim()) gitBad("message: write a commit message");
	const newBranch = gitText(o, "newBranch", 200);
	if (newBranch !== undefined && !newBranch.trim())
		gitBad("newBranch: name the branch");
	return {
		files: files as string[],
		message,
		...defined({ newBranch }),
		confirmBusy: gitFlag(o, "confirmBusy"),
		confirmDefault: gitFlag(o, "confirmDefault"),
	};
}

export function pushParams(v: unknown): GitPushParams {
	const o = gitPlain(v, ["confirmBusy", "confirmDefault"], "push");
	return {
		confirmBusy: gitFlag(o, "confirmBusy"),
		confirmDefault: gitFlag(o, "confirmDefault"),
	};
}

export function prParams(v: unknown): GitPrParams {
	const o = gitPlain(v, ["title", "body", "draft"], "pr");
	return {
		...defined({
			title: gitText(o, "title", 300),
			body: gitText(o, "body", 60_000),
		}),
		draft: gitFlag(o, "draft"),
	};
}

export function mergeParams(v: unknown): GitMergeParams {
	const o = gitPlain(
		v,
		["method", "deleteBranch", "removeWorktree", "confirmBusy"],
		"merge",
	);
	const rawMethod = o.method;
	let method: GitMergeParams["method"];
	if (rawMethod !== undefined) {
		if (
			rawMethod !== "merge" &&
			rawMethod !== "squash" &&
			rawMethod !== "rebase"
		)
			gitBad("method: expected merge, squash, or rebase");
		method = rawMethod as GitMergeParams["method"];
	}
	return {
		...defined({ method }),
		deleteBranch: gitFlag(o, "deleteBranch"),
		removeWorktree: gitFlag(o, "removeWorktree"),
		confirmBusy: gitFlag(o, "confirmBusy"),
	};
}

interface GitOpsOptions extends RemoteGitOptions {
	onCommit?: (
		agent: Agent,
		sha: string,
		message?: string,
	) => Promise<void> | void;
}

export class GitOps extends RemoteGitBase<GitOpsOptions> {
	constructor(o: GitOpsOptions) {
		super(o);
		this.offs = [
			o.acting.register("git.commit", async ({ agent, params }) => {
				const p = commitParams(params);
				const a = this.working(agent!, p.confirmBusy);
				const res = await commit(a.cwd, p);
				if (res.sha) await this.o.onCommit?.(a, res.sha, p.message);
				return res;
			}),
			o.acting.register("git.push", async ({ agent, params }) => {
				const p = pushParams(params);
				return push(this.working(agent!, p.confirmBusy).cwd, p);
			}),
			o.acting.register("git.pr", async ({ agent, params }) =>
				createPr(this.local(agent!).cwd, prParams(params)),
			),
			o.acting.register("git.merge", async ({ agent, params }) => {
				const p = mergeParams(params);
				return mergeBranchOrPr(this.working(agent!, p.confirmBusy).cwd, p);
			}),
		];
	}

	private working(id: string, confirmed: boolean | undefined): Agent {
		const a = this.local(id);
		if (!confirmed && (a.status === "busy" || this.o.registry.needsYou(a.id)))
			fail("confirm_busy", `${a.name} is working. Confirm to go ahead anyway.`);
		return a;
	}

	async status(id: string, as?: Principal): Promise<GitStatus> {
		const address = this.remote(id);
		if (!address) return gitStatus(id, this.local(id).cwd);
		const r = await this.readRemote((pool) =>
			pool.gitRead?.(address, "status", as),
		);
		if (!r) return { ...unsupportedStatus(), agent: id };
		return { ...(r as GitStatus), agent: id };
	}

	async pr(id: string, as?: Principal): Promise<GitPrDetails> {
		const address = this.remote(id);
		if (!address) return prDetails(id, this.local(id).cwd);
		const r = await this.readRemote((pool) =>
			pool.gitRead?.(address, "pr", as),
		);
		if (!r)
			return {
				agent: id,
				pr: null,
				reason: "gh_error",
				message: "That machine runs an older Pulsar.",
				checks: [],
				review: null,
				comments: [],
			};
		return { ...(r as GitPrDetails), agent: id };
	}
}

function unsupportedStatus(): Omit<GitStatus, "agent"> {
	return {
		available: false,
		reason: "unsupported",
		root: null,
		branch: null,
		head: null,
		defaultBranch: null,
		onDefault: false,
		remote: null,
		upstream: null,
		pushTo: null,
		upstreamGone: false,
		ahead: 0,
		behind: 0,
		dirty: 0,
		conflicted: 0,
		operation: null,
		github: false,
		gh: null,
		pr: null,
	};
}
