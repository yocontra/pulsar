import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import {
	AgentApp,
	type AgentContext,
	type ContentBlock,
	PROTOCOL_VERSION,
	type SessionUpdate,
} from "@agentclientprotocol/sdk";
import { dataUrl } from "../transcripts/summary.ts";
import { hash, logFile } from "./acp-child-index.ts";
import type { KimiKapClient } from "./kimi-kap-client.ts";
import { KimiKapControls } from "./kimi-kap-controls.ts";
import { kimiKapQuestion } from "./kimi-kap-questions.ts";
import type { KimiActorReadResult, KimiKapSender } from "./kimi-kap-sender.ts";
import {
	type KapInteraction,
	type KapItem,
	type KapTurn,
	KimiKapSession,
} from "./kimi-kap-session.ts";
import {
	kimiKapVisibleCommand,
	kimiKapVisibleText,
} from "./kimi-kap-visible.ts";
import {
	nextPromptReceipt,
	type PromptReceipt,
	type PromptReceiptEvent,
} from "./kimi-receipt-state.ts";

function kimiKapImages(attachments: unknown): ContentBlock[] {
	if (!Array.isArray(attachments)) return [];
	const images: ContentBlock[] = [];
	for (const a of attachments.slice(0, 32)) {
		if (a?.kind !== "image" || typeof a.url !== "string") continue;
		const info = dataUrl(a.url);
		if (info && info.mediaType === a.media_type)
			images.push({
				type: "image",
				mimeType: info.mediaType,
				data: a.url.slice(info.start),
			});
	}
	return images;
}

function visibleInput(input: unknown) {
	if (
		!input ||
		typeof input !== "object" ||
		!("command" in input) ||
		typeof input.command !== "string"
	)
		return input;
	return { ...input, command: kimiKapVisibleCommand(input.command) };
}

type Receipt = {
	done(turn: KapTurn, prior?: KapTurn, terminal?: KapTurn): void;
	fail(e: unknown): void;

	agent: string;
};

/** Whether a prompt for `expected` landed in it, or in its direct continuation. */
const inExpectedTurn = (expected: string, turn: KapTurn, prior?: KapTurn) =>
	expected === turn.turn_id ||
	(prior?.turn_id === expected &&
		prior.continuation === "turn" &&
		turn.ordinal === prior.ordinal + 1);

type KapTransport = Pick<KimiKapClient, "request" | "closed">;
type State = {
	previous: Map<string, string>;
	status?: string;
	idle: boolean;
	/** The turn ended, but its background work can start a new turn. */
	background?: boolean;
};
const POLL_MS = 180;
const BACKGROUND_POLL_MS = 1500;
const MAX_POLL_FAILURES = 5;
const MAX_CHILDREN = 200;

export class KimiKapAgent {
	readonly app: AgentApp;
	sender?: KimiKapSender;
	onRootIdle?: () => void;
	private readonly controls: KimiKapControls;
	private peer?: AgentContext;
	private session?: KimiKapSession;
	private readonly abort = new AbortController();
	private readonly receipts = new Map<string, Receipt>();
	private readonly states = new Map<string, State>();
	private readonly pending = new Set<string>();
	private running?: Promise<void>;
	private refreshRequested = false;
	private idleIndex = 0;
	private stopped = false;
	private pauseEnd?: () => void;

	readonly client: KapTransport;
	private readonly cwd: string;
	private readonly recordOwner?: (id: string) => Promise<void>;
	constructor(
		client: KapTransport,
		cwd: string,
		recordOwner?: (id: string) => Promise<void>,
	) {
		this.recordOwner = recordOwner;
		this.client = client;
		this.controls = new KimiKapControls(client);
		this.cwd = cwd;
		this.app = new AgentApp()
			.onConnect(({ client }) => {
				this.peer = client;
			})
			.onRequest("initialize", () => ({
				protocolVersion: PROTOCOL_VERSION,
				agentInfo: { name: "Pulsar Kimi KAP", version: "1.0.0" },
				agentCapabilities: {
					loadSession: true,
					promptCapabilities: { image: true },
					sessionCapabilities: { resume: {} },
				},
			}))
			.onRequest("session/new", async () => this.open())
			.onRequest("session/load", async ({ params }) =>
				this.open(params.sessionId, true),
			)
			.onRequest("session/resume", async ({ params }) =>
				this.open(params.sessionId),
			)
			.onRequest("session/set_config_option", async ({ params }) => {
				if (!("value" in params) || typeof params.value !== "string")
					throw new Error("Invalid Kimi choice");
				return this.controls.set(
					this.session!.id,
					this.native(params.sessionId),
					params.configId,
					params.value,
				);
			})
			.onRequest("session/prompt", async ({ params }) => ({
				stopReason: await this.prompt(params.sessionId, params.prompt),
			}))
			.onNotification("session/cancel", async ({ params }) => {
				const agent = this.native(params.sessionId);
				await this.session!.cancel(agent);
			})
			.onRequest(
				"_session/steering",
				(p: unknown) => p as { sessionId: string; prompt: ContentBlock[] },
				async ({ params }) => {
					const a = this.native(params.sessionId);
					const active = (await this.session!.turns(a)).turns.findLast(
						(t) => t.status === "running",
					);
					if (!active)
						return { outcome: "promptRequired", reason: "noRunningTurn" };
					await this.submit(a, params.prompt, active.turn_id);
					return { outcome: "injected" };
				},
			);
		void client.closed.then(() => this.close());
	}

	private async open(id?: string, replay = false) {
		if (this.session) throw new Error("Kimi session already open");
		this.session = await KimiKapSession.open(this.client, this.cwd, id);
		if (!id) await this.recordOwner?.(this.session.id);
		if (id) {
			await this.restoreHistory(replay);
			await this.refresh(true);
		}
		const state = await this.controls.catalog(this.session.id, "main");
		await this.notify("main", {
			sessionUpdate: "available_commands_update",
			availableCommands: state.availableCommands,
		});
		return { sessionId: this.session.id, configOptions: state.configOptions };
	}

	private async restoreHistory(replay: boolean) {
		const session = this.session!;
		const agents = ["main"];
		for (let i = 0; i < agents.length && i <= MAX_CHILDREN; i++) {
			const agent = agents[i]!,
				cursors: Array<number | undefined> = [];
			let before: number | undefined;
			for (;;) {
				const page = await session.turns(agent, before, this.abort.signal);
				cursors.push(before);
				if (!page.has_more) break;
				const first = page.turns.at(0)?.ordinal;
				if (first === undefined || (before !== undefined && first >= before))
					throw new Error("Kimi returned invalid history pagination");
				before = first;
			}
			const parent = session.parent(agent);
			const missingChild =
				parent &&
				(await stat(
					logFile("kimi", session.id, hash(this.address(agent))),
				).then(
					(info) => info.isFile() && info.size === 0,
					(error: NodeJS.ErrnoException) => error.code === "ENOENT",
				));
			if (parent) {
				await this.notify(parent, {
					sessionUpdate: "subagent_update",
					sessionId: this.address(agent),
					title: session.title(agent) ?? agent,
					cwd: this.cwd,
				});
			}
			if ((replay && agent === "main") || missingChild) {
				const state: State = { idle: true, previous: new Map() };
				for (const cursor of cursors.reverse()) {
					const page = await session.turns(agent, cursor, this.abort.signal);
					for (const turn of page.turns)
						for (const item of turn.items)
							await this.item(agent, item, state, undefined, false);
					state.previous.clear();
				}
			}
			this.pushChildAgents(session, agent, agents);
		}
	}

	private pushChildAgents(
		session: NonNullable<KimiKapAgent["session"]>,
		parent: string,
		agents: string[],
	) {
		for (const [child, p] of session.entries())
			if (
				p === parent &&
				!agents.includes(child) &&
				agents.length <= MAX_CHILDREN
			)
				agents.push(child);
	}

	private sendCommandOutput(agent: string, text: string) {
		return this.notify(agent, {
			sessionUpdate: "agent_message_chunk",
			content: { type: "text", text },
		});
	}

	private address(agent: string) {
		return agent === "main"
			? this.session!.id
			: `${this.session!.id}/agents/${agent}`;
	}
	private native(id: string) {
		const session = this.session;
		if (!session) throw new Error("Kimi session unavailable");
		if (id === session.id) return "main";
		const prefix = `${session.id}/agents/`;
		const agent = id.slice(prefix.length);
		if (!id.startsWith(prefix) || !session.owns(agent))
			throw new Error("Unknown Kimi child");
		return agent;
	}
	private notify(agent: string, update: SessionUpdate) {
		return this.peer!.notify("session/update", {
			sessionId: this.address(agent),
			update,
		});
	}

	async prompt(id: string, content: ContentBlock[], confirmed?: () => void) {
		const agent = this.native(id);
		const first = content[0];
		const command =
			content.length === 1 &&
			first?.type === "text" &&
			first.text.startsWith("/")
				? await this.controls.command(this.session!.id, agent, first.text)
				: null;
		if (command?.kind === "output") {
			await this.sendCommandOutput(agent, command.text);
			return "end_turn" as const;
		}
		const turn = await this.submit(
			agent,
			content,
			undefined,
			confirmed,
			command?.kind === "skill" ? [command.skill] : undefined,
		);
		if (turn.outcome === "failed") throw new Error("Kimi turn failed");
		return turn.outcome === "interrupted"
			? ("cancelled" as const)
			: ("end_turn" as const);
	}

	async child(
		id: string,
		content: ContentBlock[],
		urgent: boolean,
		confirmed: () => void,
	) {
		const agent = this.native(id);
		if (agent === "main") throw new Error("A child address is required");
		const active = (await this.session!.turns(agent)).turns.findLast(
			(t) => t.status === "running",
		);
		if (active && !urgent) return "busy";
		const turn = await this.submit(agent, content, active?.turn_id, confirmed);
		return turn.outcome === "interrupted" ? "cancelled" : "received";
	}

	async childCommand(id: string, line?: string) {
		const agent = this.native(id),
			root = this.session!.id;
		if (agent === "main") return { result: "unsupported" };
		const catalog = await this.controls.catalog(root, agent);
		if (line === undefined)
			return {
				result: "ok",
				commands: catalog.availableCommands.map((c) => ({
					name: c.name,
					description: c.description,
				})),
				runnable: true,
			};
		if (!catalog.availableCommands.some((c) => line === `/${c.name}`))
			return { result: "unsupported" };
		const result = await this.controls.command(root, agent, line);
		if (result?.kind !== "output") return { result: "unsupported" };
		await this.sendCommandOutput(agent, result.text);
		return { result: "ok" };
	}

	async stopChild(id: string) {
		const agent = this.native(id);
		if (agent === "main") return "unsupported" as const;
		const session = this.session!;
		const target = await session.cancel(agent);
		if (!target) return "not-running" as const;
		const deadline = AbortSignal.any([
			this.abort.signal,
			AbortSignal.timeout(1500),
		]);
		try {
			while (!deadline.aborted) {
				const turn = (
					await session.turns(agent, undefined, deadline)
				).turns.find((t) => t.turn_id === target);
				if (turn?.status === "ended")
					return turn.outcome === "interrupted"
						? ("interrupted" as const)
						: ("not-running" as const);
				await delay(100, undefined, { signal: deadline });
			}
		} catch {}
		return "pending" as const;
	}

	private async submit(
		agent: string,
		content: ContentBlock[],
		expectedTurn?: string,
		confirmed?: () => void,
		skills?: Array<{ name: string; args?: string }>,
		resultId?: string,
		nextRead?: KimiActorReadResult["next"],
	) {
		if (this.stopped || this.receipts.size >= 64)
			throw new Error("Kimi delivery unavailable");
		const session = this.session!;
		const promptId = resultId ?? randomUUID();
		const prepared =
			(await this.sender?.prepare(
				session.id,
				agent,
				promptId,
				content,
				!!resultId,
				nextRead,
			)) ?? content;
		const id = await session.submit(agent, prepared, {
			promptId,
			steer: !!expectedTurn,
			skills,
		});
		if (this.stopped) throw new Error("Kimi owner closed");
		return new Promise<KapTurn>((resolve, reject) => {
			let state: PromptReceipt = { at: "submitted", steer: !!expectedTurn };
			/** Returns the new state, or null when nothing changed. */
			const step = (event: PromptReceiptEvent) => {
				const next = nextPromptReceipt(state, event);
				if (!next) return null;
				state = next;
				clearTimeout(timeout);
				if (next.at !== "placed") this.receipts.delete(id);
				return next.at;
			};
			const timeout = setTimeout(() => {
				if (step({ type: "expired" }))
					reject(new Error("Kimi did not confirm prompt placement"));
			}, 30000);
			timeout.unref();
			this.receipts.set(id, {
				agent,

				fail: (error) => {
					if (step({ type: "failed" })) reject(error);
				},
				done: (turn, prior, terminal) => {
					const first = state.at === "submitted";
					const at = step({
						type: "seen",
						sameTurn:
							!expectedTurn || inExpectedTurn(expectedTurn, turn, prior),
						ended: !!terminal,
					});
					if (at === "misplaced")
						reject(new Error("Kimi did not confirm delivery in the same turn"));
					else if (at) {
						if (first) confirmed?.();
						if (at === "completed") resolve(terminal ?? turn);
					}
				},
			});
			this.wake();
		});
	}
	private async returnRead(result: KimiActorReadResult) {
		if (
			!this.session?.owns(result.agent) ||
			!/^pulsar-kap-read-[a-f0-9]{32}$/.test(result.resultId)
		)
			throw new Error("Unknown Kimi read recipient");
		const page = await this.session.turns(
			result.agent,
			undefined,
			this.abort.signal,
		);
		const active = page.turns.findLast((turn) => turn.status === "running");
		await this.submit(
			result.agent,
			[{ type: "text", text: result.text }],
			active?.turn_id,
			undefined,
			undefined,
			result.resultId,
			result.next,
		);
	}

	private wake() {
		if (this.running) {
			this.refreshRequested = true;
			this.pauseEnd?.();
			return;
		}
		this.running = this.observe()
			.catch((error) => this.failReceipts(error))
			.finally(() => {
				this.running = undefined;
				if (this.refreshRequested && !this.stopped) {
					this.refreshRequested = false;
					this.wake();
				}
			});
	}
	private failReceipts(error: unknown) {
		for (const receipt of this.receipts.values()) receipt.fail(error);
		this.receipts.clear();
	}
	/** Waits, but a new prompt ends the wait. */
	private async pause(ms: number) {
		const early = new AbortController();
		this.pauseEnd = () => early.abort();
		await delay(ms, undefined, {
			signal: AbortSignal.any([this.abort.signal, early.signal]),
		}).catch(() => {});
		this.pauseEnd = undefined;
		this.abort.signal.throwIfAborted();
	}
	private async observe() {
		let failures = 0;
		do {
			this.refreshRequested = false;
			try {
				await this.refresh(false);
				failures = 0;
			} catch (error) {
				this.abort.signal.throwIfAborted();
				// The turn can still run in Kimi, so do not stop here.
				if (++failures >= MAX_POLL_FAILURES) this.failReceipts(error);
				await this.pause(Math.min(POLL_MS * 2 ** failures, 10_000));
				continue;
			}
			const states = [...this.states.values()];
			if (this.receipts.size || states.some((s) => !s.idle))
				await delay(POLL_MS, undefined, { signal: this.abort.signal });
			else if (states.some((s) => s.background))
				await this.pause(BACKGROUND_POLL_MS);
			else break;
		} while (!this.stopped);
	}
	private async refresh(baseline: boolean) {
		const session = this.session!;
		const agents = [
			"main",
			...Array.from(session.entries(), ([key]) => key).slice(0, MAX_CHILDREN),
		];
		const verify = new Set(
			Array.from(this.receipts.values(), (receipt) => receipt.agent),
		);
		if (agents.length > 1)
			verify.add(agents[1 + (this.idleIndex++ % (agents.length - 1))]!);
		for (let i = 0; i < agents.length && i <= MAX_CHILDREN; i++) {
			const agent = agents[i]!;
			if (
				!baseline &&
				agent !== "main" &&
				this.states.get(agent)?.idle &&
				!this.states.get(agent)?.background &&
				!verify.has(agent)
			)
				continue;
			const state = this.states.get(agent) ?? {
				previous: new Map<string, string>(),
				idle: false,
			};
			this.states.set(agent, state);
			const { turns } = await session.turns(
				agent,
				undefined,
				this.abort.signal,
			);
			for (const turn of turns)
				for (const item of turn.items) {
					if (
						item.agent_refs &&
						(state.previous.get(item.item_id) !== item.status ||
							item.status !== "ended")
					)
						for (const ref of item.agent_refs)
							if (ref.role === "child") verify.add(ref.agent_id);
				}
			const current = turns.at(-1);
			state.idle =
				current?.status !== "running" && current?.continuation !== "turn";
			state.background = current?.continuation === "background";
			this.pushChildAgents(session, agent, agents);
			if (agent !== "main") {
				const parent = session.parent(agent)!;
				const status = state.idle ? "idle" : "running";
				if (state.status !== status) {
					await this.notify(parent, {
						sessionUpdate: "subagent_update",
						sessionId: this.address(agent),
						title: session.title(agent) ?? agent,
						cwd: this.cwd,
						state: { state: status },
						capabilities: { cancel: {} },
					});
					if (state.status === undefined) {
						const catalog = await this.controls.catalog(session.id, agent);
						await this.notify(agent, {
							sessionUpdate: "available_commands_update",
							availableCommands: catalog.availableCommands,
						});
					}
					state.status = status;
				}
			}
			const keep = new Set<string>();
			for (const turn of turns) {
				for (const item of turn.items) {
					keep.add(item.item_id);
					const prev = state.previous.get(item.item_id);
					await this.item(agent, item, state, prev, baseline);
				}
			}
			for (const [i, turn] of turns.entries()) {
				if (!baseline && this.sender) {
					const reads = await this.sender
						.observe(session.id, agent, turn)
						.catch(() => {
							console.error("Kimi actor request was not confirmed");
							return [];
						});
					for (const read of reads) {
						if (read.agent !== agent) continue;
						void this.returnRead(read).catch(() =>
							console.error("Kimi did not confirm a private read result"),
						);
					}
				}
				for (const item of turn.items) {
					for (const id of item.prompt_ids ?? []) {
						const receipt = this.receipts.get(id);
						if (receipt?.agent !== agent) continue;
						let last = turn;
						for (
							let j = i + 1;
							last.continuation === "turn" && j < turns.length;
							j++
						) {
							const next = turns[j]!;
							if (next.ordinal !== last.ordinal + 1) break;
							last = next;
						}
						const terminal =
							last.status === "ended" && last.continuation !== "turn"
								? last
								: undefined;
						receipt.done(turn, turns[i - 1], terminal);
					}
				}
			}
			if (agent === "main" && state.idle && !baseline) this.onRootIdle?.();
			for (const k of state.previous.keys())
				if (!keep.has(k)) state.previous.delete(k);
		}
		for (const req of await session.interactions(this.abort.signal)) {
			if (this.pending.has(req.interaction_id) || this.pending.size >= 16)
				continue;
			this.pending.add(req.interaction_id);
			void this.permission(req)
				.catch(() => {})
				.finally(() => this.pending.delete(req.interaction_id));
		}
	}

	private async item(
		agent: string,
		item: KapItem,
		state: State,
		prev: string | undefined,
		baseline: boolean,
	) {
		const id = item.item_id;
		if (
			item.type === "assistant_message" ||
			item.type === "reasoning" ||
			item.type === "user_message"
		) {
			const text =
				item.type === "user_message"
					? kimiKapVisibleText(item.text ?? "")
					: (item.text ?? "");
			const length = Number(prev ?? 0);
			if (!baseline && text.length > length)
				await this.notify(agent, {
					sessionUpdate:
						item.type === "assistant_message"
							? "agent_message_chunk"
							: item.type === "reasoning"
								? "agent_thought_chunk"
								: "user_message_chunk",
					messageId: id,
					content: { type: "text", text: text.slice(length) },
				});
			if (!baseline && prev === undefined && item.type === "user_message")
				for (const content of kimiKapImages(item.attachments)) {
					await this.notify(agent, {
						sessionUpdate: "user_message_chunk",
						messageId: id,
						content,
					});
				}
			state.previous.set(id, String(text.length));
		} else if (item.type === "tool_call") {
			if (!baseline && prev === undefined)
				await this.notify(agent, {
					sessionUpdate: "tool_call",
					toolCallId: id,
					title: item.name ?? "Kimi tool",
					rawInput:
						item.name === "Bash" ? visibleInput(item.input) : item.input,
					status: "in_progress",
				});
			if (!baseline && item.status === "ended" && prev !== "ended")
				await this.notify(agent, {
					sessionUpdate: "tool_call_update",
					toolCallId: id,
					status: item.error === undefined ? "completed" : "failed",
					rawOutput: item.error ?? item.output,
				});
			state.previous.set(id, item.status ?? "running");
		}
	}

	private async permission(req: KapInteraction) {
		const session = this.session!;
		if (req.kind === "question") {
			const answer = await kimiKapQuestion(
				req.request,
				this.address(req.agent_id),
				this.peer!,
				this.abort.signal,
			);
			if (!this.stopped) await session.answer(req, answer);
			return;
		}
		if (req.kind !== "approval") return;
		const result = await this.peer!.request(
			"session/request_permission",
			{
				sessionId: this.address(req.agent_id),
				toolCall: {
					toolCallId: req.interaction_id,
					title: req.request.tool_name ?? "Kimi tool",
					rawInput: visibleInput(req.request.tool_input_display) ?? {
						action: req.request.action,
					},
				},
				options: [
					{ kind: "allow_once", optionId: "allow", name: "Allow once" },
					{ kind: "reject_once", optionId: "deny", name: "Deny" },
				],
			},
			{ cancellationSignal: this.abort.signal, stopWaitingOnCancel: true },
		);
		await session.answer(req, {
			decision:
				result.outcome.outcome === "selected" &&
				result.outcome.optionId === "allow"
					? "approved"
					: "rejected",
		});
	}

	close() {
		this.stopped = true;
		this.abort.abort();
		for (const p of this.receipts.values())
			p.fail(new Error("Kimi owner closed"));
		this.receipts.clear();
	}
}
