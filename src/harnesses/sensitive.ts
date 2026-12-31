import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { Readable, Writable } from "node:stream";
import {
	ClientApp,
	ndJsonStream,
	PROTOCOL_VERSION,
	type RequestPermissionResponse,
	type SessionUpdate,
} from "@agentclientprotocol/sdk";
import { ACP_PROVIDERS } from "../harness-catalog/acp-catalog.ts";
import { refuse } from "../rpc.ts";
import { killTree, platformCommandAsync } from "../win-command.ts";
import { ACP_IDENTITY_ENV, ACP_UNSCOPED_SHELL } from "./acp-identity.ts";

/** Sensitive errors as sentences for the person. The error `code` stays for programs. */
export const SENSITIVE_SAYS = {
	harness:
		"This agent type cannot run in Sensitive mode. Choose a different one.",
	open: "The sensitive session did not start. Check that the agent's command-line tool is signed in and that the folder is correct.",
	resume:
		"The saved session did not open again. Check that the agent's command-line tool is signed in, that the folder is correct and that the session still exists.",
	list: "This agent type cannot list its saved sessions.",
	closed: "This session is closed. Start a new one.",
	busy: "The agent is still answering. Wait for it to finish or stop it, then send again.",
	prompt: "The message is empty or too long.",
	failed: "The agent could not finish its answer. Send the message again.",
	limit: "Too many sensitive sessions are open. Close one, then try again.",
	opening: "This session is opening already.",
	alreadyOpen: "This session is open already.",
	gone: "This session is not open any more.",
} as const;

type Permission = {
	id: string;
	title: string;
	options: { id: string; label: string }[];
};
export class SensitiveSession {
	readonly id = randomUUID();
	private lines: { role: string; text: string }[] = [];
	private length = 0;
	private pending = new Map<
		string,
		{ card: Permission; resolve: (r: RequestPermissionResponse) => void }
	>();
	private sid = "";
	private active = false;
	private closed = false;
	private generation = 0;
	private connection?: ReturnType<ClientApp["connect"]>;
	private process?: ReturnType<typeof spawn>;
	readonly harness: string;
	private cwd: string;
	private changed: () => void;
	private kill?: () => void;
	constructor(harness: string, cwd: string, changed = () => {}) {
		this.harness = harness;
		this.cwd = cwd;
		this.changed = changed;
	}
	view() {
		return {
			id: this.id,
			harness: this.harness,
			sessionId: this.sid,
			lines: this.lines,
			permissions: Array.from(this.pending.values(), (p) => p.card),
			active: this.active,
			closed: this.closed,
			version: this.generation,
		};
	}
	private emit() {
		this.generation++;
		this.changed();
	}
	private add(role: string, text: string, chunk = false) {
		if (!text) return;
		const last = this.lines.at(-1);
		if (chunk && last?.role === role && last.text.length + text.length <= 65536)
			last.text += text;
		else this.lines.push({ role, text });
		this.length += text.length;
		while (this.length > 1024 * 1024 || this.lines.length > 2000)
			this.length -= this.lines.shift()!.text.length;
		this.emit();
	}
	private readonly details = new Map<string, string>();
	private update(u: SessionUpdate) {
		if (
			(u.sessionUpdate === "tool_call" ||
				u.sessionUpdate === "tool_call_update") &&
			u.rawInput
		) {
			if (this.details.size >= 16) this.details.clear();
			this.details.set(u.toolCallId, JSON.stringify(u.rawInput).slice(0, 8192));
		}
		switch (u.sessionUpdate) {
			case "agent_message_chunk":
			case "user_message_chunk":
				if (u.content.type === "text")
					this.add(
						u.sessionUpdate === "agent_message_chunk" ? "assistant" : "user",
						u.content.text,
						true,
					);
				break;
			case "tool_call":
				this.add("tool", u.title);
				break;
			case "tool_call_update":
				if (u.status) this.add("tool", u.status);
				break;
		}
	}
	async open(resume?: string, discover = false) {
		const p = ACP_PROVIDERS.find((p) => p.id === this.harness);
		if (!p) refuse("unsupported", SENSITIVE_SAYS.harness);
		const env = {
			...process.env,
			...p.env,
			[ACP_IDENTITY_ENV]: ACP_UNSCOPED_SHELL,
		};
		const run = await platformCommandAsync(p.binary, [...p.args], {
			env,
			cwd: this.cwd,
		});
		if (this.closed) refuse("unavailable", SENSITIVE_SAYS.open);
		const child = spawn(run.cmd, run.args, {
			cwd: this.cwd,
			env,
			...(run.windowsVerbatimArguments && { windowsVerbatimArguments: true }),
			stdio: ["pipe", "pipe", "ignore"],
		});
		this.process = child;
		// A .cmd file runs in cmd.exe, so the agent is a child of that process.
		if (run.windowsVerbatimArguments)
			this.kill = () => child.pid && killTree(child.pid, "SIGTERM");
		child.once("error", () => this.close());
		child.once("exit", () => this.close());
		child.stdin.on("error", () => this.close());
		const app = new ClientApp()
			.onNotification("session/update", ({ params }) => {
				if (params.sessionId === (this.sid || resume))
					this.update(params.update);
			})
			.onRequest("session/request_permission", ({ params, signal }) => {
				const id = randomUUID();
				if (
					this.closed ||
					signal.aborted ||
					params.sessionId !== this.sid ||
					this.pending.size >= 16
				)
					return Promise.resolve<RequestPermissionResponse>({
						outcome: { outcome: "cancelled" },
					});
				return new Promise<RequestPermissionResponse>((resolve) => {
					const card = {
						id,
						title: [
							params.toolCall.title ?? "Tool request",
							JSON.stringify(
								params.toolCall.rawInput ??
									this.details.get(params.toolCall.toolCallId) ??
									params.toolCall.content ??
									params.toolCall._meta ??
									params._meta ??
									{},
							),
						]
							.join(" ")
							.slice(0, 8192),
						options: params.options
							.filter(
								(o) => o.kind === "allow_once" || o.kind === "reject_once",
							)
							.map((o) => ({ id: o.optionId, label: o.name })),
					};
					this.pending.set(id, { card, resolve });
					signal.addEventListener("abort", () => this.decide(id), {
						once: true,
					});
					this.emit();
				});
			});
		const conn = app.connect(
			ndJsonStream(
				Writable.toWeb(child.stdin),
				Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>,
				{ maxMessageBytes: 8 * 1024 * 1024 },
			),
		);
		this.connection = conn;
		conn.signal.addEventListener("abort", () => this.close(), { once: true });
		let why: string = SENSITIVE_SAYS.open;
		const opts = {
			cancellationSignal: AbortSignal.timeout(30000),
			stopWaitingOnCancel: true,
		};
		try {
			const init = await conn.agent.request<
				import("@agentclientprotocol/sdk").InitializeResponse
			>(
				"initialize",
				{
					protocolVersion: PROTOCOL_VERSION,
					clientCapabilities: { session: {} },
					clientInfo: { name: "pulsar", version: "1" },
				},
				opts,
			);
			if (discover) {
				if (!init.agentCapabilities?.sessionCapabilities?.list) {
					why = SENSITIVE_SAYS.list;
					throw Error("Session listing unavailable");
				}
				const items: string[] = [];
				let cursor: string | undefined;
				do {
					const page = await conn.agent.request<{
						sessions: { cwd: string; sessionId: string }[];
						nextCursor?: string;
					}>("session/list", { cwd: this.cwd, cursor }, opts);
					for (const s of page.sessions)
						if (s.cwd === this.cwd && typeof s.sessionId === "string")
							items.push(s.sessionId);
					if (!page.nextCursor || page.nextCursor === cursor) break;
					cursor = page.nextCursor;
				} while (items.length < 100);
				return items.slice(0, 100);
			}
			const params = { cwd: this.cwd, mcpServers: [] };
			if (resume) {
				why = SENSITIVE_SAYS.resume;
				if (!init.agentCapabilities?.loadSession)
					throw Error("Cannot load session");
				const loaded = await conn.agent.request(
					"session/load",
					{ ...params, sessionId: resume },
					opts,
				);
				if (loaded && "sessionId" in loaded && loaded.sessionId !== resume)
					throw Error("Unexpected session");
				this.sid = resume;
			} else
				this.sid = (
					await conn.agent.request<{ sessionId: string }>(
						"session/new",
						params,
						opts,
					)
				).sessionId;
			if (!this.sid || this.closed) throw Error("Unavailable");
			this.emit();
		} catch {
			this.close();
			refuse("unavailable", why);
		}
	}
	decide(id: string, choice?: string) {
		const item = this.pending.get(id);
		if (!item) return;
		this.pending.delete(id);
		item.resolve({
			outcome:
				choice && item.card.options.some((o) => o.id === choice)
					? { outcome: "selected", optionId: choice }
					: { outcome: "cancelled" },
		});
		this.emit();
	}
	async prompt(text: string) {
		if (
			!this.connection ||
			this.active ||
			this.closed ||
			!this.sid ||
			!text.trim() ||
			text.length > 65536
		)
			refuse(
				"conflict",
				this.closed || !this.connection || !this.sid
					? SENSITIVE_SAYS.closed
					: this.active
						? SENSITIVE_SAYS.busy
						: SENSITIVE_SAYS.prompt,
			);
		this.active = true;
		this.add("user", text);
		try {
			await this.connection.agent.request("session/prompt", {
				sessionId: this.sid,
				prompt: [{ type: "text", text }],
			});
		} catch {
			if (!this.closed) this.add("system", SENSITIVE_SAYS.failed);
		} finally {
			this.active = false;
			this.emit();
		}
	}
	cancel() {
		for (const key of this.pending.keys()) this.decide(key);
		if (this.active)
			void this.connection?.agent
				.notify("session/cancel", { sessionId: this.sid })
				.catch(() => this.close());
	}
	close() {
		if (this.closed) return;
		this.closed = true;
		this.cancel();
		if (this.kill) this.kill();
		else this.process?.kill();
		this.details.clear();
		this.lines = [];
		this.length = 0;
		this.emit();
	}
}
