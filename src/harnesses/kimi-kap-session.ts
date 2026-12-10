import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import type { ContentBlock } from "@agentclientprotocol/sdk";
import type { KimiKapClient } from "./kimi-kap-client.ts";
import { KIMI_CHILD, KIMI_SESSION, kimiTaskTitle } from "./kimi-state.ts";

type KimiPromptBlock =
	| { type: "text"; text: string }
	| {
			type: "image";
			source: { kind: "base64"; media_type: string; data: string };
	  };

/** Convert verified prompt blocks produced by acpPrompt for the selected KAP agent. */
function kimiKapContent(content: ContentBlock[]): KimiPromptBlock[] {
	return content.map((block) => {
		if (block.type === "text") return { type: "text", text: block.text };
		if (block.type === "image")
			return {
				type: "image",
				source: {
					kind: "base64",
					media_type: block.mimeType,
					data: block.data,
				},
			};
		throw new Error(`Kimi prompt content is unsupported: ${block.type}`);
	});
}

export interface KapItem {
	type: string;
	item_id: string;
	name?: string;
	text?: string;
	input?: unknown;
	output?: unknown;
	error?: unknown;
	status?: string;
	outcome?: string;
	prompt_ids?: string[];
	attachments?: unknown;
	agent_refs?: Array<{ role: string; agent_id: string }>;
}
export interface KapTurn {
	turn_id: string;
	ordinal: number;
	continuation?: "turn" | "background" | "none";
	status: "running" | "ended";
	outcome?: "completed" | "failed" | "interrupted";
	items: KapItem[];
}
export interface KapInteraction {
	session_id: string;
	agent_id: string;
	interaction_id: string;
	kind: string;
	request: {
		tool_name?: string;
		action?: string;
		tool_input_display?: unknown;
		[key: string]: unknown;
	};
}
interface SessionInfo {
	id: string;
	workspace_root: string;
	cwd: string;
	environment_id: string;
}
export interface KapPromptReceipt {
	prompt_id: string;
	status: string;
}
type KapRead = Pick<KimiKapClient, "request">;
export class KimiKapSession {
	readonly path: string;
	private readonly children = new Map<string, string>();
	private readonly titles = new Map<string, string>();
	private readonly ambiguous = new Set<string>();
	private readonly requests = new WeakSet<KapInteraction>();
	readonly client: KapRead;
	readonly id: string;
	private constructor(client: KapRead, id: string) {
		this.client = client;
		this.id = id;
		this.path = `/api/v1/sessions/${id}`;
	}

	static async open(client: KapRead, cwd: string, sessionId?: string) {
		if (sessionId !== undefined && !KIMI_SESSION.test(sessionId))
			throw new Error("Invalid Kimi session ID");
		const path = await realpath(cwd);
		const result =
			sessionId === undefined
				? await client.request<SessionInfo>("POST", "/api/v1/sessions", {
						workspace_root: path,
						environment_id: "local",
						environment_cwd: path,
					})
				: await client.request<SessionInfo>(
						"GET",
						`/api/v1/sessions/${sessionId}`,
					);
		if (
			!KIMI_SESSION.test(result.id) ||
			(sessionId !== undefined && sessionId !== result.id) ||
			result.environment_id !== "local" ||
			result.cwd !== path
		)
			throw new Error(
				"Kimi did not open the requested local workspace session",
			);
		return new KimiKapSession(client, result.id);
	}

	owns(agent: string) {
		for (let depth = 0; depth <= 64; depth++) {
			if (agent === "main") return true;
			const parent = this.children.get(agent);
			if (!parent || this.ambiguous.has(agent)) return false;
			agent = parent;
		}
		return false;
	}

	title(agent: string) {
		return this.owns(agent) ? this.titles.get(agent) : undefined;
	}
	parent(agent: string) {
		return this.owns(agent) ? this.children.get(agent) : undefined;
	}

	async turns(agent: string, before?: number, signal?: AbortSignal) {
		if (!this.owns(agent)) throw new Error("Unknown Kimi child");
		const cursor = before === undefined ? "" : `&before_ordinal=${before}`;
		const page = await this.client.request<{
			turns: KapTurn[];
			has_more: boolean;
		}>(
			"GET",
			`${this.path}/agents/${agent}/turns?page_size=20${cursor}`,
			undefined,
			signal,
		);
		for (const turn of page.turns) {
			for (const item of turn.items) {
				if (item.type !== "tool_call") continue;
				for (const ref of item.agent_refs ?? []) {
					const child = ref.agent_id;
					if (
						ref.role !== "child" ||
						!KIMI_CHILD.test(child) ||
						child === agent ||
						this.ambiguous.has(child)
					)
						continue;
					const input = item.input as {
						description?: unknown;
						resume?: unknown;
					} | null;
					if (
						item.name === "Agent" &&
						item.agent_refs?.length === 1 &&
						!input?.resume &&
						!this.titles.has(child)
					) {
						const title = kimiTaskTitle(input?.description);
						if (title) this.titles.set(child, title);
					}
					const previous = this.children.get(child);
					if (previous !== undefined && previous !== agent) {
						this.ambiguous.add(child);
						this.children.delete(child);
					} else if (previous === undefined) this.children.set(child, agent);
				}
			}
		}
		return page;
	}

	*entries() {
		for (const entry of this.children) if (this.owns(entry[0])) yield entry;
	}

	async submit(
		agent: string,
		blocks: ContentBlock[],
		params: {
			steer?: boolean;
			promptId?: string;
			skills?: Array<{ name: string; args?: string }>;
		} = {},
	) {
		if (!this.owns(agent)) throw new Error("Unknown Kimi child");
		const promptId = params.promptId ?? randomUUID();
		const res = await this.client.request<KapPromptReceipt>(
			"POST",
			this.path + (params.steer ? "/steer" : "/prompts"),
			{
				agent_id: agent,
				content: kimiKapContent(blocks),
				prompt_id: promptId,
				...(params.skills?.length && { skills: params.skills }),
			},
		);
		if (
			res.prompt_id !== promptId ||
			!["running", "queued"].includes(res.status)
		)
			throw new Error("Unconfirmed Kimi prompt submission");
		return promptId;
	}

	async cancel(agent: string) {
		if (!this.owns(agent)) throw new Error("Unknown Kimi child");
		const active = (await this.turns(agent)).turns.findLast(
			(t) => t.status === "running",
		);
		if (!active) return undefined;
		const res = await this.client.request<{ cancelled: boolean }>(
			"POST",
			`${this.path}:cancel`,
			{ agent_id: agent, include_background: false },
		);
		return res.cancelled ? active.turn_id : undefined;
	}

	async interactions(signal?: AbortSignal) {
		const res = await this.client.request<{ items: KapInteraction[] }>(
			"GET",
			`${this.path}/interactions`,
			undefined,
			signal,
		);
		const verified = res.items.filter(
			(i) =>
				i.session_id === this.id &&
				this.owns(i.agent_id) &&
				/^\w[\w-]{0,160}$/.test(i.interaction_id),
		);
		for (const req of verified) this.requests.add(req);
		return verified;
	}

	async answer(exact: KapInteraction, answer: Record<string, unknown>) {
		if (
			!this.requests.delete(exact) ||
			!this.owns(exact.agent_id) ||
			exact.session_id !== this.id ||
			!/^\w[\w-]{0,160}$/.test(exact.interaction_id)
		)
			throw new Error("Unknown Kimi interaction");
		return this.client.request<{ outcome: string }>(
			"POST",
			`${this.path}/interactions/${exact.interaction_id}`,
			{ ...answer, kind: exact.kind },
		);
	}
}
