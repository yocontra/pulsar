import { connect, type Socket } from "node:net";
import { canonicalJson, sha256hex } from "../canonical.ts";
import { VERSION } from "../version.ts";
import { elicitationConfirm, elicitationQuestions } from "./acp-questions.ts";
import { codexQuestions } from "./codex-interactions.ts";
import {
	codexControlSocket,
	frame,
	handshake,
	takeFrames,
} from "./codex-rpc.ts";
import { loadedThreads } from "./codex-threads.ts";
import {
	nextWatchLink,
	type WatchLink,
	type WatchLinkEvent,
} from "./codex-watch-state.ts";
import type { ServerPrompt, ServerReply } from "./types.ts";

type Id = number | string;

interface Request {
	id: Id;
	method: string;
	threadId: string;
	params: Record<string, unknown>;
	key: string;
	gen: number;
	misses: number;
}

interface ReplyData {
	key: string;
	itemId: string;
	generation: number;
	requestId: Id;
}

const APPROVAL = "item/commandExecution/requestApproval";
const PATCH = "item/fileChange/requestApproval";
const QUESTION = "item/tool/requestUserInput";
const PERMISSIONS = "item/permissions/requestApproval";
const ELICITATION = "mcpServer/elicitation/request";

type Settings = {
	model?: string;
	permissions?: { approvalPolicy: unknown; sandboxPolicy: unknown };
	mode?: string;
	policy?: string;
	nativeYolo?: boolean;
};
type Params = Record<string, unknown>;

function object(value: unknown): value is Params {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function settingsOf(raw: unknown): Settings {
	if (!object(raw)) return {};
	const settings: Settings = {};
	if (typeof raw.model === "string" && raw.model) settings.model = raw.model;
	const mode = object(raw.collaborationMode) && raw.collaborationMode.mode;
	if (typeof mode === "string" && mode) settings.mode = mode;
	const sandbox = raw.sandboxPolicy ?? raw.sandbox;
	const type = object(sandbox) && sandbox.type;
	const approval = raw.approvalPolicy;
	if (typeof approval === "string" || object(approval)) {
		const policy = typeof approval === "string" ? approval : "granular";
		settings.policy =
			typeof type === "string" ? [policy, type].join(" · ") : policy;
		if (typeof type === "string") {
			settings.permissions = {
				approvalPolicy: approval,
				sandboxPolicy: sandbox,
			};
			settings.nativeYolo = approval === "never" && type === "dangerFullAccess";
		}
	}
	return settings;
}

function grants(params: Params) {
	const profile = params.permissions;
	if (!object(profile)) return null;
	const { network, fileSystem } = profile;
	if (
		(network != null && !object(network)) ||
		(fileSystem != null && !object(fileSystem))
	)
		return null;
	if (!network && !fileSystem) return null;
	return { ...(network && { network }), ...(fileSystem && { fileSystem }) };
}

function elicitationForm(params: Params) {
	if (
		!["form", "openai/form", "openaiForm"].includes(String(params.mode)) ||
		typeof params.message !== "string"
	)
		return null;
	try {
		return elicitationQuestions({ ...params, mode: "form" } as Parameters<
			typeof elicitationQuestions
		>[0]);
	} catch {
		return null;
	}
}

function offered(params: Params, choice: string) {
	return (
		params.availableDecisions == null ||
		(Array.isArray(params.availableDecisions) &&
			params.availableDecisions.includes(choice))
	);
}

const MAX_MISSES = 2;
const RESOLVED_MS = 5000;
const RESUMES_PER_SYNC = 8;

const NETWORK_SCHEMES = new Map([
	["http", "http"],
	["https", "https"],
	["socks5Tcp", "socks5-tcp"],
	["socks5Udp", "socks5-udp"],
]);

function commandSessionRules(params: Record<string, unknown>): string[] | null {
	if (
		!Array.isArray(params.availableDecisions) ||
		!params.availableDecisions.includes("acceptForSession") ||
		(params.kind && params.kind !== "command")
	)
		return null;
	const env = params.environmentId;
	const environment =
		typeof env === "string" && env ? [`Environment: ${env}`] : [];
	if (params.networkApprovalContext != null) {
		const { host, protocol } = params.networkApprovalContext as Record<
			string,
			unknown
		>;
		if (typeof host !== "string" || !host || typeof protocol !== "string")
			return null;
		const scheme = NETWORK_SCHEMES.get(protocol);
		if (!scheme) return null;
		const prefix = `network#${env}#${scheme}#${host.toLowerCase()}#`;
		const id = itemOf(params);
		const port =
			id.startsWith(prefix) &&
			/^(\d{1,5})#[^#]+$/.exec(id.slice(prefix.length))?.[1];
		if (!port || +port < 1 || +port > 65535 || !environment.length) return null;
		const address =
			host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
		return [`Connect to ${scheme}://${address}:${port}`, ...environment];
	}
	if (
		typeof params.command !== "string" ||
		!params.command ||
		typeof params.cwd !== "string" ||
		!params.cwd
	)
		return null;
	const rules = [
		`Command: ${params.command}`,
		`Directory: ${params.cwd}`,
		...environment,
	];
	if (params.additionalPermissions != null) {
		if (
			typeof params.additionalPermissions !== "object" ||
			Array.isArray(params.additionalPermissions)
		)
			return null;
		rules.push(`Permissions: ${canonicalJson(params.additionalPermissions)}`);
	}
	return rules;
}

// The standard approval card requires both Allow once and Deny. Cancel turn
// and policy changes are distinct decisions that need their own buttons.
function commandChoices(params: Params) {
	if (!Array.isArray(params.availableDecisions)) return null;
	const rules = commandSessionRules(params);
	if (
		offered(params, "accept") &&
		offered(params, "decline") &&
		params.availableDecisions.every(
			(d) =>
				d === "accept" ||
				d === "decline" ||
				(d === "acceptForSession" && rules),
		)
	)
		return null;
	const choices = params.availableDecisions.flatMap((decision, index) => {
		let name: string;
		let kind = "allow_always";
		if (decision === "accept") {
			name = "Allow once";
			kind = "allow_once";
		} else if (decision === "acceptForSession" && rules)
			name = "Allow for session";
		else if (decision === "decline" || decision === "cancel") {
			name = decision === "decline" ? "Decline" : "Cancel turn";
			kind = "reject_once";
		} else if (
			object(decision) &&
			(object(decision.acceptWithExecpolicyAmendment) ||
				object(decision.applyNetworkPolicyAmendment))
		) {
			name = "Change policy";
		} else return [];

		return [
			{
				optionId: String(index),
				name: `${index + 1}. ${name}`,
				kind,
				decision,
			},
		];
	});
	return choices.length ? choices : null;
}

export function codexPrompt(
	method: string,
	params: Record<string, unknown>,
): Omit<ServerPrompt, "sessionId" | "key"> | null {
	const text = (v: unknown) => (typeof v === "string" && v ? v : undefined);
	if (method === APPROVAL) {
		const command = text(params.command);
		const input = {
			...(command ? { command } : {}),
			...(params.kind && params.kind !== "command"
				? { kind: params.kind }
				: {}),
			...(params.environmentId ? { environmentId: params.environmentId } : {}),
			...(params.networkApprovalContext
				? { networkApprovalContext: params.networkApprovalContext }
				: {}),
			...(params.additionalPermissions
				? { additionalPermissions: params.additionalPermissions }
				: {}),
			...(text(params.cwd) ? { cwd: text(params.cwd) } : {}),
			...(text(params.reason) ? { reason: text(params.reason) } : {}),
		};
		const knownKind = ["command", "humanCommand", "writeStdin"].includes(
			String(params.kind ?? "command"),
		);
		const choices = knownKind ? commandChoices(params) : null;
		if (choices) {
			const policyChoices = choices
				.filter((c) => object(c.decision))
				.map((c) => ({ label: c.name, decision: c.decision }));
			const sessionRules = commandSessionRules(params);
			return {
				kind: "select",
				tool: "exec",
				input: {
					...input,
					acpPermissionOptions: choices,
					...(policyChoices.length && { policyChoices }),
					...(sessionRules && { sessionRules }),
				},
				allowOnce: offered(params, "accept"),
				prompt: {
					kind: "select",
					title: "Choose a Codex decision",
					options: choices.map(({ name }) => ({ label: name })),
				},
				sessionRules,
			};
		}
		return {
			kind: "permission",
			tool: "exec",
			input,
			prompt: null,
			sessionRules: commandSessionRules(params),
			...(!offered(params, "accept") || !knownKind ? { readOnly: true } : {}),
		};
	}
	if (method === PATCH)
		return {
			kind: "permission",
			tool: "apply_patch",
			input: {
				...(text(params.reason) ? { reason: text(params.reason) } : {}),
				...(text(params.grantRoot)
					? { grantRoot: text(params.grantRoot) }
					: {}),
			},
			prompt: null,
			sessionRules: text(params.grantRoot)
				? [`Write under ${params.grantRoot}`]
				: null,
		};
	if (method === QUESTION) {
		const prompt = codexQuestions(params.questions);
		return prompt
			? {
					kind: "question",
					tool: "request_user_input",
					input: {},
					prompt,
					sessionRules: null,
				}
			: null;
	}
	if (method === PERMISSIONS) {
		const permissions = grants(params);
		return {
			kind: "permission",
			tool: "request_permissions",
			input: {
				scope: "turn",
				permissions,
				...(params.environmentId
					? { environmentId: params.environmentId }
					: {}),
				...(text(params.cwd) ? { cwd: params.cwd } : {}),
				...(text(params.reason) ? { reason: params.reason } : {}),
			},
			prompt: null,
			sessionRules: permissions ? [canonicalJson(permissions)] : null,
			...(!permissions ? { readOnly: true } : {}),
		};
	}
	if (method === ELICITATION) {
		const form = elicitationForm(params);
		const message = elicitationConfirm(params);
		const title = text(params.serverName) ?? "MCP server";
		const prompt =
			form?.prompt ??
			(message ? { kind: "confirm" as const, title, message } : null);
		return {
			kind: prompt?.kind ?? "question",
			tool: title,
			input: {
				mode: params.mode ?? "form",
				...(message && params.mode === "url" && { url: params.url }),
			},
			prompt,
			sessionRules: null,
			...(!prompt ? { readOnly: true } : {}),
		};
	}
	return null;
}

export function codexResult(
	method: string,
	r: ServerReply,
	params: Record<string, unknown> = {},
): unknown | null {
	if (method === APPROVAL || method === PATCH) {
		if (method === APPROVAL && r.answer?.kind === "select") {
			const value = r.answer.value;
			const selected = commandChoices(params)?.find(
				(choice) => choice.name === value,
			);
			return selected ? { decision: selected.decision } : null;
		}
		if (r.decision === "allow-once" && offered(params, "accept"))
			return { decision: "accept" };
		if (
			method === PATCH &&
			r.decision === "allow-session" &&
			typeof params.grantRoot === "string" &&
			params.grantRoot
		)
			return { decision: "acceptForSession" };
		if (
			r.decision === "allow-session" &&
			method === APPROVAL &&
			commandSessionRules(params)
		)
			return { decision: "acceptForSession" };
		if (r.decision === "deny") {
			if (offered(params, "decline")) return { decision: "decline" };
		}
		return null;
	}
	if (method === PERMISSIONS) {
		if (r.decision === "deny") return { permissions: {}, scope: "turn" };
		const permissions = grants(params);
		if (
			!permissions ||
			(r.decision !== "allow-once" && r.decision !== "allow-session")
		)
			return null;
		return {
			permissions,
			scope: r.decision === "allow-session" ? "session" : "turn",
		};
	}
	if (method === ELICITATION) {
		const decline = { action: "decline", content: null, _meta: null };
		if (r.decision === "deny" || r.answer?.kind === "cancel") return decline;
		if (r.answer?.kind === "confirm" && elicitationConfirm(params))
			return r.answer.confirmed
				? {
						action: "accept",
						content: params.mode === "url" ? null : {},
						_meta: null,
					}
				: decline;
		if (r.answer?.kind !== "question") return null;
		const content = elicitationForm(params)?.answer(r.answer.answers);
		return content ? { action: "accept", content, _meta: null } : null;
	}
	if (method === QUESTION) {
		if (r.answer?.kind === "question")
			return {
				answers: Object.fromEntries(
					Object.entries(r.answer.answers).map(([id, a]) => [
						id,
						{ answers: a },
					]),
				),
			};
		if (r.decision === "deny" || r.answer?.kind === "cancel")
			return { answers: {} };
	}
	return null;
}

export class CodexWatch {
	private link: WatchLink = { at: "down", failedAt: 0 };
	/** The socket of the current link, or null while the link is down. */
	private sock: Socket | null = null;
	private attempt: Promise<boolean> | null = null;
	private gen = 0;
	private nextId = 1;
	private calls = new Map<Id, (msg: Record<string, unknown>) => void>();
	private subscribed = new Set<string>();
	private settings = new Map<string, Settings>();
	private resumeQueue = new Set<string>();
	private requests = new Map<string, Request>();
	private resolved = new Map<string, (confirmed: boolean) => void>();
	private readonly socketPath: () => string;
	private readonly timeoutMs: number;
	private readonly now: () => number;

	constructor(
		opts: {
			socket?: () => string;
			timeoutMs?: number;
			now?: () => number;
		} = {},
	) {
		this.socketPath = opts.socket ?? codexControlSocket;
		this.timeoutMs = opts.timeoutMs ?? 5000;
		this.now = opts.now ?? Date.now;
	}

	get connected(): boolean {
		return this.link.at === "ready";
	}

	sessionSettings(threadId: string) {
		const settings = this.settings.get(threadId);
		return { ...settings, connected: this.connected && settings !== undefined };
	}

	/** Whether a request from this thread still waits for an answer. */
	holds(threadId: string): boolean {
		for (const r of this.requests.values())
			if (r.threadId === threadId) return true;
		return false;
	}

	covers(threadId: string): boolean {
		if (this.subscribed.has(threadId)) return true;
		for (const r of this.requests.values())
			if (r.threadId === threadId) return true;
		return false;
	}

	async sync(threadIds: readonly string[]): Promise<boolean> {
		this.age();
		if (!(await this.connect())) return false;
		const want = new Set(threadIds);
		let loaded: Set<string>;
		try {
			loaded = await loadedThreads((p) => this.call("thread/loaded/list", p));
		} catch {
			return false;
		}
		for (const t of [...this.subscribed])
			if (!want.has(t) || !loaded.has(t)) {
				this.subscribed.delete(t);
				this.dropThread(t);
				if (loaded.has(t))
					await this.call("thread/unsubscribe", { threadId: t }).catch(
						() => {},
					);
			}
		for (const t of this.resumeQueue)
			if (!want.has(t) || !loaded.has(t)) this.resumeQueue.delete(t);
		for (const t of want)
			if (!this.subscribed.has(t) && loaded.has(t)) this.resumeQueue.add(t);
		let resumes = 0;
		for (const t of this.resumeQueue) {
			if (resumes++ >= RESUMES_PER_SYNC) break;
			this.resumeQueue.delete(t);
			this.subscribed.add(t);
			try {
				const snapshot = await this.call("thread/resume", {
					threadId: t,
					excludeTurns: true,
				});
				if (this.subscribed.has(t) && !this.settings.has(t))
					this.settings.set(t, settingsOf(snapshot));
			} catch {
				this.subscribed.delete(t);
				this.dropThread(t);
			}
		}
		return true;
	}

	callIds(threadId: string): Set<string> {
		const out = new Set<string>();
		for (const r of this.requests.values())
			if (r.threadId === threadId && typeof r.params.itemId === "string")
				out.add(r.params.itemId);
		return out;
	}

	prompts(threadId: string): Omit<ServerPrompt, "sessionId">[] {
		const out: Omit<ServerPrompt, "sessionId">[] = [];
		for (const r of this.requests.values()) {
			if (r.threadId !== threadId) continue;
			const p = codexPrompt(r.method, r.params);
			if (!p) continue;
			const data: ReplyData = {
				key: r.key,
				itemId: itemOf(r.params),
				generation: r.gen,
				requestId: r.id,
			};
			out.push({ ...p, key: r.key, data });
		}
		return out;
	}

	async reply(p: ServerPrompt, r: ServerReply): Promise<boolean> {
		const data = p.data as ReplyData | undefined;
		const req = data ? this.requests.get(data.key) : undefined;
		if (
			!req ||
			!data ||
			req.gen !== this.gen ||
			req.gen !== data.generation ||
			req.id !== data.requestId ||
			this.resolved.has(req.key) ||
			!this.connected ||
			itemOf(req.params) !== data.itemId
		)
			return false;
		const current = codexPrompt(req.method, req.params);
		if (
			!current ||
			current.readOnly ||
			req.threadId !== p.sessionId ||
			req.key !== p.key ||
			canonicalJson(p.input) !== canonicalJson(current.input) ||
			canonicalJson(p.prompt) !== canonicalJson(current.prompt)
		)
			return false;
		if (
			r.decision === "allow-session" &&
			(!p.sessionRules ||
				canonicalJson(p.sessionRules) !== canonicalJson(current.sessionRules))
		)
			return false;
		const result = codexResult(req.method, r, req.params);
		if (result === null) return false;
		const done = new Promise<boolean>((resolve) => {
			const timer = setTimeout(() => {
				this.resolved.delete(req.key);
				resolve(false);
			}, RESOLVED_MS);
			timer.unref();
			this.resolved.set(req.key, (confirmed) => {
				clearTimeout(timer);
				resolve(confirmed);
			});
		});
		this.send({ jsonrpc: "2.0", id: req.id, result });
		return done;
	}

	close() {
		if (this.link.at === "dialing") return;
		this.sock?.destroy();
		this.lost();
	}

	private step(event: WatchLinkEvent) {
		const next = nextWatchLink(this.link, event);
		if (next) this.link = next;
		return next !== null;
	}

	private age() {
		for (const [key, r] of this.requests)
			if (r.gen !== this.gen && ++r.misses > MAX_MISSES)
				this.requests.delete(key);
	}

	private dropThread(threadId: string) {
		this.settings.delete(threadId);
		for (const [key, r] of this.requests)
			if (r.threadId === threadId) this.requests.delete(key);
	}

	private connect(): Promise<boolean> {
		if (this.connected) return Promise.resolve(true);
		if (this.attempt) return this.attempt;
		if (!this.step({ type: "dial", now: this.now() }))
			return Promise.resolve(false);
		this.attempt = this.open()
			.catch(() => {
				this.lost();
				return false;
			})
			.finally(() => {
				this.attempt = null;
			});
		return this.attempt;
	}

	private open(): Promise<boolean> {
		return new Promise<boolean>((resolve) => {
			const sock = connect(this.socketPath());
			this.sock = sock;
			sock.unref();
			let buf: Buffer = Buffer.alloc(0);
			let upgraded = false;
			const drop = () => {
				clearTimeout(timer);
				if (this.sock === sock) this.lost();
				resolve(false);
			};
			const timer = setTimeout(() => {
				sock.destroy();
				drop();
			}, this.timeoutMs);
			timer.unref();
			sock.on("error", () => {});
			sock.on("close", drop);
			sock.on("data", (chunk) => {
				buf = Buffer.concat([buf, chunk]);
				if (!upgraded) {
					const end = buf.indexOf("\r\n\r\n");
					if (end < 0) return;
					if (!/^HTTP\/1\.1 101/.test(buf.subarray(0, end).toString())) {
						sock.destroy();
						return;
					}
					if (this.sock !== sock || !this.step({ type: "upgraded" })) return;
					upgraded = true;
					buf = buf.subarray(end + 4);
					this.gen++;
					void this.call("initialize", {
						clientInfo: { name: "pulsar", version: VERSION },
						capabilities: { experimentalApi: true },
					}).then(
						() => {
							if (this.sock !== sock || !this.step({ type: "initialized" }))
								return;
							clearTimeout(timer);
							this.send({ jsonrpc: "2.0", method: "initialized" });
							resolve(true);
						},
						() => sock.destroy(),
					);
				}
				const { texts, rest } = takeFrames(buf);
				buf = rest;
				for (const t of texts) {
					try {
						this.onMessage(JSON.parse(t) as Record<string, unknown>);
					} catch {}
				}
			});
			sock.write(handshake());
		});
	}

	private lost() {
		this.step({ type: "lost", now: this.now() });
		this.sock = null;
		this.subscribed.clear();
		this.settings.clear();
		for (const finish of this.resolved.values()) finish(false);
		this.resolved.clear();
		for (const c of this.calls.values())
			c({ error: { message: "codex app-server closed" } });
		this.calls.clear();
	}

	private onMessage(msg: Record<string, unknown>) {
		const method = typeof msg.method === "string" ? msg.method : null;
		if (method && "id" in msg) {
			const params = (msg.params ?? {}) as Record<string, unknown>;
			const threadId =
				typeof params.threadId === "string" ? params.threadId : null;
			if (!threadId || !this.subscribed.has(threadId)) return;
			if (!codexPrompt(method, params)) return;
			if (typeof msg.id !== "number" && typeof msg.id !== "string") return;
			// Relay IDs keep only the first 64 alphanumeric characters.
			const identity = sha256hex(
				canonicalJson([threadId, method, msg.id, itemOf(params)]),
			);
			const key = `${identity}:${itemOf(params)}`;
			this.requests.set(key, {
				id: msg.id as Id,
				method,
				threadId,
				params,
				key,
				gen: this.gen,
				misses: 0,
			});
			return;
		}
		if (method === "thread/settings/updated" && object(msg.params)) {
			const { threadId, threadSettings } = msg.params;
			if (
				typeof threadId === "string" &&
				this.subscribed.has(threadId) &&
				object(threadSettings)
			)
				this.settings.set(threadId, settingsOf(threadSettings));
			return;
		}
		if (method === "serverRequest/resolved") {
			const p = (msg.params ?? {}) as {
				threadId?: unknown;
				requestId?: unknown;
			};
			for (const [key, r] of this.requests)
				if (
					r.threadId === p.threadId &&
					r.id === p.requestId &&
					r.gen === this.gen
				) {
					this.requests.delete(key);
					this.resolved.get(key)?.(true);
					this.resolved.delete(key);
				}
			return;
		}
		if (!method && "id" in msg) {
			const c = this.calls.get(msg.id as Id);
			this.calls.delete(msg.id as Id);
			c?.(msg);
		}
	}

	private send(o: unknown) {
		this.sock?.write(frame(JSON.stringify(o)));
	}

	private call(method: string, params: unknown): Promise<unknown> {
		if (!this.connected && this.link.at !== "handshaking")
			return Promise.reject(new Error("not connected"));
		const id = `pulsar-${this.nextId++}`;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.calls.delete(id);
				reject(new Error(`${method} timed out`));
			}, this.timeoutMs);
			timer.unref();
			this.calls.set(id, (msg) => {
				clearTimeout(timer);
				const err = msg.error as { message?: string } | undefined;
				if (err) reject(new Error(err.message ?? "error"));
				else resolve(msg.result);
			});
			this.send({ jsonrpc: "2.0", id, method, params });
		});
	}
}

function itemOf(params: Record<string, unknown>): string {
	const v = params.approvalId ?? params.itemId;
	return typeof v === "string" ? v : "";
}
