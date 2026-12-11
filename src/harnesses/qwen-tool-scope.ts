import { randomBytes, randomUUID } from "node:crypto";
import { lstat, writeFile } from "node:fs/promises";
import {
	createServer,
	type IncomingMessage,
	type Server,
	type ServerResponse,
} from "node:http";
import { dirname, join } from "node:path";
import type { AcpChildren } from "./acp-children.ts";
import { acpToolProof } from "./acp-tool-scope.ts";
import type { InterruptResult } from "./types.ts";

const TOOL = /^mcp__pulsar__([a-z_]{1,50})$/;
const ID = /^[A-Za-z0-9._-]{1,180}$/;
const MAX = 4096,
	TTL = 15 * 60_000;
type Pending = { session: string; tool: string; proof: string; until: number };
type Actor = {
	parent: string;
	callId: string;
	background: boolean;
	stopped?: boolean;
};
function systemFile() {
	return process.platform === "darwin"
		? "/Library/Application Support/QwenCode/settings.json"
		: process.platform === "win32"
			? "C:\\ProgramData\\qwen-code\\settings.json"
			: "/etc/qwen-code/settings.json";
}

export class QwenToolScopes {
	private readonly key: string;
	private readonly bearer = randomBytes(32).toString("hex");
	private readonly settings: string;
	private server?: Server;
	private root?: string;
	private children?: AcpChildren;
	private claims = new Map<string, Pending>();
	private starts = new Map<
		string,
		{
			parent: string;
			until: number;
			background: boolean;
			name?: string;
			prompt?: string;
		}
	>();
	private actors = new Map<string, Actor>();
	private seenStarts = new Map<string, boolean>();
	private verified(actor: string): boolean {
		if (actor === this.root) return true;
		const lineage = new Set<string>();
		while (actor !== this.root) {
			const entry = this.actors.get(actor);
			if (
				!entry ||
				this.seenStarts.get(entry.callId) !== true ||
				lineage.has(actor) ||
				!this.children?.ownedBy(actor, entry.parent)
			)
				return false;
			lineage.add(actor);
			actor = entry.parent;
		}
		return true;
	}
	constructor(dir: string, key: string) {
		this.settings = join(dir, "qwen-hooks.json");
		this.key = key;
	}
	async start(env: NodeJS.ProcessEnv) {
		if (
			env.QWEN_CODE_SYSTEM_SETTINGS_PATH ||
			(await lstat(systemFile()).then(
				() => true,
				(e: NodeJS.ErrnoException) => e.code !== "ENOENT",
			))
		)
			return false;
		const server = createServer((req, res) => {
			void this.request(req, res).catch(() => {
				res.writeHead(400);
				res.end();
			});
		});
		server.maxConnections = 16;
		server.requestTimeout = 3000;
		server.headersTimeout = 3000;
		this.server = server;
		await new Promise<void>((done, fail) => {
			server.once("error", fail);
			server.listen(0, "127.0.0.1", () => {
				server.off("error", fail);
				done();
			});
		});
		const addr = server.address();
		if (!addr || typeof addr === "string")
			throw Error("Qwen hook listener was unavailable");
		const http = {
			type: "http",
			url: `http://127.0.0.1:${addr.port}/scope`,
			headers: { Authorization: `Bearer ${this.bearer}` },
		};
		await writeFile(
			this.settings,
			JSON.stringify({
				hooks: {
					PreToolUse: [
						{ matcher: "^(agent|mcp__pulsar__[a-z_]+)$", hooks: [http] },
					],
					SubagentStart: [{ hooks: [http] }],
					SubagentStop: [{ hooks: [http] }],
				},
			}),
			{ mode: 0o600, flag: "wx" },
		);
		env.QWEN_CODE_SYSTEM_DEFAULTS_PATH ||= join(
			dirname(systemFile()),
			"system-defaults.json",
		);
		env.QWEN_CODE_SYSTEM_SETTINGS_PATH = this.settings;
		return true;
	}
	async stop(
		actor: string,
		request: (
			method: string,
			params: Record<string, string>,
		) => Promise<unknown>,
	): Promise<InterruptResult> {
		const entry = this.actors.get(actor),
			sessionId = this.root;
		if (
			!sessionId ||
			!entry?.background ||
			entry.stopped ||
			!this.verified(actor)
		)
			return "not-running";
		const status = (await request("qwen/status/session/tasks", {
			sessionId,
		})) as {
			sessionId?: string;
			tasks?: {
				id: string;
				kind: string;
				toolUseId: string;
				status: string;
				isBackgrounded: boolean;
			}[];
		} | null;
		if (status?.sessionId !== sessionId || !Array.isArray(status.tasks))
			return "unsupported";
		const matches = status.tasks.filter((t) => t?.id === actor);
		const task = matches[0];
		if (
			matches.length !== 1 ||
			task?.kind !== "agent" ||
			!task.isBackgrounded ||
			task.toolUseId !== entry.callId ||
			!["running", "paused"].includes(task.status) ||
			entry.stopped ||
			!this.verified(actor)
		)
			return "not-running";
		try {
			const ack = (await request("qwen/control/session/task/cancel", {
				sessionId,
				taskId: actor,
				taskKind: "agent",
			})) as { cancelled?: boolean; status?: string } | null;
			if (ack?.cancelled === false) return "not-running";
			if (ack?.cancelled !== true || ack.status !== "cancelled")
				return "pending";
			this.children?.update(
				entry.parent,
				{
					sessionUpdate: "subagent_update",
					sessionId: actor,
					capabilities: {},
					state: { state: "idle", stopReason: "cancelled" },
				},
				() => {},
			);
			return "interrupted";
		} catch {
			return "pending";
		}
	}
	async retireBootstrap() {
		await writeFile(this.settings, "{}", { mode: 0o600 });
	}
	async bind(root: string, children: AcpChildren) {
		await this.retireBootstrap();
		this.root = root;
		this.children = children;
	}
	private async request(req: IncomingMessage, res: ServerResponse) {
		if (
			req.method !== "POST" ||
			req.url !== "/scope" ||
			req.headers.authorization !== `Bearer ${this.bearer}`
		) {
			res.writeHead(403);
			res.end();
			return;
		}
		const chunks: Buffer[] = [];
		let bytes = 0;
		for await (const chunk of req) {
			bytes += chunk.length;
			if (bytes > 256 * 1024) {
				res.writeHead(413);
				res.end();
				return;
			}
			chunks.push(chunk);
		}
		const out = this.handle(JSON.parse(Buffer.concat(chunks).toString("utf8")));
		res.writeHead(200, { "Content-Type": "application/json" });
		res.end(JSON.stringify(out));
	}
	private handle(frame: Record<string, unknown>) {
		const root = this.root;
		if (!root || frame.session_id !== root || !this.children) return {};
		const raw = frame.agent_id;
		const actor =
			raw == null
				? root
				: typeof raw === "string" && ID.test(raw)
					? raw
					: undefined;
		if (!actor || (raw != null && actor === root)) return {};
		const type = frame.agent_type;
		const event = frame.hook_event_name;
		if (event === "SubagentStart") {
			if (
				actor === root ||
				typeof type !== "string" ||
				!actor.startsWith(`${type}-`)
			)
				return {};
			const call = actor.slice(type.length + 1),
				birth = this.starts.get(call);
			if (
				!birth ||
				this.seenStarts.get(call) !== true ||
				!this.verified(birth.parent) ||
				birth.until <= Date.now()
			)
				return {};
			this.starts.delete(call);
			if (this.actors.size >= MAX && !this.actors.has(actor)) return {};
			this.children.update(
				birth.parent,
				{
					sessionUpdate: "subagent_update",
					sessionId: actor,
					title: birth.name || type,
					state: { state: "running" },
					...(birth.background && { capabilities: { cancel: {} } }),
				},
				() => {},
			);
			if (this.children.ownedBy(actor, birth.parent)) {
				this.actors.set(actor, {
					parent: birth.parent,
					callId: call,
					background: birth.background,
				});
				if (birth.prompt)
					this.children.recordNativeText(
						actor,
						`${call}:prompt`,
						"user",
						birth.prompt,
					);
			}
			return {};
		}
		const child = this.actors.get(actor);
		if (!this.verified(actor)) return {};
		if (event === "SubagentStop" && child && !child.stopped) {
			child.stopped = true;
			if (typeof frame.last_assistant_message === "string")
				this.children.recordNativeText(
					actor,
					`${child.callId}:final`,
					"assistant",
					frame.last_assistant_message.slice(0, 64_000),
				);
			this.children.update(
				child.parent,
				{
					sessionUpdate: "subagent_update",
					sessionId: actor,
					state: { state: "idle" },
				},
				() => {},
			);
			return {};
		}
		if (event !== "PreToolUse") return {};
		const nativeId = frame.tool_call_id;
		if (
			frame.tool_name === "agent" &&
			typeof nativeId === "string" &&
			ID.test(nativeId)
		) {
			for (const [id, birth] of this.starts)
				if (birth.until <= Date.now()) this.starts.delete(id);
			if (this.seenStarts.has(nativeId)) {
				this.seenStarts.set(nativeId, false);
				this.starts.delete(nativeId);
				return {};
			}
			if (this.seenStarts.size >= MAX || this.starts.size >= 128) return {};
			this.seenStarts.set(nativeId, true);
			const input = frame.tool_input as {
				run_in_background?: unknown;
				description?: unknown;
				prompt?: unknown;
			} | null;
			this.starts.set(nativeId, {
				parent: actor,
				until: Date.now() + TTL,
				background: input?.run_in_background === true,
				name:
					typeof input?.description === "string"
						? input.description.slice(0, 160)
						: undefined,
				prompt:
					typeof input?.prompt === "string"
						? input.prompt.slice(0, 64_000)
						: undefined,
			});
			return {};
		}
		const tool =
				typeof frame.tool_name === "string" && TOOL.exec(frame.tool_name)?.[1],
			rawInput = frame.tool_input;
		if (
			!tool ||
			!rawInput ||
			typeof rawInput !== "object" ||
			Array.isArray(rawInput)
		)
			return {};
		const { _pulsarQwen: _prior, ...input } = rawInput as Record<
			string,
			unknown
		>;
		const callId = randomUUID(),
			proof = acpToolProof(this.key, callId, tool, input);
		for (const [id, claim] of this.claims)
			if (claim.until <= Date.now()) this.claims.delete(id);
		if (!proof || this.claims.size >= MAX) return {};
		this.claims.set(callId, {
			session: actor,
			tool,
			proof,
			until: Date.now() + TTL,
		});
		return {
			hookSpecificOutput: {
				hookEventName: "PreToolUse",
				updatedInput: { ...input, _pulsarQwen: callId },
			},
		};
	}
	async consume(callId: unknown, proof: unknown, tool: unknown) {
		if (typeof callId !== "string") return;
		const claim = this.claims.get(callId);
		if (
			!claim ||
			!this.verified(claim.session) ||
			claim.tool !== tool ||
			claim.proof !== proof ||
			claim.until <= Date.now()
		)
			return;
		this.claims.delete(callId);
		if (claim.session !== this.root) await this.children?.flush();
		return this.verified(claim.session) ? claim.session : undefined;
	}
	close() {
		this.server?.closeAllConnections();
		this.server?.close();
		this.claims.clear();
		this.starts.clear();
		this.actors.clear();
		this.seenStarts.clear();
	}
}
