import type {
	PushPayload,
	PushSettingsRequest,
	TurnNotifyMode,
} from "../http/wire.ts";
import { daemonLog } from "../log.ts";
import {
	defaultPolicy,
	isQuiet,
	nextAllowed,
	normalizePolicy,
	type PushCategory,
	type PushPolicy,
} from "../push/policy.ts";
import type { Store } from "../store.ts";
import { generic } from "./push-copy.ts";

export interface Device {
	endpoint: string;
	policy: string | null;
	turns: TurnNotifyMode | null;
	command_approvals: number;
	previews: number;
	last_attempt: number | null;
	batch_start: number | null;
	zone_known: number;
}

export function policyFor(device: Device): PushPolicy {
	if (device.policy) return normalizePolicy(JSON.parse(device.policy));
	const policy = defaultPolicy(
		Intl.DateTimeFormat().resolvedOptions().timeZone,
	);
	policy.categories.commands = Boolean(device.command_approvals);
	setTurnCategories(policy, device.turns);
	return policy;
}

function setTurnCategories(policy: PushPolicy, mode: TurnNotifyMode | null) {
	policy.categories.failed =
		mode === "both" || mode === "notify" || mode === "errors";
}

export function patchPolicy(device: Device, req: PushSettingsRequest) {
	const current = policyFor(device);
	if (req.turns !== undefined) setTurnCategories(current, req.turns);
	if (req.commandApprovals !== undefined)
		current.categories.commands = req.commandApprovals;
	const p = {
		...current,
		...req.policy,
		categories: { ...current.categories, ...req.policy?.categories },
	};
	if (p.followDevice && req.deviceZone) p.timeZone = req.deviceZone;
	return p;
}

export interface PushItem {
	key: string;
	category: PushCategory;
	agent?: string;
	payload: PushPayload;
}

const DAY_MS = 24 * 60 * 60_000;

function actionable(c: PushCategory) {
	return c === "questions" || c === "permissions" || c === "commands";
}

function display(
	items: PushItem[],
	device: Device,
	badge: number,
): PushPayload {
	const requests = items.filter((i) => actionable(i.category));
	const agents = new Set(requests.map((i) => i.agent));
	const relevant = items.filter(
		(i) => i.category !== "failed" || !agents.has(i.agent),
	);
	if (relevant.length === 1) {
		const source = relevant[0]!.payload;
		const p: PushPayload =
			(source.kind === "finished" || source.kind === "failed") &&
			device.turns === "both"
				? { ...source, sound: true }
				: source;
		if (!device.previews && p.kind !== "digest") {
			const kind =
				p.kind === "approval"
					? p.interaction
						? "question"
						: "approval"
					: p.kind;
			return {
				...p,
				...generic(kind, { title: "", body: "", tag: p.tag!, url: p.url! }),
			};
		}
		return p;
	}
	const updates = relevant.length - requests.length;
	const count = (n: number, noun: string) =>
		`${n} ${noun}${n === 1 ? "" : "s"}`;
	return {
		kind: "digest",
		badge,
		tag: "operator-digest",
		url: requests.length ? "/#/needs" : "/",
		title: requests.length
			? count(requests.length, "request") +
				" from " +
				count(agents.size, "agent")
			: count(updates, "activity update"),
		body:
			requests.length && updates
				? `${count(updates, "other update")}. Open Pulsar to review.`
				: "Open Pulsar to review.",
	};
}

interface QueueRow {
	item: string;
	category: PushCategory;
	agent: string | null;
	payload: string | null;
	queued: number;
	delivered: number;
}

export class OperatorPushQueue {
	private timer?: ReturnType<typeof setTimeout>;
	private running = false;
	private active = false;
	private readonly store: Store;
	private readonly now: () => number;
	private readonly attention: () => PushItem[];
	private readonly unavailable: (agent: string) => boolean;
	private readonly staleActivity: (row: {
		category: PushCategory;
		agent: string | null;
	}) => boolean;
	private readonly send: (
		endpoint: string,
		payload: PushPayload,
	) => Promise<number>;
	constructor(
		store: Store,
		now: () => number,
		attention: () => PushItem[],
		send: OperatorPushQueue["send"],
		unavailable: (agent: string) => boolean = () => false,
		staleActivity: (row: {
			category: PushCategory;
			agent: string | null;
		}) => boolean = () => false,
	) {
		this.store = store;
		this.now = now;
		this.attention = attention;
		this.send = send;
		this.unavailable = unavailable;
		this.staleActivity = staleActivity;
	}

	start() {
		this.active = true;
		this.changed();
	}
	stop() {
		this.active = false;
		clearTimeout(this.timer);
	}
	changed() {
		if (!this.active || this.running) return;
		clearTimeout(this.timer);
		this.timer = setTimeout(() => void this.tick(), 0);
		this.timer.unref?.();
	}
	private devices() {
		return this.store.all(
			`SELECT endpoint, policy, turns, command_approvals, previews, last_attempt,
			batch_start, zone_known FROM push_subscriptions`,
		) as unknown as Device[];
	}
	private insert(d: Device, item: PushItem, now: number) {
		// Rebuild pending request text from live state at delivery time.
		const payload = actionable(item.category)
			? null
			: JSON.stringify(item.payload);
		this.store.run(
			"INSERT OR IGNORE INTO operator_push_queue(endpoint,item,category,agent,payload,queued) VALUES(?,?,?,?,?,?)",
			d.endpoint,
			item.key,
			item.category,
			item.agent ?? null,
			payload,
			now,
		);
	}
	private openBatch(d: Device, now: number) {
		if (d.batch_start !== null) return;
		d.batch_start = now;
		this.store.run(
			"UPDATE push_subscriptions SET batch_start=? WHERE endpoint=?",
			now,
			d.endpoint,
		);
	}

	activity(item: PushItem) {
		const now = this.now();
		this.store.transaction(() => {
			for (const device of this.devices()) {
				const policy = policyFor(device);
				if (
					!policy.categories[item.category] ||
					(policy.quiet && !device.zone_known) ||
					isQuiet(policy, now)
				)
					continue;
				this.insert(device, item, now);
				this.openBatch(device, now);
			}
		});
		this.changed();
	}
	deadline(d: Device, p: PushPolicy) {
		if (d.batch_start === null || (p.quiet && !d.zone_known)) return null;
		const ms = p.minutes * 60000;
		const collected = isQuiet(p, d.batch_start)
			? nextAllowed(p, d.batch_start)
			: d.batch_start + ms;
		return nextAllowed(
			p,
			Math.max(collected, (d.last_attempt ?? -ms) + ms, this.now()),
		);
	}
	private collect(
		device: Device,
		policy: PushPolicy,
		attention: PushItem[],
		live: Map<string, PushItem>,
		now: number,
	) {
		const rows = this.store.all(
			"SELECT item,category,agent,payload,queued,delivered FROM operator_push_queue WHERE endpoint=?",
			device.endpoint,
		) as unknown as QueueRow[];
		const existing = new Set<string>();
		const batch: Array<PushItem | QueueRow> = [];
		let oldest = now;

		for (const row of rows) {
			existing.add(row.item);
			const current = live.get(row.item);
			const action = actionable(row.category);
			const expired = now - row.queued >= DAY_MS;
			if (!current && action && row.agent && this.unavailable(row.agent))
				continue;
			if (row.delivered && (current || !expired)) continue;
			if (
				!policy.categories[row.category] ||
				(action ? !current : expired || this.staleActivity(row))
			) {
				this.store.run(
					"DELETE FROM operator_push_queue WHERE endpoint=? AND item=?",
					device.endpoint,
					row.item,
				);
				continue;
			}
			oldest = Math.min(oldest, row.queued);
			batch.push(current ?? row);
		}
		for (const item of attention) {
			if (existing.has(item.key) || !policy.categories[item.category]) continue;
			this.insert(device, item, now);
			batch.push(item);
		}
		if (batch.length) this.openBatch(device, oldest);
		else if (device.batch_start !== null)
			this.store.run(
				"UPDATE push_subscriptions SET batch_start=NULL WHERE endpoint=?",
				device.endpoint,
			);
		return batch;
	}

	private markSent(endpoint: string, items: PushItem[]) {
		this.store.transaction(() => {
			for (const item of items) {
				const sql = actionable(item.category)
					? "UPDATE operator_push_queue SET delivered=1 WHERE endpoint=? AND item=?"
					: "DELETE FROM operator_push_queue WHERE endpoint=? AND item=?";
				this.store.run(sql, endpoint, item.key);
			}
			this.store.run(
				"UPDATE push_subscriptions SET batch_start=(SELECT MIN(queued) FROM operator_push_queue WHERE endpoint=? AND delivered=0) WHERE endpoint=?",
				endpoint,
				endpoint,
			);
		});
	}

	async tick() {
		if (this.running || !this.active) return;
		clearTimeout(this.timer);
		this.running = true;
		let next = Infinity;
		try {
			const devices = this.devices();
			if (!devices.length) return;
			const attention = this.attention();
			const live = new Map(attention.map((i) => [i.key, i]));
			for (const device of devices) {
				if (!this.active) return;
				const now = this.now();
				const p = policyFor(device);
				const batch = this.store.transaction(() =>
					this.collect(device, p, attention, live, now),
				);
				if (!batch.length) continue;
				const due = this.deadline(device, p);
				if (due === null) continue;
				if (due > now) {
					next = Math.min(next, due);
					continue;
				}
				const items = batch.map((item) =>
					"key" in item
						? item
						: {
								key: item.item,
								category: item.category,
								agent: item.agent ?? undefined,
								payload: JSON.parse(item.payload!) as PushPayload,
							},
				);
				this.store.run(
					"UPDATE push_subscriptions SET last_attempt=? WHERE endpoint=?",
					now,
					device.endpoint,
				);
				const sent = await this.send(
					device.endpoint,
					display(items, device, attention.length),
				);
				if (!this.active) return;
				if (sent) this.markSent(device.endpoint, items);
				// Refresh all live state after the asynchronous provider call.
				next = now;
				break;
			}
		} catch (e) {
			daemonLog(`operator push: ${String(e)}`);
			next = this.now() + 60000;
		} finally {
			this.running = false;
			if (this.active && Number.isFinite(next)) {
				this.timer = setTimeout(
					() => void this.tick(),
					Math.max(0, next - this.now()),
				);
				this.timer.unref?.();
			}
		}
	}
}
