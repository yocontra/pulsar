import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { ContentBlock } from "@agentclientprotocol/sdk";
import { readFrames, writeFrame } from "../rpc.ts";
import type { Priority } from "../types.ts";
import {
	KAP_READ_CURSOR,
	KAP_STAGED,
	kapSendSocket,
} from "./kimi-kap-send-cli.ts";
import { kimiKapSendHint } from "./kimi-kap-visible.ts";
import { KIMI_CHILD, KIMI_SESSION } from "./kimi-state.ts";
import { type IpcServerHandle, listenIpcServer } from "./shared.ts";

interface KimiSendTurn {
	items: {
		type: string;
		name?: string;
		status?: string;
		outcome?: string;
		input?: unknown;
		output?: unknown;
		prompt_ids?: string[];
	}[];
}
type ActorCommand =
	| {
			kind?: undefined;
			to: string;
			body: string;
			priority?: Priority;
			expectReply?: boolean;
	  }
	| { kind: "list"; after?: string }
	| { kind: "inbox"; after?: string }
	| { kind: "reply"; messageId: string; body: string };
export type KimiSendConfirmation = ActorCommand & {
	rootId: string;
	agent: string;
	ticket: string;
};
type ReadKind = "list" | "inbox";
export interface KimiReadPage {
	kind: ReadKind;
	after: string;
}
export interface KimiActorReadResult {
	agent: string;
	text: string;
	resultId: string;
	next?: KimiReadPage;
}
interface Ticket {
	rootId: string;
	agent: string;
	prompt: string;
	expires: number;
	sendOnly: boolean;
	next?: KimiReadPage;
	attempts: Map<string, ActorCommand>;
}
const nonce = () => randomBytes(16).toString("hex");
const quote = (arg: string) => `'${arg.replaceAll("'", "'\\''")}'`;
const safeWord = /^[a-zA-Z0-9._+@:/-]+$/;
function validBody(body: unknown): body is string {
	return (
		typeof body === "string" &&
		body.length <= 8192 &&
		!body.includes("\0") &&
		body.trim().length > 0
	);
}
function actionLabel(command: ActorCommand) {
	if (command.kind === "reply") return "Reply";
	return command.kind ? "Read" : "Send";
}

/** The command must consist solely of the helper and its literal arguments. */
function commandMatches(
	command: unknown,
	ticket: string,
	attempt: ActorCommand,
) {
	if (typeof command !== "string") return false;
	if (attempt.kind === "list" || attempt.kind === "inbox")
		return (
			command ===
			`pulsar agent-${attempt.kind} ${ticket}${attempt.after ? ` --after ${attempt.after}` : ""}`
		);
	const recipient = attempt.kind === "reply" ? attempt.messageId : attempt.to;
	const { body } = attempt;
	let prefixes: string[];
	if (attempt.kind === "reply") prefixes = [`reply --actor-ticket ${ticket}`];
	else {
		const priorities = attempt.priority
			? [
					`--priority ${attempt.priority}`,
					`--priority=${attempt.priority}`,
					`-p ${attempt.priority}`,
				]
			: [""];
		prefixes = priorities.flatMap((priority) => {
			const flags = [
				priority,
				attempt.expectReply ? "--expect-reply" : "",
			].filter(Boolean);
			const prefix = `send --actor-ticket ${ticket}`;
			if (flags.length === 0) return [prefix, `agent-send ${ticket}`];
			return [...new Set([flags.join(" "), flags.reverse().join(" ")])].map(
				(f) => `${prefix} ${f}`,
			);
		});
	}
	const words = (value: string) =>
		safeWord.test(value) ? [value, quote(value)] : [quote(value)];
	return words(recipient).some((a) =>
		words(body).some((b) =>
			prefixes.some((prefix) => command === `pulsar ${prefix} ${a} ${b}`),
		),
	);
}

export class KimiKapSender {
	private readonly commit: (request: KimiSendConfirmation) => Promise<unknown>;
	private readonly tickets = new Map<string, Ticket>();
	private ipc?: IpcServerHandle;
	private opening?: Promise<string>;
	private directory?: string;
	private closed = false;
	constructor(commit: (request: KimiSendConfirmation) => Promise<unknown>) {
		this.commit = commit;
	}
	private async listen() {
		const directory = await mkdtemp(join(tmpdir(), "pks-"));
		this.directory = directory;
		if (this.closed) throw new Error("Kimi session closed");
		const instance = basename(directory).slice(4);
		this.ipc = await listenIpcServer(
			kapSendSocket(instance),
			(socket) => {
				let used = false;
				readFrames(socket, (frame) => {
					if (used) return;
					used = true;
					if (!("method" in frame) || frame.method !== "prepare") {
						socket.destroy();
						return;
					}
					const result = this.stage(frame.params);
					writeFrame(
						socket,
						result
							? { id: frame.id, result }
							: {
									id: frame.id,
									error: { code: "unavailable", message: "Ticket unavailable" },
								},
					);
					socket.end();
				});
			},
			{ maxConnections: 8, timeoutMs: 2000 },
		);
		return instance;
	}
	async prepare(
		rootId: string,
		agent: string,
		promptId: string,
		content: ContentBlock[],
		sendOnly = false,
		next?: KimiReadPage,
	): Promise<ContentBlock[]> {
		if (
			this.closed ||
			!KIMI_SESSION.test(rootId) ||
			(agent !== "main" && !KIMI_CHILD.test(agent))
		)
			return content;
		for (const [key, t] of this.tickets)
			if (t.expires <= Date.now()) this.tickets.delete(key);
		if (this.tickets.size >= 128) return content;
		this.opening ??= this.listen();
		const instance = await this.opening.catch(() => undefined);
		if (!instance || this.closed || this.tickets.size >= 128) return content;
		const id = `${instance}.${nonce()}`;
		this.tickets.set(id, {
			rootId,
			agent,
			prompt: promptId,
			expires: Date.now() + 5 * 60_000,
			sendOnly,
			next,
			attempts: new Map(),
		});
		return [
			...content,
			{
				type: "text",
				text: kimiKapSendHint(id, sendOnly, next),
			},
		];
	}
	private stage(input: unknown) {
		if (!input || typeof input !== "object" || this.closed) return;
		const { ticket, to, body, kind, messageId, priority, expectReply, after } =
			input as Record<string, unknown>;
		if (typeof ticket !== "string") return;
		if (
			after !== undefined &&
			((kind !== "list" && kind !== "inbox") ||
				typeof after !== "string" ||
				!KAP_READ_CURSOR.test(after))
		)
			return;
		if (
			kind !== undefined &&
			(priority !== undefined || expectReply !== undefined)
		)
			return;
		if (
			priority !== undefined &&
			priority !== "normal" &&
			priority !== "urgent" &&
			priority !== "fyi"
		)
			return;
		if (expectReply !== undefined && expectReply !== true) return;
		let attempt: ActorCommand;
		if (
			(kind === "list" || kind === "inbox") &&
			to === undefined &&
			body === undefined &&
			messageId === undefined
		)
			attempt = { kind, ...(typeof after === "string" && { after }) };
		else if (
			kind === "reply" &&
			to === undefined &&
			typeof messageId === "string" &&
			/^m_[a-zA-Z0-9_-]{1,120}$/.test(messageId) &&
			validBody(body)
		)
			attempt = { kind, messageId, body };
		else if (
			kind === undefined &&
			messageId === undefined &&
			typeof to === "string" &&
			safeWord.test(to) &&
			to.includes(":") &&
			to.length <= 512 &&
			validBody(body)
		)
			attempt = {
				to,
				body,
				...(priority && { priority }),
				...(expectReply && { expectReply }),
			};
		else return;
		const t = this.tickets.get(ticket);
		if (
			!t ||
			t.expires <= Date.now() ||
			t.attempts.size >= 8 ||
			(t.sendOnly &&
				(attempt.kind === "list" || attempt.kind === "inbox") &&
				(attempt.kind !== t.next?.kind || attempt.after !== t.next.after))
		)
			return;
		const receipt = nonce();
		t.attempts.set(receipt, attempt);
		return `Pulsar ${actionLabel(attempt)} pending: ${receipt}`;
	}
	async observe(
		rootId: string,
		agent: string,
		turn: KimiSendTurn,
	): Promise<KimiActorReadResult[]> {
		const results: KimiActorReadResult[] = [];
		for (const [key, t] of this.tickets) {
			if (t.expires <= Date.now()) {
				this.tickets.delete(key);
				continue;
			}
			if (t.rootId !== rootId || t.agent !== agent || !t.attempts.size)
				continue;
			let inPrompt = false;
			for (const item of turn.items) {
				if (item.type === "user_message") {
					inPrompt = item.prompt_ids?.includes(t.prompt) === true;
					continue;
				}
				if (
					!inPrompt ||
					item.type !== "tool_call" ||
					item.name !== "Bash" ||
					item.status !== "ended" ||
					item.outcome !== "completed" ||
					typeof item.output !== "string" ||
					item.output.length > 90
				)
					continue;
				const receipt = KAP_STAGED.exec(item.output.trimEnd())?.[1];
				const attempt = receipt ? t.attempts.get(receipt) : undefined;
				if (
					!receipt ||
					!attempt ||
					item.output.trimEnd() !==
						`Pulsar ${actionLabel(attempt)} pending: ${receipt}` ||
					!commandMatches(
						(item.input as { command?: unknown } | null)?.command,
						key,
						attempt,
					)
				)
					continue;
				// Consume before the first await. A racing refresh or replay cannot send twice.
				this.tickets.delete(key);
				const result = await this.commit({
					rootId,
					agent,
					ticket: key,
					...attempt,
				});
				if (
					(attempt.kind === "list" || attempt.kind === "inbox") &&
					result &&
					typeof result === "object" &&
					"text" in result &&
					typeof result.text === "string" &&
					result.text.length <= 8192
				) {
					const next =
						"next" in result &&
						typeof result.next === "string" &&
						KAP_READ_CURSOR.test(result.next) &&
						result.next !== attempt.after
							? { kind: attempt.kind, after: result.next }
							: undefined;
					results.push({
						agent,
						text: result.text,
						resultId: `pulsar-kap-read-${receipt}`,
						...(next && { next }),
					});
				}
				break;
			}
		}
		return results;
	}
	async close() {
		this.closed = true;
		this.tickets.clear();
		await this.opening?.catch(() => {});
		await this.ipc?.close();
		if (this.directory)
			await rm(this.directory, { recursive: true, force: true });
	}
}
