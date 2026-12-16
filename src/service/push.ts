import { createHmac, randomBytes } from "node:crypto";
import { chmod, readFile, writeFile } from "node:fs/promises";
import { driverFor } from "../harnesses/index.ts";
import {
	type Approval,
	type AttentionList,
	type PushPayload,
	type PushSettings,
	type PushSettingsRequest,
	type PushSubscribeRequest,
	TURN_NOTIFY_MODES,
	type TurnNotifyMode,
} from "../http/wire.ts";
import { daemonLog } from "../log.ts";
import { defaultPolicy, isQuiet, pushTTL } from "../push/policy.ts";
import {
	allowedEndpoint,
	encryptPayload,
	generateVapidKeys,
	type VapidKeys,
	vapidAuthorization,
} from "../push/webpush.ts";
import { fail } from "../rpc.ts";
import type { Store } from "../store.ts";
import { shellCommand, toolKind } from "../transcripts/describe.ts";
import { authorize } from "./authorize.ts";
import type { Principal } from "./caller.ts";
import type { EventBus } from "./events.ts";
import {
	type Device,
	OperatorPushQueue,
	type PushItem,
	patchPolicy,
	policyFor,
} from "./operator-push.ts";
import { splitAddress } from "./pool.ts";
import {
	approvalNotice,
	limitNotice,
	securityNotice,
	turnNotice,
	whoOf,
} from "./push-copy.ts";
import type { Registry } from "./registry.ts";

export interface PushOptions {
	attention: () => AttentionList;
	pendingFor: (agent: string) => Approval[];
	store: Store;
	events: EventBus;
	registry: Registry;
	keyFile: string | (() => string);
	send?: (
		url: string,
		init: { method: string; headers: Record<string, string>; body: Uint8Array },
	) => Promise<{ status: number }>;
	now?: () => number;
}

const SUBJECT = "https://github.com/yocontra/pulsar";
const MAX_SUBSCRIPTIONS = 50;

const MODES = new Set<TurnNotifyMode>(TURN_NOTIFY_MODES);
const MAX_REFS = 1000;

function topicOf(p: PushPayload): string {
	const m = /^(agent|turn):([\w-]{1,30})$/.exec(p.tag ?? "");
	if (m) return m[1] === "agent" ? m[2]! : `t${m[2]}`;
	return p.kind;
}

function commandPermission(
	tool: string,
	input: Record<string, unknown>,
	harness?: string,
): boolean {
	const kind = toolKind(tool);
	const acp = "arguments" in input && typeof input.option === "string";
	if (
		acp &&
		typeof input.protocolKind === "string" &&
		input.protocolKind !== "other"
	)
		return input.protocolKind === "execute";
	if (kind === "shell" || (harness === "codex" && tool === "exec")) return true;
	return (
		acp && kind === "other" && Boolean(shellCommand(input.arguments).trim())
	);
}

export class Push {
	private keys: VapidKeys | null = null;
	private readonly o: PushOptions;
	private readonly now: () => number;
	private off: (() => void) | null = null;

	readonly queue: OperatorPushQueue;
	constructor(opts: PushOptions) {
		this.o = opts;
		this.now = opts.now ?? Date.now;
		this.queue = new OperatorPushQueue(
			opts.store,
			this.now,
			() => this.attentionItems(),
			(ep, p) => this.deliver(ep, p),
			(agent) => {
				const remote = splitAddress(agent);
				return Boolean(
					remote &&
						opts.registry.pool?.machine(remote.machineId)?.link !== "tailnet",
				);
			},
		);
	}

	private attentionItems(): PushItem[] {
		const { items, total } = this.o.attention();
		const result: PushItem[] = [];
		for (const item of items) {
			const id = item.agent.id;
			const approvals = this.o.pendingFor(id);
			const questions = this.o.store.all(
				"SELECT id FROM hitl_requests WHERE agent_id=? AND status='pending'",
				id,
			);
			for (const question of questions)
				result.push(
					this.attentionNotice(String(question.id), "questions", id, total),
				);
			if (approvals.length) {
				for (const a of approvals) {
					const ask = (a.kind ?? "permission") !== "permission";
					const shell =
						!ask && commandPermission(a.tool, a.input, item.agent.harness);
					const text = approvalNotice(
						a,
						this.refFor(id),
						driverFor(item.agent.harness)?.label,
					);
					result.push({
						key: `approval:${a.requestId}`,
						category: ask ? "questions" : shell ? "commands" : "permissions",
						agent: id,
						payload: {
							kind: "approval",
							id: a.requestId,
							...(ask && { interaction: true }),
							badge: total,
							...text,
						},
					});
				}
			} else if (!questions.length) {
				const isCommandWait =
					item.kind === "terminal" &&
					(Boolean(item.terminal?.commands?.length) ||
						Boolean(
							item.terminal?.approval &&
								commandPermission(
									item.terminal.approval.tool,
									item.terminal.approval.input,
									item.agent.harness,
								),
						));
				const category =
					item.kind === "asked"
						? "questions"
						: item.kind === "terminal"
							? isCommandWait
								? "commands"
								: "terminal"
							: "permissions";
				result.push(this.attentionNotice(item.id, category, id, total));
			}
		}
		return result;
	}

	private attentionNotice(
		key: string,
		category: "questions" | "terminal" | "permissions" | "commands",
		agent: string,
		badge: number,
	): PushItem {
		const titles = {
			questions: "Answer needed",
			terminal: "Terminal input needed",
			permissions: "Approval needed",
			commands: "Approval needed",
		};
		return {
			key,
			category,
			agent,
			payload: {
				kind: "digest",
				badge,
				title: titles[category],
				body: "Open Pulsar to respond.",
				tag: `agent:${this.refFor(agent)}`,
				url: `/#/a/${encodeURIComponent(agent)}`,
			},
		};
	}

	start() {
		if (this.off) return;
		const events = this.o.events;
		const offs = [
			...(["attention", "approval", "hitl", "pool"] as const).map((e) =>
				events.on(e, () => this.queue.changed()),
			),
			events.on("security", (n) =>
				this.queue.activity({
					key: JSON.stringify([n.kind, n.node, n.at]),
					category: "security",
					payload: {
						kind: "security",
						badge: this.o.registry.needingYou().length,
						...securityNotice(n),
					},
				}),
			),
			events.on("limit", (w) =>
				this.queue.activity({
					key: JSON.stringify([
						"limit",
						w.harness,
						w.label,
						w.level,
						w.resetsAt,
					]),
					category: "limit",
					payload: {
						kind: "limit",
						level: w.level,
						...(w.reached && { reached: true }),
						...limitNotice(
							w,
							driverFor(w.harness)?.label ?? w.harness,
							null,
							this.now(),
						),
					},
				}),
			),
			events.on("notify", (n) => {
				const ref = this.refFor(n.agentId);
				const text = turnNotice(
					n.kind,
					n.agentId,
					whoOf(this.o.registry, n.agentId),
					ref,
					n.summary,
					n.at,
				);
				this.queue.activity({
					key: JSON.stringify([n.kind, n.agentId, n.at]),
					category: n.kind,
					agent: n.agentId,
					payload: {
						kind: n.kind,
						ref,
						...text,
						...(n.title && n.body && { title: n.title, body: n.body }),
						...(this.o.registry.needsYou(n.agentId) && { tag: `turn:${ref}` }),
					},
				});
			}),
		];
		this.off = () => {
			for (const off of offs) off();
		};
		this.queue.start();
	}

	private readonly refKey = randomBytes(32);
	private refs = new Map<string, string>();

	private refFor(agentId: string): string {
		const ref = createHmac("sha256", this.refKey)
			.update(agentId)
			.digest("base64url")
			.slice(0, 22);
		this.refs.delete(ref);
		this.refs.set(ref, agentId);
		if (this.refs.size > MAX_REFS) {
			const first = this.refs.keys().next().value;
			if (first !== undefined) this.refs.delete(first);
		}
		return ref;
	}

	turnAgent(p: Principal, ref: string): { agentId: string } {
		authorize(p, "push.subscribe");
		const agentId = this.refs.get(ref);
		if (!agentId) fail("not_found", "that notification is too old");
		return { agentId };
	}

	hasSubscriptions(): boolean {
		return this.o.store.one("SELECT 1 FROM push_subscriptions LIMIT 1") != null;
	}

	stop() {
		this.queue.stop();
		this.off?.();
		this.off = null;
	}

	private vapid(): Promise<VapidKeys> {
		if (this.keys) return Promise.resolve(this.keys);
		this.loading ??= this.loadVapid().finally(() => {
			this.loading = null;
		});
		return this.loading;
	}

	private loading: Promise<VapidKeys> | null = null;

	private async loadVapid(): Promise<VapidKeys> {
		const file =
			typeof this.o.keyFile === "function" ? this.o.keyFile() : this.o.keyFile;
		try {
			this.keys = JSON.parse(await readFile(file, "utf8")) as VapidKeys;
			return this.keys;
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
		}
		const keys = generateVapidKeys();
		try {
			await writeFile(file, `${JSON.stringify(keys)}\n`, {
				mode: 0o600,
				flag: "wx",
			});
			await chmod(file, 0o600);
			this.keys = keys;
			return keys;
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code === "EEXIST") {
				this.keys = JSON.parse(await readFile(file, "utf8")) as VapidKeys;
				return this.keys;
			}
			throw e;
		}
	}

	async publicKey(p: Principal): Promise<string> {
		authorize(p, "push.subscribe");
		return (await this.vapid()).publicKey;
	}

	subscribe(
		p: Principal,
		sub: PushSubscribeRequest,
		opts: { passkeySession?: boolean } = {},
	) {
		authorize(p, "push.subscribe");
		if (!allowedEndpoint(sub.endpoint))
			fail(
				"bad_request",
				"not a known push service (Apple, Google, Mozilla, Microsoft)",
			);
		const login = p.kind === "human" ? p.login : "terminal";
		const store = this.o.store;
		const known = store.one(
			"SELECT 1 FROM push_subscriptions WHERE endpoint = ?",
			sub.endpoint,
		);
		if (!known && this.count() >= MAX_SUBSCRIPTIONS) {
			store.run(
				`DELETE FROM push_subscriptions WHERE endpoint IN
				 (SELECT endpoint FROM push_subscriptions WHERE failures > 0 AND passkey_session = 0
				  ORDER BY failures DESC, created_at LIMIT 1)`,
			);
			if (this.count() >= MAX_SUBSCRIPTIONS)
				fail(
					"rate_limited",
					"This machine already has too many notification subscriptions.",
				);
		}
		store.run(
			`INSERT INTO push_subscriptions (endpoint, p256dh, auth, login, created_at, passkey_session,command_approvals,policy,zone_known)
			 VALUES (?, ?, ?, ?, ?, ?,1,?,?)
			 ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, failures = 0,
			   passkey_session = MAX(passkey_session, excluded.passkey_session)`,
			sub.endpoint,
			sub.keys.p256dh,
			sub.keys.auth,
			login,
			this.now(),
			opts.passkeySession ? 1 : 0,
			JSON.stringify(
				defaultPolicy(
					sub.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
				),
			),
			Number(Boolean(sub.timeZone)),
		);
		this.queue.changed();
		if (!known)
			this.o.events.emit("security", {
				kind: "push-subscribed",
				message: `Notifications turned on for a browser (${new URL(sub.endpoint).hostname}) on ${this.o.registry.machine}`,
				node: this.o.registry.machine,
				at: this.now(),
			});
	}

	unsubscribe(p: Principal, endpoint: string) {
		authorize(p, "push.subscribe");
		this.o.store.run(
			"DELETE FROM push_subscriptions WHERE endpoint = ?",
			endpoint,
		);
	}

	settings(p: Principal, req: PushSettingsRequest): PushSettings {
		authorize(p, "push.subscribe");
		const store = this.o.store;
		const turns =
			req.turns !== undefined && MODES.has(req.turns) ? req.turns : undefined;
		const sets: string[] = [];
		const vals: (string | number)[] = [];
		if (turns !== undefined) {
			sets.push("turns = ?");
			vals.push(turns);
		}
		for (const [col, val] of [
			["in_app", req.inApp],
			["previews", req.previews],
		] as const) {
			if (typeof val === "boolean") {
				sets.push(`${col} = ?`);
				vals.push(val ? 1 : 0);
			}
		}
		const device = store.one(
			"SELECT * FROM push_subscriptions WHERE endpoint=?",
			req.endpoint,
		) as unknown as Device | undefined;
		const policy = device
			? patchPolicy(device, req)
			: defaultPolicy(
					req.deviceZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
				);
		if (policy.start === policy.end)
			fail("bad_request", "Delivery hours need different start and end times.");
		if (
			device &&
			!device.zone_known &&
			(req.deviceZone || req.policy?.timeZone)
		) {
			device.zone_known = 1;
			sets.push("zone_known = 1");
		}
		if (device && JSON.stringify(policy) !== device.policy) {
			sets.push("policy = ?", "command_approvals = ?");
			vals.push(JSON.stringify(policy), Number(policy.categories.commands));
		}
		if (sets.length > 0)
			store.run(
				`UPDATE push_subscriptions SET ${sets.join(", ")} WHERE endpoint = ?`,
				...vals,
				req.endpoint,
			);
		const r = store.one(
			"SELECT turns, in_app, previews, command_approvals FROM push_subscriptions WHERE endpoint = ?",
			req.endpoint,
		);
		if (sets.length) this.queue.changed();
		if (!r)
			return {
				subscribed: false,
				policy,
				nextSendAt: null,
				chosen: false,
				turns: turns ?? "off",
				inApp: req.inApp ?? true,
				previews: req.previews ?? true,
				commandApprovals: req.commandApprovals ?? false,
			};
		const mode = r.turns as TurnNotifyMode | null;
		return {
			subscribed: true,
			policy,
			nextSendAt: device ? this.queue.deadline(device, policy) : null,
			chosen: mode !== null && MODES.has(mode),
			turns: mode !== null && MODES.has(mode) ? mode : "off",
			inApp: Number(r.in_app) !== 0,
			previews: Number(r.previews) !== 0,
			commandApprovals: Number(r.command_approvals) === 1,
		};
	}

	count(): number {
		return Number(
			this.o.store.one("SELECT COUNT(*) AS n FROM push_subscriptions")!.n,
		);
	}

	private async deliver(
		endpoint: string,
		payload: PushPayload,
	): Promise<number> {
		const r = this.o.store.one(
			"SELECT * FROM push_subscriptions WHERE endpoint=?",
			endpoint,
		);
		if (!r) return 0;
		const topic = topicOf(payload);
		// Installed workers may still be on an older build. Their approval envelope
		// already supports display text, a badge, and an explicit tap destination.
		const wire =
			payload.kind === "digest"
				? { ...payload, kind: "approval", id: "operator-summary" }
				: payload;
		const body = Buffer.from(JSON.stringify(wire));
		const keys = await this.vapid();
		const send =
			this.o.send ??
			((url, init) =>
				fetch(url, {
					...init,
					body: new Uint8Array(init.body) as Uint8Array<ArrayBuffer>,
					signal: AbortSignal.timeout(10_000),
					redirect: "manual",
				}));
		let sent = 0;
		try {
			const policy = policyFor(r as unknown as Device);
			const now = this.now();
			if (isQuiet(policy, now)) return 0;
			const res = await send(endpoint, {
				method: "POST",
				headers: {
					Authorization: vapidAuthorization(
						keys,
						endpoint,
						SUBJECT,
						this.now(),
					),
					"Content-Encoding": "aes128gcm",
					"Content-Type": "application/octet-stream",
					TTL: String(pushTTL(policy, now)),
					Urgency: payload.kind === "finished" ? "normal" : "high",
					Topic: topic,
				},
				body: encryptPayload(
					{
						endpoint,
						keys: { p256dh: String(r.p256dh), auth: String(r.auth) },
					},
					body,
				),
			});
			const resBody = (res as { body?: { cancel?: () => Promise<void> } }).body;
			await resBody?.cancel?.().catch(() => {});
			if (res.status === 404 || res.status === 410) this.drop(endpoint);
			else if (res.status >= 200 && res.status < 300) {
				sent++;
				this.mark(endpoint, true);
			} else if (
				res.status >= 400 &&
				res.status < 500 &&
				res.status !== 408 &&
				res.status !== 429
			)
				this.mark(endpoint, false);
		} catch (e) {
			let host = endpoint;
			try {
				host = new URL(endpoint).host;
			} catch {}
			daemonLog(`push to ${host} failed: ${(e as Error).message}`);
		}
		return sent;
	}

	private drop(endpoint: string) {
		this.o.store.db
			.prepare("DELETE FROM push_subscriptions WHERE endpoint = ?")
			.run(endpoint);
	}

	private mark(endpoint: string, ok: boolean) {
		if (ok) {
			this.o.store.db
				.prepare(
					"UPDATE push_subscriptions SET last_ok_at = ?, failures = 0 WHERE endpoint = ?",
				)
				.run(this.now(), endpoint);
		} else {
			this.o.store.db
				.prepare(
					"UPDATE push_subscriptions SET failures = failures + 1 WHERE endpoint = ?",
				)
				.run(endpoint);
		}
		this.o.store.db
			.prepare("DELETE FROM push_subscriptions WHERE failures >= 20")
			.run();
	}
}
