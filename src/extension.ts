import { fileURLToPath } from "node:url";
import { DaemonClient } from "./client.ts";
import { registerExtensionControls } from "./extension-controls.ts";
import {
	type PlanReviewEvent,
	planPrompt,
	type Relay,
	type RelayResult,
	relaysApprovals,
	relayUi,
} from "./extension-interactions.ts";
import {
	type LinkEvent,
	type LinkState,
	linkTransition,
} from "./extension-link-state.ts";
import {
	deliverExtensionMessage,
	isOmpChild,
	type OmpChildApi,
	type OmpChildContext,
	ompChildMessaging,
	registerHostTools,
	registerOmpTools,
} from "./extension-omp.ts";
import {
	bindPiChildControls,
	type PiChildEvents,
	piChildMessaging,
	piChildToolSession,
} from "./extension-pi-children.ts";
import { gitInfoAsync } from "./git.ts";
import { ACP_IDENTITY_ENV } from "./harnesses/acp-identity.ts";
import { extensionHostFor } from "./harnesses/ident.ts";
import { pulsarRuntime } from "./lazy.ts";
import { daemonLog } from "./log.ts";
import { autoTags, envTags } from "./tags.ts";
import type { DeliveredMessage, PublicAgent, Registration } from "./types.ts";
import { PROTOCOL_VERSION } from "./types.ts";
import { defined } from "./util.ts";
import { VERSION } from "./version.ts";

interface HostContext extends OmpChildContext {
	getAsyncJobSnapshot?(): {
		running?: Array<{ type?: string }>;
	} | null;
	sessionManager?: {
		getSessionId?(): string | undefined;
		getSessionFile?(): string | undefined;
		getSessionName?(): string | undefined;
		getHeader?(): { titleSource?: string } | null | undefined;
	};
	ui?: Record<string, unknown>;
	hasUI?: boolean;
	agent?: { kind?: string };
	resolvePlanReview?(
		reviewId: string,
		choice: string,
		input?: { feedback?: string },
	): boolean;
}

export function backgroundWork(ctx: HostContext | undefined): number {
	try {
		const running = ctx?.getAsyncJobSnapshot?.()?.running ?? [];
		return running.filter((j) => j.type !== "bash").length;
	} catch {
		return 0;
	}
}

export function hostSessionName(
	harness: string,
	ctx: HostContext | undefined,
	api: { getSessionName?(): string | undefined },
): { name: string; source: "user" | "auto" } | null {
	try {
		const name =
			(
				ctx?.sessionManager?.getSessionName?.() ?? api.getSessionName?.()
			)?.trim() ?? "";
		const set = ctx?.sessionManager?.getHeader?.()?.titleSource;
		const source =
			set === "user" || set === "auto"
				? set
				: harness === "omp"
					? "auto"
					: "user";
		return { name: name.slice(0, 200), source };
	} catch {
		return null;
	}
}

export function endKind(event: unknown): "continues" | "awaits" | "ends" {
	const e = event as { willContinue?: boolean; awaitingAsyncWork?: boolean };
	if (e?.willContinue !== true) return "ends";
	return e.awaitingAsyncWork === true ? "awaits" : "continues";
}

const traceStatus = (line: string) => {
	if (process.env.PULSAR_DEBUG_STATUS === "1") daemonLog(`status: ${line}`);
};

interface HostApi extends OmpChildApi {
	events?: PiChildEvents;
	on(
		event: string,
		handler: (event: unknown, ctx: HostContext | undefined) => unknown,
	): void;
	sendMessage(
		message: {
			customType: string;
			content: string;
			display: boolean;
			details?: unknown;
		},
		options?: { triggerTurn?: boolean; deliverAs?: string },
	): unknown;
	getSessionName?(): string | undefined;
	registerMcpServer?: (
		name: string,
		config: { command: string; args: string[]; env?: Record<string, string> },
	) => void;
}

export { answerControl } from "./extension-controls.ts";

// Keep this literal import in the extension entry point. OMP supplies the
// active settings instance, including project and command-line overrides.
export async function ompApprovalMode(): Promise<string | undefined> {
	try {
		const { settings } = await import("@oh-my-pi/pi-coding-agent");
		const id = "tools.approvalMode";
		const value =
			settings.rawValue?.({ id, segments: id.split("."), definition: {} }) ??
			settings.get?.(id);
		if (
			value === "yolo" ||
			value === "always-ask" ||
			value === "always-ask-cached" ||
			value === "write"
		)
			return value;
	} catch {
		// Older hosts may not expose their settings.
	}
	return undefined;
}

export default function pulsarExtension(
	pi: HostApi,
	opts: {
		jobPollMs?: number;
		continueGraceMs?: number;
		bashGraceMs?: number;
	} = {},
) {
	const jobPollMs = opts.jobPollMs ?? 3000;
	const continueGraceMs = opts.continueGraceMs ?? 120_000;
	const bashGraceMs = opts.bashGraceMs ?? 300_000;
	const host = extensionHostFor(
		[process.execPath, process.argv0, ...process.argv].join(" "),
	);
	const harness = host?.id ?? "unknown";
	if (
		process.env[ACP_IDENTITY_ENV] &&
		((harness === "omp" && process.argv[2] === "acp") ||
			/(?:^|[\\/])pi-acp(?:[\\/]|$)/.test(process.argv[1] ?? ""))
	)
		return;
	const child = harness === "omp" ? ompChildMessaging(pi) : null;
	const ownership = Symbol.for("pulsar.pi.host");
	const processOwners = process as typeof process & { [ownership]?: symbol };
	const instance = Symbol();
	const nestedPi = () =>
		harness === "pi" &&
		!!processOwners[ownership] &&
		processOwners[ownership] !== instance;
	const isSub = (context: OmpChildContext | undefined) =>
		nestedPi() || isOmpChild(context);
	let piChildManager: HostContext["sessionManager"];
	let piToolNames: Set<string> | undefined;
	if (nestedPi()) {
		piToolNames = registerHostTools(pi, "pulsar_child_", (c) =>
			boundChild && !stopped() && c.sessionManager === piChildManager
				? piChildToolSession(c.sessionManager)
				: null,
		);
	}
	if (harness === "pi") {
		pi.on("session_start", () => {
			processOwners[ownership] ??= instance;
		});
		pi.on("tool_call", (event, c) => {
			if (managedRoot || (!boundChild && !nestedPi())) return;
			const call = (event ?? {}) as {
				toolName?: string;
				input?: { server?: string; uri?: string; path?: string };
			};
			if (
				call.toolName &&
				piToolNames?.has(call.toolName) &&
				c?.sessionManager === piChildManager &&
				piChildToolSession(piChildManager)
			)
				return;
			if (
				/(?:^|_)pulsar_/.test(call.toolName ?? "") ||
				call.input?.server === "pulsar" ||
				call.input?.uri?.startsWith("pulsar://") ||
				(call.toolName === "read" &&
					/(?:mcp:\/\/)?pulsar:\/\/inbox\b/i.test(call.input?.path ?? ""))
			)
				return {
					block: true,
					reason: "This pi child has no verified Pulsar sender identity.",
				};
		});
	}
	let boundChild = false;
	let managedRoot = false;
	let boundParent = false;
	if (child)
		pi.on("tool_call", (event, c) =>
			child.blockParentMcp(event, c, hostToolsRegistered && boundParent),
		);
	const client = new DaemonClient();
	const piChildren =
		harness === "pi" && pi.events ? piChildMessaging(pi.events, client) : null;
	let link: LinkState = { state: "idle" };
	const move = (event: LinkEvent) => {
		const next = linkTransition(link, event);
		if (next) link = next;
		return next;
	};
	const stopped = () => link.state === "stopped";
	let resumeKey: string | undefined;
	let sessionFile: string | undefined;
	let named: { name: string; source: "user" | "auto" } | null = null;

	const registration = async (): Promise<Registration> => {
		const cwd = process.cwd();
		const git = await gitInfoAsync(cwd, { lane: "user" });
		return {
			harness,
			sessionId: null,
			pid: process.pid,
			cwd,
			project: git.project,
			branch: git.branch,
			tags: [...autoTags(harness, git), ...envTags()],
			role: "extension",
			capabilities: [
				"steer",
				...(hostToolsRegistered ? ["inbox"] : []),
				...(ctx?.hasUI !== false && relaysApprovals(ctx?.ui)
					? ["approvals"]
					: []),
			],
			...defined({
				resumeKey,
				sessionFile,
				meta: named
					? { harnessName: named.name, harnessNameSource: named.source }
					: undefined,
			}),
		};
	};

	const notify = (method: string, params: unknown) => {
		if (client.connected) client.call(method, params).catch(() => {});
	};

	const pendingAcks = new Set<string>();
	let boundAgent: PublicAgent | null = null;
	let hostToolsRegistered = false;

	function ack(messageId: string, retry: boolean) {
		client.call("ack", { messageId, via: "extension" }).catch((e) => {
			if (retry) pendingAcks.add(messageId);
			else
				daemonLog(
					`extension ack for ${messageId} failed: ${(e as Error).message}`,
				);
		});
	}

	async function connect() {
		if (stopped()) return;
		await client.connect(true);
		try {
			const reg = await registration();
			if (stopped()) return client.close();
			const hello = await client.call<{ agent: PublicAgent }>("hello", {
				protocol: PROTOCOL_VERSION,
				version: VERSION,
				registration: reg,
			});
			boundAgent = hello.agent;
			piChildren?.connected();
			if (stopped()) return client.close();
			const model = ctx?.model?.id;
			if (model) notify("set_identity", { model });
		} catch (e) {
			client.close();
			throw e;
		}
		for (const id of pendingAcks) ack(id, false);
		pendingAcks.clear();
		if (!status) {
			try {
				const active = ctx?.isIdle?.() === false;
				turnIdle = !active;
				status = active || backgroundWork(ctx) > 0 ? "busy" : "idle";
			} catch {
				status = "idle";
			}
		}
		await client.call("set_status", statusReport()).catch(() => {});
	}

	async function tryConnect() {
		let claimed = false;
		try {
			await connect();
		} catch (e) {
			claimed = (e as { code?: string }).code === "session_claimed";
		}
		// It can close again before connect() ends.
		if (client.connected && move({ type: "bound" })) return;
		connectLater({ type: "failed", claimed });
	}

	let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
	function connectLater(event: LinkEvent) {
		const next = move(event);
		if (next?.state !== "waiting") return;
		const base = Math.min(500 * 2 ** next.step, 30_000);
		reconnectTimer = setTimeout(
			() => {
				if (move({ type: "timer" })) void tryConnect();
			},
			base / 2 + Math.random() * (base / 2),
		);
		reconnectTimer.unref();
	}

	client.onClose(() => {
		boundAgent = null;
		piChildren?.disconnected();
		connectLater({ type: "lost" });
	});

	client.on("push", async (data) => {
		const {
			message,
			text,
			resumeKey: targetKey,
		} = data as {
			message: DeliveredMessage;
			text: string;
			resumeKey?: string;
		};
		try {
			noteSession(ctx);
			if (targetKey && targetKey !== resumeKey)
				throw new Error("the addressed conversation is no longer active");
			await deliverExtensionMessage(pi, message, text, ctx);
			ack(message.id, true);
		} catch (e) {
			client
				.call("nack", { messageId: message.id, reason: (e as Error).message })
				.catch(() => {});
		}
	});

	const relay: Relay = {
		ask: async (req) => {
			if (!client.connected) return null;
			const r = await client
				.call<{ result: RelayResult | null }>("interaction.ask", req, 0)
				.catch(() => null);
			return r?.result ?? null;
		},
		local: (ref) => notify("interaction.local", { ref }),
	};
	const relayDialogs = (c: HostContext | undefined) => {
		try {
			if (c?.ui && c.hasUI !== false) relayUi(c.ui, relay);
		} catch {}
	};

	const reviews = new Map<string, string>();
	pi.on("plan_review_requested", (event, c) => {
		if (boundChild || isSub(c)) return;
		const e = event as PlanReviewEvent;
		const prompt = planPrompt(e);
		if (!prompt || !e.reviewId || !c?.resolvePlanReview) return;
		const ref = `plan-${e.reviewId}`.replace(/[^\w-]/g, "").slice(0, 64);
		reviews.set(e.reviewId, ref);
		void relay
			.ask({ ref, kind: "plan", tool: "plan_review", prompt })
			.then((r) => {
				if (!r || !reviews.has(e.reviewId)) return;
				const a = r.answer;
				if (a?.kind !== "plan") return;
				c.resolvePlanReview?.(e.reviewId, a.choice, {
					...(a.feedback ? { feedback: a.feedback } : {}),
				});
			});
	});
	pi.on("plan_review_resolved", (event, c) => {
		if (boundChild || isSub(c)) return;
		const e = event as { reviewId?: string; by?: string };
		const ref = e.reviewId ? reviews.get(e.reviewId) : undefined;
		if (!ref || !e.reviewId) return;
		reviews.delete(e.reviewId);
		if (e.by !== "extension") relay.local(ref);
	});

	let ctx: HostContext | undefined;
	for (const event of [
		"session_start",
		"agent_start",
		"turn_start",
		"agent_end",
	])
		pi.on(event, (_e, c) => {
			if (isSub(c)) {
				child?.observe(c);
				return;
			}
			if (boundChild) return;
			if (c) ctx = c;
			relayDialogs(c);
			if (event === "session_start") noteSession(c);
			noteName(c);
		});
	for (const event of ["session_info_changed", "session_switch", "turn_end"])
		pi.on(event, (_e, c) => {
			if (!boundChild && !isSub(c)) {
				if (c && event === "session_switch") ctx = c;
				noteSession(c ?? ctx);
				noteName(c ?? ctx);
			}
		});

	function noteName(c: HostContext | undefined) {
		const next = hostSessionName(harness, c, pi);
		if (!next) return;
		if (!next.name) {
			if (!named) return;
			named = null;
		} else if (next.name === named?.name && next.source === named?.source)
			return;
		else named = next;
		notify("harness_name", next);
	}

	function noteSession(c: HostContext | undefined) {
		let id: string | undefined;
		let file: string | undefined;
		try {
			id = c?.sessionManager?.getSessionId?.();
			file =
				harness === "omp" ? c?.sessionManager?.getSessionFile?.() : undefined;
		} catch {}
		const key = id ? `${harness}:${id}` : undefined;
		if (!key || (key === resumeKey && file === sessionFile)) return;
		sessionFile = file;
		resumeKey = key;
		notify("resume_key", { key: resumeKey, ...defined({ file }) });
	}

	registerExtensionControls(
		client,
		harness,
		pi,
		() => ctx,
		() => (harness === "omp" && !isSub(ctx) ? ompApprovalMode() : undefined),
		() => noteName(ctx),
	);

	let status: "busy" | "idle" | null = null;
	let turnIdle = true;
	/** `busy` with an idle turn means that only background work runs. */
	const statusReport = () => ({ status, turn: turnIdle ? "idle" : "busy" });
	const setStatus = (next: "busy" | "idle", idle = next === "idle") => {
		if (next === status && idle === turnIdle) return;
		status = next;
		turnIdle = idle;
		traceStatus(`${harness} pid ${process.pid} -> ${next}`);
		notify("set_status", statusReport());
	};

	let jobsTimer: ReturnType<typeof setInterval> | null = null;
	let graceTimer: ReturnType<typeof setTimeout> | null = null;
	let awaitingSince = 0;
	const stopWatchingJobs = () => {
		if (jobsTimer) clearInterval(jobsTimer);
		if (graceTimer) clearTimeout(graceTimer);
		jobsTimer = graceTimer = null;
		awaitingSince = 0;
	};
	const busyWork = () => {
		const work = backgroundWork(ctx);
		if (work > 0 || !awaitingSince) return work;
		if (Date.now() - awaitingSince >= bashGraceMs) return 0;
		try {
			return ctx?.getAsyncJobSnapshot?.()?.running?.length ?? 0;
		} catch {
			return 0;
		}
	};
	const settle = () => {
		if (busyWork() === 0) {
			stopWatchingJobs();
			setStatus("idle");
			return;
		}
		setStatus("busy", true);
		if (jobsTimer) return;
		jobsTimer = setInterval(settle, jobPollMs);
		jobsTimer.unref?.();
	};
	const armGrace = () => {
		graceTimer = setTimeout(() => {
			graceTimer = null;
			let streaming = false;
			try {
				streaming = ctx?.isIdle?.() === false;
			} catch {}
			if (streaming) armGrace();
			else settle();
		}, continueGraceMs);
		graceTimer.unref?.();
	};
	const turnEnded = (event: string, payload: unknown) => {
		const kind = endKind(payload);
		traceStatus(`${harness} ${event} ${kind}`);
		if (kind === "continues") {
			setStatus("busy");
			if (!graceTimer) armGrace();
			return;
		}
		if (graceTimer) clearTimeout(graceTimer);
		graceTimer = null;
		if (kind === "awaits") awaitingSince ||= Date.now();
		else awaitingSince = 0;
		settle();
	};

	pi.on("session_start", async (_e, c) => {
		if (isSub(c)) {
			if (boundParent) return;
			boundChild = true;
			piChildManager = c?.sessionManager;
			void child?.start(c);
			return;
		}
		if (boundChild) return;
		const managedPi = process.env.PULSAR_PI_ACP_STEERING;
		if (harness === "pi" && managedPi) {
			const { bindPiAcpHost } = await import("./harnesses/acp-pi-steering.ts");
			if (await bindPiAcpHost(pi, managedPi, c)) {
				managedRoot = true;
				boundChild = true;
				return;
			}
		}
		boundParent = true;
		if (
			harness === "omp" &&
			pi.registerTool &&
			pi.typebox?.Type &&
			!hostToolsRegistered
		) {
			hostToolsRegistered = true;
			registerOmpTools(
				pi,
				{
					get me() {
						return boundAgent;
					},
					set me(agent) {
						boundAgent = agent;
					},
					async call(method, params, timeoutMs) {
						if (stopped() || !client.connected || !boundAgent)
							throw new Error("Pulsar session is disconnected.");
						return client.call(method, params, timeoutMs);
					},
				},
				(context) =>
					boundParent &&
					!stopped() &&
					!isSub(context) &&
					context.sessionManager?.getSessionFile?.() ===
						ctx?.sessionManager?.getSessionFile?.(),
			);
		}
		if (!hostToolsRegistered && pi.registerMcpServer) {
			try {
				pi.registerMcpServer("pulsar", {
					command: pulsarRuntime(),
					args: [fileURLToPath(new URL("./cli.js", import.meta.url)), "mcp"],
					env: { PULSAR_HARNESS: harness },
				});
			} catch {}
		}
		if (link.state === "idle" && move({ type: "open" })) await tryConnect();
	});
	pi.on("agent_start", (_e, c) => {
		if (boundChild && isSub(c)) {
			void child?.start(c);
			if (nestedPi() && c?.sessionManager === piChildManager)
				bindPiChildControls(pi, c);
		}
		if (boundChild || isSub(c)) return;
		traceStatus(`${harness} agent_start`);
		stopWatchingJobs();
		setStatus("busy");
	});
	let lastModel: string | null = null;
	pi.on("message_end", (event, c) => {
		if (boundChild || isSub(c)) return;
		const message = (event as { message?: { role?: string; model?: string } })
			?.message;
		if (
			message?.role !== "assistant" ||
			!message.model ||
			message.model === lastModel
		)
			return;
		lastModel = message.model;
		notify("set_identity", { model: message.model });
	});
	for (const event of host?.extension?.idleEvents ?? [])
		pi.on(event, (e, c) => {
			if (boundChild || isSub(c)) return;
			if (c) ctx = c;
			turnEnded(event, e);
		});
	pi.on("session_shutdown", (_e, c) => {
		if (boundChild) {
			if (nestedPi())
				bindPiChildControls(pi, { sessionManager: piChildManager }, false);
			piChildManager = undefined;
			piChildren?.close();
			child?.stop();
			return;
		}
		if (isSub(c)) return;
		move({ type: "stop" });
		if (processOwners[ownership] === instance) delete processOwners[ownership];
		piChildren?.close();
		clearTimeout(reconnectTimer);
		stopWatchingJobs();
		client.close();
	});
}
