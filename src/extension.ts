import { fileURLToPath } from "node:url";
import { DaemonClient } from "./client.ts";
import { registerExtensionControls } from "./extension-controls.ts";
import {
	type PlanReviewEvent,
	planPrompt,
	type Relay,
	type RelayResult,
	relayUi,
} from "./extension-interactions.ts";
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
		// A stale context (pi, after a session switch) throws.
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
		// A stale context (pi, after a session switch) throws.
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

export default function pulsarExtension(
	pi: HostApi,
	opts: {
		jobPollMs?: number;
		/** How long a run omp said continues may stay quiet before it counts as ended. */
		continueGraceMs?: number;
		/** How long background bash jobs that can resume a paused run keep it busy. */
		bashGraceMs?: number;
	} = {},
) {
	const jobPollMs = opts.jobPollMs ?? 3000;
	const continueGraceMs = opts.continueGraceMs ?? 120_000;
	const bashGraceMs = opts.bashGraceMs ?? 300_000;
	// The executable path too: a host built as one Bun binary (omp) has only
	// `bun /$bunfs/root/<entry>` in its argv.
	const host = extensionHostFor(
		[process.execPath, process.argv0, ...process.argv].join(" "),
	);
	const harness = host?.id ?? "unknown";
	// Managed pi/OMP already receive Pulsar through their ACP connection.
	// A CLI independently started inside one of their tools still registers.
	if (
		process.env[ACP_IDENTITY_ENV] &&
		((harness === "omp" && process.argv[2] === "acp") ||
			/(?:^|[\\/])pi-acp(?:[\\/]|$)/.test(process.argv[1] ?? ""))
	)
		return;
	const child = harness === "omp" ? ompChildMessaging(pi) : null;
	// pi-subagents loads extensions inside the same process for each child.
	// Only the top-level host instance may register this PID or its MCP server.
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
			boundChild && !stopped && c.sessionManager === piChildManager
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
	let stopped = false;
	// The host session's id: the agent id is the pid, so this is what lets
	// tracked messages follow a restarted (resumed) session.
	let resumeKey: string | undefined;
	let sessionFile: string | undefined;
	// The host session's name, as last reported (sent again with each hello).
	let named: { name: string; source: "user" | "auto" } | null = null;

	const registration = async (): Promise<Registration> => {
		const cwd = process.cwd();
		const git = await gitInfoAsync(cwd, { lane: "user" });
		return {
			harness,
			// pid-based identity: the MCP server finds the same pid as its parent.
			sessionId: null,
			pid: process.pid,
			cwd,
			project: git.project,
			branch: git.branch,
			tags: [...autoTags(harness, git), ...envTags()],
			role: "extension",
			capabilities: hostToolsRegistered ? ["steer", "inbox"] : ["steer"],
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

	// Acks lost with a dropped connection; each is sent once more after reconnect.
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
		if (stopped) return;
		await client.connect(true);
		try {
			const reg = await registration();
			if (stopped) return client.close();
			const hello = await client.call<{ agent: PublicAgent }>("hello", {
				protocol: PROTOCOL_VERSION,
				version: VERSION,
				registration: reg,
			});
			boundAgent = hello.agent;
			piChildren?.connected();
			if (stopped) return client.close();
			const model = ctx?.model?.id;
			if (model) notify("set_identity", { model });
		} catch (e) {
			// Refused: close this connection, never keep it open while retrying.
			client.close();
			throw e;
		}
		for (const id of pendingAcks) ack(id, false);
		pendingAcks.clear();
		// A new daemon (restart, upgrade) knows nothing of a turn in progress.
		if (!status) {
			try {
				status =
					ctx?.isIdle?.() === false || backgroundWork(ctx) > 0
						? "busy"
						: "idle";
			} catch {
				status = "idle";
			}
		}
		await client.call("set_status", { status }).catch(() => {});
	}

	// One reconnect loop at a time, backing off exponentially (with jitter);
	// a refused hello (session claimed by another process) backs off longer.
	let reconnecting = false;
	let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
	let failures = 0;
	function reconnectLater() {
		if (stopped || reconnecting) return;
		reconnecting = true;
		const base = Math.min(500 * 2 ** failures, 30_000);
		reconnectTimer = setTimeout(
			() => {
				reconnectTimer = null;
				connect()
					.then(() => {
						failures = 0;
						reconnecting = false;
					})
					.catch((e) => {
						failures +=
							(e as { code?: string }).code === "session_claimed" ? 3 : 1;
						failures = Math.min(failures, 10);
						reconnecting = false;
						reconnectLater();
					});
			},
			base / 2 + Math.random() * (base / 2),
		).unref();
	}

	client.onClose(() => {
		boundAgent = null;
		piChildren?.disconnected();
		reconnectLater();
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
			await deliverExtensionMessage(pi, message, text);
			ack(message.id, true);
		} catch (e) {
			// The daemon puts it back in the inbox.
			client
				.call("nack", { messageId: message.id, reason: (e as Error).message })
				.catch(() => {});
		}
	});

	// Interactions: host dialogs race the app (first answer wins). The daemon
	// answers null at once when nobody could answer from the app.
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

	// omp's plan review: a real API (resolvePlanReview), raced the same way.
	const reviews = new Map<string, string>();
	pi.on("plan_review_requested", (event, c) => {
		if (boundChild || isSub(c)) return;
		const e = event as PlanReviewEvent;
		const prompt = planPrompt(e);
		if (!prompt || !e.reviewId || !c?.resolvePlanReview) return;
		const ref = `plan-${e.reviewId}`.replace(/[^\w-]/g, "").slice(0, 64);
		reviews.set(e.reviewId, ref);
		// Not awaited: omp waits for handlers before it can resolve the review.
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

	// Stop: the newest handler context (pi marks older ones stale after a
	// session switch or reload, and a stale one throws).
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
	// Renames: pi announces them; omp's generated title lands mid-turn, so
	// the name is also read again when a turn ends.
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
			// A new session with no name yet (`/new`): the old name goes.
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

	registerExtensionControls(client, harness, pi, () => ctx);

	// The status last reported; sent again after each (re)connect.
	let status: "busy" | "idle" | null = null;
	const setStatus = (next: "busy" | "idle") => {
		if (next === status) return;
		status = next;
		traceStatus(`${harness} pid ${process.pid} -> ${next}`);
		notify("set_status", { status: next });
	};

	// A run omp paused stays busy: until its next loop starts, until its jobs
	// finish (checked every few seconds), or at the latest after a grace
	// period (a run a session switch abandoned sends no final `agent_end`).
	let jobsTimer: ReturnType<typeof setInterval> | null = null;
	let graceTimer: ReturnType<typeof setTimeout> | null = null;
	// When the run paused awaiting background work (0: not paused that way).
	let awaitingSince = 0;
	const stopWatchingJobs = () => {
		if (jobsTimer) clearInterval(jobsTimer);
		if (graceTimer) clearTimeout(graceTimer);
		jobsTimer = graceTimer = null;
		awaitingSince = 0;
	};
	/**
	 * Background work that keeps the agent busy now: subagents and evals; a
	 * paused run's bash jobs too (it resumes when they finish), for a while
	 * only, since a dev server never finishes.
	 */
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
		setStatus("busy");
		if (jobsTimer) return;
		// While the timer runs the status stays busy, so a tick only acts at zero.
		jobsTimer = setInterval(settle, jobPollMs);
		jobsTimer.unref?.();
	};
	/** Ends a continued run that went quiet; a loop still streaming is not quiet. */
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
	/** A host event that may end the turn: `endKind` says whether the run goes on. */
	const turnEnded = (event: string, payload: unknown) => {
		const kind = endKind(payload);
		traceStatus(`${harness} ${event} ${kind}`);
		if (kind === "continues") {
			// The session's own next loop follows (retry, compaction, reminder).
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
			// The task loop must start even if the daemon is unavailable.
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
						if (stopped || !client.connected || !boundAgent)
							throw new Error("Pulsar session is disconnected.");
						return client.call(method, params, timeoutMs);
					},
				},
				(context) =>
					boundParent &&
					!stopped &&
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
			} catch {
				// A `pulsar` entry in mcp.json takes precedence; that is fine.
			}
		}
		if (!client.connected && !reconnecting)
			await connect().catch(() => reconnectLater());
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
	// Report the model after each reply, so `model=…` selectors find this agent.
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
	// Any shutdown ends this instance: pi disposes the session and loads the
	// extension again for the next one (`/new`, `/resume`, `/fork`, `/reload`);
	// omp emits it only on exit. A connection left open would linger as a
	// retired one and, once closed, reconnect and take pushes back.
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
		stopped = true;
		if (processOwners[ownership] === instance) delete processOwners[ownership];
		piChildren?.close();
		if (reconnectTimer) clearTimeout(reconnectTimer);
		stopWatchingJobs();
		client.close();
	});
}
