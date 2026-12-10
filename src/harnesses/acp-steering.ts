import { randomUUID } from "node:crypto";
import type {
	ClientConnection,
	ContentBlock,
	InitializeResponse,
} from "@agentclientprotocol/sdk";
import type { DaemonClient } from "../client.ts";
import type { UploadedImage } from "../upload-images.ts";
import type { VibeAcpUsage } from "../usage/acp-vibe.ts";
import { diracTaskJournal, diracWhisperReceipt } from "./acp-dirac-steering.ts";
import type { PiAcpSteering } from "./acp-pi-steering.ts";
import { QwenSteeringInput } from "./acp-qwen-steering.ts";
import {
	VIBE_STEER_CAPABILITY,
	VIBE_STEER_METHOD,
} from "./acp-vibe-steering.ts";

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
	providerPromptInFlight?: boolean;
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
	checkDiracWhisper(): Promise<void> | undefined;
	finishDiracWhisper(phase: "injected" | "later" | "uncertain"): void;
}

export function versionAtLeast(actual: string | undefined, minimum: number[]) {
	const parts = actual
		?.match(/^(\d+)\.(\d+)\.(\d+)$/)
		?.slice(1)
		.map(Number);
	if (!parts) return false;
	const difference = parts.findIndex((part, index) => part !== minimum[index]);
	return difference === -1 || parts[difference]! > minimum[difference]!;
}

export type AcpSteeringProtocol = "host-owned" | "omp" | "goose" | "vibe";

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
	// The general capability also exists in releases that start a detached
	// turn when steering races with completion. Require a verified version.
	const minimum =
		info?.name === "@agentclientprotocol/codex-acp"
			? [2, 12, 0]
			: info?.name === "@agentclientprotocol/claude-agent-acp"
				? [0, 110, 0]
				: info?.name === "OpenCode"
					? [2, 3, 0]
					: undefined;
	if (minimum && versionAtLeast(info?.version, minimum)) return "host-owned";
}

/** Standard ACP errors that explicitly refuse a prompt before a turn starts. */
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

/** Goose rejects a stale run before queuing the message. */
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

export async function steerDirac(
	host: AcpSteerHost,
	index: number,
	turn: AcpSteerTurn,
) {
	const prompt = host.queue[index],
		session = host.sessionId,
		connection = host.connection;
	if (!prompt?.messageId || !session || !connection) return;
	const messageId = prompt.messageId;
	host.queue.splice(index, 1);
	const journal = await diracTaskJournal(session, host.options.cwd, {
		...process.env,
		...host.options.env,
	});
	if (
		!journal ||
		turn.cancelled ||
		host.turn !== turn ||
		!turn.providerPromptInFlight
	) {
		if (host.stopping) {
			host.received.delete(messageId);
			host.receipt(
				messageId,
				false,
				"Session closed before whisper submission",
			);
		} else {
			prompt.urgent = undefined;
			host.queue.splice(index, 0, prompt);
		}
		return;
	}

	try {
		const reservation = await host.daemon.call<{ ok: boolean }>(
			"acp.steer",
			{ messageId, phase: "reserve" },
			4000,
		);
		if (!reservation.ok) {
			host.received.delete(messageId);
			return;
		}
	} catch {
		prompt.urgent = undefined;
		host.queue.splice(index, 0, prompt);
		return;
	}
	if (host.stopping) {
		host.received.delete(messageId);
		host.receipt(messageId, false, "Session closed before whisper submission");
		return;
	}
	if (host.turn !== turn || turn.cancelled || !turn.providerPromptInFlight) {
		prompt.urgent = undefined;
		host.queue.splice(index, 0, prompt);
		return;
	}
	host.diracInput = { turn, prompt, sent: new Map(), journal, checks: 0 };
	try {
		await connection.agent.notify("dev.dirac/whisper", {
			sessionId: session,
			text: prompt.text,
		});
	} catch {
		host.finishDiracWhisper("uncertain");
	}
}

export function checkDiracWhisper(host: AcpSteerHost) {
	const input = host.diracInput,
		session = host.sessionId;
	if (!input || !session || !input.sent.size || input.checking)
		return input?.checking;
	input.checks++;
	const text = input.prompt.text.trim();
	const ids = new Set(input.sent.keys());
	input.checking = (async () => {
		const receipt = await diracWhisperReceipt(input.journal, text, ids);
		if (receipt) return receipt;
		// A later turn can have a new native task in the same ACP session.
		const current = await diracTaskJournal(session, host.options.cwd, {
			...process.env,
			...host.options.env,
		});
		return current && current !== input.journal
			? diracWhisperReceipt(current, text, ids)
			: false;
	})()
		.then((proven) => {
			if (host.diracInput !== input) return;
			if (proven) host.finishDiracWhisper(input.sent.get(proven)!);
			else if (input.checks < 5 && !input.timer)
				input.timer = setTimeout(() => {
					input.timer = undefined;
					host.checkDiracWhisper();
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
	if (phase !== "uncertain") {
		host.recordSteeredPrompt(input.turn, prompt);
	}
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
	const connection = host.connection;
	const session = host.sessionId;
	const prompt = host.queue[index];
	if (!connection || !session || !prompt?.messageId) return;
	const { messageId } = prompt;
	host.queue.splice(index, 1);
	let item: QwenSteeringInput | undefined;
	let submitted = false;
	let result: "recorded" | "unclaimed" | "unconfirmed" = "unclaimed";
	try {
		const content = await host.preparePrompt(prompt);
		item = await QwenSteeringInput.prepare(
			host.options.cwd,
			session,
			prompt.text,
			content,
			{ ...process.env, ...host.options.env },
		);
		if (
			item &&
			host.turn === turn &&
			turn.providerPromptInFlight &&
			!turn.cancelled &&
			!host.stopping
		) {
			host.qwenInput = { item, prompt, turn };
			submitted = true;
			const pending = item;
			const timer = setTimeout(() => void pending.finish(), SETUP_TIMEOUT_MS);
			try {
				void connection.agent
					.request(
						"craft/midTurnSendNow",
						{ sessionId: session },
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
		/* The regular prompt still owns input that was never drained. */
	} finally {
		if (host.qwenInput?.item === item) host.qwenInput = undefined;
		await item?.close();
	}
	if (result === "unclaimed" && submitted) {
		// A late drain carries no turn ID. Let it return empty even if a
		// different turn starts with another urgent message.
		host.qwenSteering = false;
		host.refreshCapabilities();
	}
	if (result === "unclaimed" && !host.stopping) {
		prompt.urgent = undefined;
		host.queue.splice(index, 0, prompt);
		return;
	}
	host.received.delete(messageId);
	if (result === "unconfirmed")
		host.unconfirmedHandoff(messageId, "Qwen did not confirm in-turn delivery");
	else
		host.receipt(
			messageId,
			result === "recorded",
			result === "unclaimed" ? "Session closed before submission" : undefined,
			true,
		);
}

/** Reserve the receipt before Pi sees an input that could outlive this turn. */
export async function steerPi(
	host: AcpSteerHost,
	index: number,
	turn: AcpSteerTurn,
	piHost: PiAcpSteering,
) {
	const prompt = host.queue[index];
	if (!prompt?.messageId) return;
	const { messageId } = prompt;
	host.queue.splice(index, 1);
	const resumeRegular = () => {
		if (host.stopping) {
			host.received.delete(messageId);
			host.receipt(messageId, false, "ACP session closed before delivery");
			return;
		}
		prompt.urgent = undefined;
		host.queue.splice(index, 0, prompt);
	};
	try {
		const reserved = await host.daemon.call<{ ok: boolean }>(
			"acp.pi.steer",
			{ messageId, phase: "reserve" },
			4000,
		);
		if (!reserved.ok) {
			host.received.delete(messageId);
			return;
		}
		if (
			host.turn !== turn ||
			turn.cancelled ||
			host.stopping ||
			!piHost.canSubmit
		) {
			resumeRegular();
			return;
		}
	} catch {
		// No native submission was attempted. Even if the reservation
		// reply was lost, this bridge still owns the regular fallback.
		resumeRegular();
		return;
	}
	const finish = (phase: "injected" | "later" | "uncertain") => {
		if (phase !== "uncertain") {
			host.recordSteeredPrompt(turn, prompt);
		}
		host.received.delete(messageId);
		host.saveReceipt(messageId, {
			method: "acp.pi.steer",
			params: { messageId, phase },
		});
	};
	const result = await piHost.steer(
		prompt.providerText ?? prompt.text,
		(result) => {
			finish(result === "injected" ? "later" : "uncertain");
			host.drainQueue();
		},
	);
	if (result === "idle") resumeRegular();
	else if (result !== "retained") finish(result);
}

export async function steerProtocol(
	host: AcpSteerHost,
	index: number,
	turn: AcpSteerTurn,
) {
	const connection = host.connection;
	const sessionId = host.sessionId;
	const prompt = host.queue[index];
	if (!connection || !sessionId || !prompt?.messageId) return;
	const { messageId } = prompt;
	host.queue.splice(index, 1);
	let deferred = false;
	const protocol = host.steeringProtocol;
	const run = protocol === "goose" ? turn.gooseRunId : undefined;
	const requeue = () => {
		if (host.stopping) return false;
		prompt.urgent = undefined;
		delete prompt.verifiedImages;
		host.queue.splice(index, 0, prompt);
		deferred = true;
		return true;
	};
	let submitted = false;
	try {
		const content = await host.preparePrompt(prompt);
		if (host.stopping) throw new Error("ACP session is closing");
		if (host.turn !== turn || turn.cancelled || !turn.providerPromptInFlight) {
			requeue();
			return;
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
		if (
			run
				? result?.runId === run &&
					typeof result.messageId === "string" &&
					/^steer_[0-9a-f-]{36}$/.test(result.messageId)
				: result?.outcome === "injected"
		) {
			host.recordSteeredPrompt(turn, prompt);
			host.receipt(messageId, true, undefined, true);
		} else if (
			!run &&
			result?.outcome === "promptRequired" &&
			(result.reason === "noRunningTurn" ||
				(protocol === "omp" && result.queue === "steering")) &&
			requeue()
		) {
			refuseUsageSteer?.();
			return;
		} else {
			host.unconfirmedHandoff(
				messageId,
				"ACP did not confirm in-turn delivery",
			);
		}
	} catch (error) {
		if (run && gooseRunRejected(error, run) && requeue()) return;
		// The request may already have been applied. Never replay it.
		if (submitted) {
			host.unconfirmedHandoff(
				messageId,
				"ACP did not confirm in-turn delivery",
			);
		} else host.receipt(messageId, false, "ACP prompt was not submitted", true);
	} finally {
		if (!deferred) host.received.delete(messageId);
	}
}

/** Antigravity documents concurrent prompts as steering. One request owns
 * the input even if the provider naturally crosses a turn boundary. */
export async function steerAntigravity(
	host: AcpSteerHost,
	index: number,
	turn: AcpSteerTurn,
) {
	const connection = host.connection;
	const sessionId = host.sessionId;
	const prompt = host.queue[index];
	if (!connection || !sessionId || !prompt?.messageId) return;
	const { messageId } = prompt;
	host.queue.splice(index, 1);
	let submitted = false;
	let deferred = false;
	try {
		const content = await host.preparePrompt(prompt);
		if (host.stopping) throw new Error("ACP session is closing");
		if (host.turn !== turn || !turn.providerPromptInFlight || turn.cancelled) {
			prompt.urgent = undefined;
			host.queue.splice(index, 0, prompt);
			deferred = true;
			return;
		}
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
		if (!result.stopReason || result.stopReason === "cancelled")
			throw new Error("ACP did not confirm completion");
		host.receipt(messageId, true, undefined, true);
	} catch {
		if (submitted)
			host.unconfirmedHandoff(
				messageId,
				"ACP did not confirm the Antigravity prompt",
			);
		else host.receipt(messageId, false, "ACP prompt was not submitted", true);
	} finally {
		if (!deferred) host.received.delete(messageId);
	}
}
