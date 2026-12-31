import { randomUUID } from "node:crypto";
import type {
	ClientConnection,
	ContentBlock,
	InitializeResponse,
} from "@agentclientprotocol/sdk";
import type { DaemonClient } from "../client.ts";
import type { UploadedImage } from "../upload-images.ts";
import type { AcpTurnStop } from "./acp-children.ts";
import { diracTaskJournal, diracWhisperReceipt } from "./acp-dirac-steering.ts";
import type { PiAcpSteering } from "./acp-pi-steering.ts";
import { QwenSteeringInput } from "./acp-qwen-steering.ts";
import {
	VIBE_STEER_CAPABILITY,
	VIBE_STEER_METHOD,
} from "./acp-vibe-steering.ts";
import type { VibeAcpUsage } from "./acp-vibe-usage.ts";

const SETUP_TIMEOUT_MS = 30_000;

export interface AcpSteerPrompt {
	text: string;
	images?: UploadedImage[];
	verifiedImages?: ContentBlock[];
	providerText?: string;
	messageId?: string;
	command?: true;
	urgent?: true;
}

export interface AcpSteerTurn {
	prompt?: AcpSteerPrompt;
	promptRecorded?: true;
	providerPromptInFlight?: boolean;
	/** The first prompt ended, but the prompt that steered it still runs. */
	steeredPromptInFlight?: boolean;
	stop?: AcpTurnStop;
	gooseRunId?: string;
	cancelled: boolean;
	block?: {
		id: string;
		messageId?: string | null;
		kind: "text" | "thinking" | "user";
		text: string;
		lastWrite: number;
		written: number;
	};
}

export interface DiracInput {
	turn: AcpSteerTurn;
	prompt: AcpSteerPrompt;
	sent: Map<string, "injected" | "later">;
	checks: number;
	journal: string;
	deadline?: ReturnType<typeof setTimeout>;
	timer?: ReturnType<typeof setTimeout>;
	checking?: Promise<void>;
}

export interface AcpSteerHost {
	connection?: ClientConnection;
	sessionId?: string;
	queue: AcpSteerPrompt[];
	received: Set<string>;
	turn?: AcpSteerTurn;
	stopping: boolean;
	options: {
		harness: string;
		sessionId?: string;
		cwd: string;
		env?: Readonly<Record<string, string>>;
	};
	steeringProtocol?: AcpSteeringProtocol;
	kiroSteering?: import("./kiro-steering.ts").KiroSteering;
	diracInput?: DiracInput;
	qwenInput?: {
		item: QwenSteeringInput;
		prompt: AcpSteerPrompt;
		turn: AcpSteerTurn;
	};
	qwenSteering: boolean;
	daemon: DaemonClient;
	vibeUsage?: VibeAcpUsage;
	preparePrompt(prompt: AcpSteerPrompt): Promise<ContentBlock[]>;
	recordTurnPrompt(turn: AcpSteerTurn): void;
	writeBlock(turn: AcpSteerTurn): void;
	recordPrompt(prompt: AcpSteerPrompt): void;
	recordSteeredPrompt(owner: AcpSteerTurn, prompt: AcpSteerPrompt): void;
	receipt(
		messageId: string,
		ok: boolean,
		detail?: string,
		steered?: boolean,
		rejected?: boolean,
	): void;
	saveReceipt(
		messageId: string,
		update: {
			method: "ack" | "nack" | "msg.nack" | "acp.pi.steer" | "acp.steer";
			params: unknown;
		},
	): void;
	unconfirmedHandoff(messageId: string, reason: string): void;
	refreshCapabilities(): void;
	drainQueue(): void;
}

export function versionAtLeast(actual: string | undefined, minimum: number[]) {
	const parts = actual
		?.match(/^(\d+)\.(\d+)\.(\d+)$/)
		?.slice(1)
		.map(Number);
	if (!parts) return false;
	const diff = parts.findIndex((part, i) => part !== minimum[i]);
	return diff === -1 || parts[diff]! > minimum[diff]!;
}

export type AcpSteeringProtocol =
	| "host-owned"
	| "omp"
	| "goose"
	| "vibe"
	| "kiro";

const HOST_OWNED_MIN: Record<string, number[]> = {
	"@agentclientprotocol/codex-acp": [2, 12, 0],
	"@agentclientprotocol/claude-agent-acp": [0, 110, 0],
	OpenCode: [2, 3, 0],
};

export function acpSteeringProtocol(
	initialized: InitializeResponse,
): AcpSteeringProtocol | undefined {
	const info = initialized.agentInfo;
	if (
		info?.name === "@mistralai/mistral-vibe" &&
		info.version === "3.1.5" &&
		initialized._meta?.[VIBE_STEER_CAPABILITY] === true
	)
		return "vibe";
	if (info?.name === "goose" && versionAtLeast(info.version, [1, 61, 1]))
		return "goose";
	const steering = initialized._meta?.steering as
		| { supported?: unknown }
		| undefined;
	if (steering?.supported !== true) return undefined;
	if (info?.name === "omp" && versionAtLeast(info.version, [19, 1, 1]))
		return "omp";
	const min = info?.name ? HOST_OWNED_MIN[info.name] : undefined;
	return min && versionAtLeast(info?.version, min) ? "host-owned" : undefined;
}

export function refusedPrompt(error: unknown, sessionId: string) {
	if (!error || typeof error !== "object") return false;
	const { code, data } = error as {
		code?: number;
		data?: { sessionId?: unknown };
	};
	return (
		[-32700, -32600, -32601, -32602, -32000].includes(code ?? 0) ||
		(code === -32002 && data?.sessionId === sessionId)
	);
}

export function gooseRunRejected(error: unknown, run: string) {
	if (!error || typeof error !== "object") return false;
	const { code, data } = error as { code?: unknown; data?: unknown };
	if (code !== -32602) return false;
	if (data === "no active run to steer") return true;
	if (!data || typeof data !== "object") return false;
	const { expectedRunId, actualRunId } = data as Record<string, unknown>;
	return (
		expectedRunId === run &&
		typeof actualRunId === "string" &&
		actualRunId !== run
	);
}

const turnActive = (host: AcpSteerHost, turn: AcpSteerTurn) =>
	!host.stopping &&
	host.turn === turn &&
	!turn.cancelled &&
	Boolean(turn.providerPromptInFlight);

/** How one attempt to steer a queued message ended. */
export type SteerOutcome =
	/** It is in the queue again, as a normal prompt. */
	| "requeued"
	/** The provider holds it. A later provider event decides about it. */
	| "pending"
	| "injected"
	/** It was submitted, but the provider did not confirm it. */
	| "uncertain"
	/** It was never submitted. */
	| "failed"
	/** The daemon did not let this session send it. */
	| "withdrawn";

/** Whether the session still owns the message after the attempt. */
export function keepsMessage(outcome: SteerOutcome): boolean {
	switch (outcome) {
		case "requeued":
		case "pending":
			return true;
		case "injected":
		case "uncertain":
		case "failed":
		case "withdrawn":
			return false;
	}
}

async function runSteerAttempt(
	host: AcpSteerHost,
	index: number,
	opts: {
		requireConnection?: boolean;
		clearImagesOnRequeue?: boolean;
		stoppingFailReason?: string;
		run: (ctx: {
			prompt: AcpSteerPrompt;
			messageId: string;
			connection: ClientConnection;
			sessionId: string;
			/** Puts the message back. Returns false while the session closes. */
			requeue: () => boolean;
			/** Puts the message back, or fails it while the session closes. */
			giveBack: () => "requeued" | "failed";
		}) => Promise<SteerOutcome>;
	},
) {
	const prompt = host.queue[index];
	if (
		!prompt?.messageId ||
		((opts.requireConnection ?? true) && (!host.connection || !host.sessionId))
	)
		return;
	const { messageId } = prompt;
	host.queue.splice(index, 1);
	const requeue = () => {
		if (host.stopping) return false;
		prompt.urgent = undefined;
		if (opts.clearImagesOnRequeue) delete prompt.verifiedImages;
		host.queue.splice(index, 0, prompt);
		return true;
	};
	const giveBack = () => {
		if (requeue()) return "requeued";
		host.receipt(
			messageId,
			false,
			opts.stoppingFailReason ?? "Session closed before submission",
		);
		return "failed";
	};
	let outcome: SteerOutcome = "failed";
	try {
		outcome = await opts.run({
			prompt,
			messageId,
			connection: host.connection!,
			sessionId: host.sessionId!,
			requeue,
			giveBack,
		});
	} finally {
		if (!keepsMessage(outcome)) host.received.delete(messageId);
	}
}

export async function steerDirac(
	host: AcpSteerHost,
	index: number,
	turn: AcpSteerTurn,
) {
	await runSteerAttempt(host, index, {
		stoppingFailReason: "Session closed before whisper submission",
		run: async ({
			prompt,
			messageId,
			connection,
			sessionId,
			requeue,
			giveBack,
		}) => {
			const journal = await diracTaskJournal(sessionId, host.options.cwd, {
				...process.env,
				...host.options.env,
			});
			if (!journal || !turnActive(host, turn)) return giveBack();
			try {
				const res = await host.daemon.call<{ ok: boolean }>(
					"acp.steer",
					{ messageId, phase: "reserve" },
					4000,
				);
				if (!res.ok) return "withdrawn";
			} catch {
				return requeue() ? "requeued" : "failed";
			}
			if (!turnActive(host, turn)) return giveBack();
			host.diracInput = { turn, prompt, sent: new Map(), journal, checks: 0 };
			try {
				await connection.agent.notify("dev.dirac/whisper", {
					sessionId,
					text: prompt.text,
				});
			} catch {
				finishDiracWhisper(host, "uncertain");
				return "uncertain";
			}
			return "pending";
		},
	});
}

export function checkDiracWhisper(host: AcpSteerHost) {
	const input = host.diracInput,
		session = host.sessionId;
	if (!input || !session || !input.sent.size || input.checking)
		return input?.checking;
	input.checks++;
	const text = input.prompt.text.trim();
	const ids = new Set(input.sent.keys());
	const env = { ...process.env, ...host.options.env };
	input.checking = (async () => {
		const receipt = await diracWhisperReceipt(input.journal, text, ids);
		if (receipt) return receipt;
		const current = await diracTaskJournal(session, host.options.cwd, env);
		return current && current !== input.journal
			? diracWhisperReceipt(current, text, ids)
			: false;
	})()
		.then((proven) => {
			if (host.diracInput !== input) return;
			if (proven) finishDiracWhisper(host, input.sent.get(proven)!);
			else if (input.checks < 5 && !input.timer)
				input.timer = setTimeout(() => {
					input.timer = undefined;
					checkDiracWhisper(host);
				}, 250);
		})
		.finally(() => {
			input.checking = undefined;
		});
	return input.checking;
}

export function finishDiracWhisper(
	host: AcpSteerHost,
	phase: "injected" | "later" | "uncertain",
) {
	const input = host.diracInput;
	if (!input) return;
	host.diracInput = undefined;
	clearTimeout(input.timer);
	clearTimeout(input.deadline);
	const { prompt } = input,
		messageId = prompt.messageId!;
	if (phase !== "uncertain") host.recordSteeredPrompt(input.turn, prompt);
	host.received.delete(messageId);
	host.saveReceipt(messageId, {
		method: "acp.steer",
		params: { messageId, phase },
	});
	host.drainQueue();
}

export async function steerQwen(
	host: AcpSteerHost,
	index: number,
	turn: AcpSteerTurn,
) {
	await runSteerAttempt(host, index, {
		run: async ({ prompt, messageId, connection, sessionId, requeue }) => {
			let item: QwenSteeringInput | undefined;
			let submitted = false;
			let result: "recorded" | "unclaimed" | "unconfirmed" = "unclaimed";
			try {
				const content = await host.preparePrompt(prompt);
				item = await QwenSteeringInput.prepare(
					host.options.cwd,
					sessionId,
					prompt.text,
					content,
					{ ...process.env, ...host.options.env },
				);
				if (item && turnActive(host, turn)) {
					host.qwenInput = { item, prompt, turn };
					submitted = true;
					const pending = item;
					const timer = setTimeout(
						() => void pending.finish(),
						SETUP_TIMEOUT_MS,
					);
					try {
						void connection.agent
							.request(
								"craft/midTurnSendNow",
								{ sessionId },
								{
									cancellationSignal: AbortSignal.timeout(SETUP_TIMEOUT_MS),
									stopWaitingOnCancel: true,
								},
							)
							.catch(() => pending.finish());
						result = await pending.result;
					} finally {
						clearTimeout(timer);
					}
				}
			} catch {
			} finally {
				if (host.qwenInput?.item === item) host.qwenInput = undefined;
				await item?.close();
			}
			if (result === "unclaimed" && submitted) {
				host.qwenSteering = false;
				host.refreshCapabilities();
			}
			switch (result) {
				case "recorded":
					host.receipt(messageId, true, undefined, true);
					return "injected";
				case "unconfirmed":
					host.unconfirmedHandoff(
						messageId,
						"Qwen did not confirm in-turn delivery",
					);
					return "uncertain";
				case "unclaimed":
					if (requeue()) return "requeued";
					host.receipt(
						messageId,
						false,
						"Session closed before submission",
						true,
					);
					return "failed";
			}
		},
	});
}

export async function steerPi(
	host: AcpSteerHost,
	index: number,
	turn: AcpSteerTurn,
	piHost: PiAcpSteering,
) {
	await runSteerAttempt(host, index, {
		requireConnection: false,
		stoppingFailReason: "ACP session closed before delivery",
		run: async ({ prompt, messageId, giveBack }) => {
			try {
				const reserved = await host.daemon.call<{ ok: boolean }>(
					"acp.pi.steer",
					{ messageId, phase: "reserve" },
					4000,
				);
				if (!reserved.ok) return "withdrawn";
			} catch {
				return giveBack();
			}
			if (!turnActive(host, turn) || !piHost.canSubmit) return giveBack();
			const finish = (phase: "injected" | "later" | "uncertain") => {
				if (phase !== "uncertain") host.recordSteeredPrompt(turn, prompt);
				host.received.delete(messageId);
				host.saveReceipt(messageId, {
					method: "acp.pi.steer",
					params: { messageId, phase },
				});
			};
			const result = await piHost.steer(
				prompt.providerText ?? prompt.text,
				(outcome) => {
					if (outcome !== "idle")
						finish(outcome === "injected" ? "later" : "uncertain");
					else if (host.stopping) {
						giveBack();
						host.received.delete(messageId);
					} else {
						// Pi refused it before submission, so it is still ours to send.
						prompt.urgent = undefined;
						host.queue.unshift(prompt);
					}
					host.drainQueue();
				},
			);
			if (result === "idle") return giveBack();
			if (result === "retained") return "pending";
			finish(result);
			return result;
		},
	});
}

export async function steerProtocol(
	host: AcpSteerHost,
	index: number,
	turn: AcpSteerTurn,
) {
	await runSteerAttempt(host, index, {
		clearImagesOnRequeue: true,
		run: async ({
			prompt,
			messageId,
			connection,
			sessionId,
			requeue,
			giveBack,
		}) => {
			const protocol = host.steeringProtocol;
			const run = protocol === "goose" ? turn.gooseRunId : undefined;
			let submitted = false;
			try {
				const content = await host.preparePrompt(prompt);
				if (host.stopping) throw new Error("ACP session is closing");
				if (!turnActive(host, turn)) return giveBack();
				if (protocol === "kiro" && host.kiroSteering) {
					if (content.length !== 1 || content[0]?.type !== "text")
						return giveBack();
					submitted = true;
					const result = await connection.agent.request<{
						queued?: boolean;
						messageId?: string;
					}>(
						"_session/steer",
						{ sessionId, message: content[0].text },
						{
							cancellationSignal: AbortSignal.timeout(SETUP_TIMEOUT_MS),
							stopWaitingOnCancel: true,
						},
					);
					if (result.queued === false && requeue()) return "requeued";
					if (
						result.queued &&
						typeof result.messageId === "string" &&
						(await host.kiroSteering.wait(result.messageId))
					) {
						host.recordSteeredPrompt(turn, prompt);
						host.receipt(messageId, true, undefined, true);
						return "injected";
					}
					host.unconfirmedHandoff(
						messageId,
						"Kiro did not confirm in-turn delivery",
					);
					return "uncertain";
				}
				const inputId = protocol === "vibe" ? randomUUID() : undefined;
				const refuseUsageSteer = inputId
					? host.vibeUsage?.expectSteer(inputId)
					: undefined;
				submitted = true;
				const result = await connection.agent.request<{
					outcome?: unknown;
					reason?: unknown;
					runId?: unknown;
					messageId?: unknown;
					queue?: unknown;
				}>(
					run
						? "_goose/unstable/session/steer"
						: protocol === "vibe"
							? VIBE_STEER_METHOD
							: "_session/steering",
					{
						sessionId,
						prompt: content,
						...(inputId && { inputId }),
						...(run
							? { expectedRunId: run }
							: { _meta: { steering: { idleBehavior: "promptRequired" } } }),
					},
					{
						cancellationSignal: AbortSignal.timeout(SETUP_TIMEOUT_MS),
						stopWaitingOnCancel: true,
					},
				);
				const ok = run
					? result?.runId === run &&
						typeof result.messageId === "string" &&
						/^steer_[0-9a-f-]{36}$/.test(result.messageId)
					: result?.outcome === "injected";
				if (ok) {
					host.recordSteeredPrompt(turn, prompt);
					host.receipt(messageId, true, undefined, true);
					return "injected";
				}
				if (
					!run &&
					result?.outcome === "promptRequired" &&
					(result.reason === "noRunningTurn" ||
						(protocol === "omp" && result.queue === "steering")) &&
					requeue()
				) {
					refuseUsageSteer?.();
					return "requeued";
				}
				host.unconfirmedHandoff(
					messageId,
					"ACP did not confirm in-turn delivery",
				);
				return "uncertain";
			} catch (error) {
				if (
					protocol === "kiro" &&
					submitted &&
					(error as { code?: number })?.code === -32601 &&
					requeue()
				)
					return "requeued";
				if (run && gooseRunRejected(error, run) && requeue()) return "requeued";
				if (submitted) {
					host.unconfirmedHandoff(
						messageId,
						"ACP did not confirm in-turn delivery",
					);
					return "uncertain";
				}
				host.receipt(messageId, false, "ACP prompt was not submitted", true);
				return "failed";
			}
		},
	});
}

export async function steerAntigravity(
	host: AcpSteerHost,
	index: number,
	turn: AcpSteerTurn,
) {
	await runSteerAttempt(host, index, {
		run: async ({ prompt, messageId, connection, sessionId, giveBack }) => {
			let submitted = false;
			try {
				const content = await host.preparePrompt(prompt);
				if (host.stopping) throw new Error("ACP session is closing");
				if (!turnActive(host, turn)) return giveBack();
				host.recordTurnPrompt(turn);
				host.writeBlock(turn);
				turn.block = undefined;
				const response = connection.agent.request("session/prompt", {
					sessionId,
					prompt: content,
				});
				submitted = true;
				host.recordPrompt(prompt);
				const result = await response;
				if (turn.steeredPromptInFlight) turn.stop?.ended(result.stopReason);
				if (!result.stopReason || result.stopReason === "cancelled")
					throw new Error("ACP did not confirm completion");
				host.receipt(messageId, true, undefined, true);
				return "injected";
			} catch {
				if (submitted) {
					host.unconfirmedHandoff(
						messageId,
						"ACP did not confirm the Antigravity prompt",
					);
					return "uncertain";
				}
				host.receipt(messageId, false, "ACP prompt was not submitted", true);
				return "failed";
			}
		},
	});
}
