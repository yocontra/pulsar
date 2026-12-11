import type { SessionUpdate } from "@agentclientprotocol/sdk";
import { obj } from "../transcripts/summary.ts";
import { MAX_CHILDREN } from "./acp-child-index.ts";
import { GOOSE_SESSION, gooseFinishedDelegates } from "./goose-children.ts";

export class GooseDelegates {
	private readonly calls = new Set<string>();
	private readonly pending = new Map<string, Set<string>>();
	private readonly root: string;
	private readonly cwd: string;
	private readonly resident: (
		parent: string,
		id: string,
		title: string,
	) => void;
	constructor(
		root: string,
		cwd: string,
		resident: (parent: string, id: string, title: string) => void,
	) {
		this.root = root;
		this.cwd = cwd;
		this.resident = resident;
	}
	async observe(parent: string, update: SessionUpdate) {
		const meta = obj(update._meta?.goose);
		if (
			update.sessionUpdate === "tool_call" ||
			update.sessionUpdate === "tool_call_update"
		) {
			const key = JSON.stringify([parent, update.toolCallId]);
			if (update.sessionUpdate === "tool_call") {
				const call = obj(meta?.toolCall);
				if (
					call?.toolName === "delegate" &&
					call.extensionName === "summon" &&
					this.calls.size < MAX_CHILDREN
				)
					this.calls.add(key);
				return;
			}
			if (update.status !== "completed" && update.status !== "failed") return;
			if (!this.calls.delete(key) || update.status !== "completed") return;
			const id = meta?.subagentSessionId;
			if (
				typeof id !== "string" ||
				!GOOSE_SESSION.test(id) ||
				id === parent ||
				id === this.root
			)
				return;
			const set = this.pending.get(parent) ?? new Set<string>();
			if (
				set.size >= MAX_CHILDREN ||
				(!this.pending.has(parent) && this.pending.size >= MAX_CHILDREN)
			)
				return;
			set.add(id);
			this.pending.set(parent, set);
			return;
		}
		if (
			update.sessionUpdate !== "session_info_update" ||
			meta?.activeRunId !== null
		)
			return;
		const pending = this.pending.get(parent);
		if (!pending?.size) return;
		for (const row of await gooseFinishedDelegates(
			this.root,
			this.cwd,
			parent,
			pending,
		)) {
			if (pending.delete(row.id)) this.resident(parent, row.id, row.name);
		}
		if (!pending.size) this.pending.delete(parent);
	}
}
