import { createHash, randomBytes } from "node:crypto";
import { parseAddress, selectAddr } from "../address.ts";
import { agentAddr } from "../agent-addr.ts";
import { driverFor } from "../harnesses/index.ts";
import type {
	AgentChecklistItem,
	AgentChecklistSummary,
	AgentRow,
	AgentSort,
	ControlResult,
	DryRun,
	FacetKey,
	Feature,
	Hello,
	MachineCount,
	ReceiptRow,
	ReceiptsPage,
	SendDone,
	SendRequest,
	SessionChatMessage,
	SessionElevationInfo,
	SessionViewerInfo,
	ShareLinkInfo,
	SharingGrantInfo,
	SharingRole,
	TreeGroup,
	TreeSort,
} from "../http/wire.ts";
import { fail, RpcError } from "../rpc.ts";
import type { Store } from "../store.ts";
import {
	type Agent,
	FED_PROTOCOL,
	isFolderGuess,
	type Priority,
	type Receipt,
	type ReceiptState,
} from "../types.ts";
import { validImageRefs, withUploadedImagePaths } from "../upload-images.ts";
import { VERSION } from "../version.ts";
import type { VerifiedUser } from "./acting.ts";
import { authorize } from "./authorize.ts";
import { OPERATOR_ID, type Principal, principalLabel } from "./caller.ts";
import { LIMITS } from "./limits.ts";
import type { Mailbox } from "./mailbox.ts";
import { isRemote, splitAddress, splitSubagentId } from "./pool.ts";
import { type UserPreferenceEntry, UserPreferences } from "./preferences.ts";
import type { Registry } from "./registry.ts";
import { archiveAddress, type SessionHistory } from "./session-history.ts";
import { SessionPresenceTracker } from "./session-presence.ts";
import type { SessionSharing, SharingState } from "./sharing.ts";
import { forParentBody, type Subagents } from "./subagents.ts";
import { defined, delivered, normalPriority } from "./util.ts";
import { type Views, wakeTotals } from "./views.ts";

export type UserSendInput = SendRequest;

const CLIENT_ID_TTL_MS = 10 * 60_000;
const MAX_CLIENT_IDS = 2000;
export type DryRunResult = DryRun;
export type SendResult = SendDone;

const FEATURES: Feature[] = [
	"session-sharing",
	"catch-up",
	"tree",
	"facets",
	"send",
	"events",
	"transcripts",
	"receipts",
	"approvals",
	"push",
	"stop",
	"subagents",
	"hosted",
	"usage",
	"attachments",
	"launch",
	"git",
	"issues",
	"prreview",
	"diagnostics",
	"rooms",
	"lanes",
	"hitl",
	"guardrails",
];

interface ResolveToken {
	login: string;
	key: string;
	ids: Set<string>;
	expiresAt: number;
}

const PREVIEW = 20;
const RECEIPTS_INLINE = 50;

function normalizeSendTarget(to: string): string {
	const trimmed = to.trim();
	if (!trimmed) return to;
	if (
		/^(?:select|agent|room|lane|schedule|operator):|^operator$/.test(trimmed)
	) {
		return trimmed;
	}
	return selectAddr(trimmed);
}

function trimMap<K, V>(map: Map<K, V>, max: number) {
	while (map.size > max) {
		const first = map.keys().next().value;
		if (first === undefined) break;
		map.delete(first);
	}
}

export class AppApi {
	private readonly history: SessionHistory;
	private readonly archivedModel: (agent: Agent) => string | null;
	private readonly registry: Registry;
	private readonly store: Store;
	private readonly mailbox: Mailbox;
	readonly views: Views;
	private readonly machine: () => { id: string; name: string };
	private readonly subagents: Subagents;
	private readonly forwardedAttachments: (
		login: string,
		parent: string,
		child: string,
		refs: string[],
		session?: string,
	) => Promise<string[]>;
	checklistFor: (agentId: string) => AgentChecklistItem[] | undefined = () =>
		undefined;
	extraFeatures: () => Feature[] = () => [];
	private tokens = new Map<string, ResolveToken>();
	private sent = new Map<string, { at: number; result: Promise<SendResult> }>();
	onOperatorSend: (agentIds: string[]) => void = () => {};
	sharing: SessionSharing | null = null;
	sessionPresence: SessionPresenceTracker;
	preferences: UserPreferences;

	constructor(deps: {
		history: SessionHistory;
		archivedModel: (agent: Agent) => string | null;
		registry: Registry;
		store: Store;
		mailbox: Mailbox;
		views: Views;
		machine: () => { id: string; name: string };
		subagents: Subagents;
		forwardedAttachments: AppApi["forwardedAttachments"];
		sharing?: SessionSharing;
		sessionPresence?: SessionPresenceTracker;
		preferences?: UserPreferences;
	}) {
		this.history = deps.history;
		this.archivedModel = deps.archivedModel;
		this.subagents = deps.subagents;
		this.forwardedAttachments = deps.forwardedAttachments;
		this.registry = deps.registry;
		this.store = deps.store;
		this.mailbox = deps.mailbox;
		this.views = deps.views;
		this.machine = deps.machine;
		this.sharing = deps.sharing ?? null;
		this.sessionPresence = deps.sessionPresence ?? new SessionPresenceTracker();
		this.preferences = deps.preferences ?? new UserPreferences(deps.store);
	}

	hello(p: Principal): Omit<Hello, "appUrl"> {
		authorize(p, "hello");
		const { id, name } = this.machine();
		const workers = [
			name,
			...(this.registry.pool?.machines() ?? [])
				.filter((m) => m.link === "tailnet" && m.machineId !== id)
				.map((m) => m.name),
		];
		return {
			version: VERSION,
			machineId: id,
			machine: name,
			fedProtocol: FED_PROTOCOL,
			features: [...FEATURES, ...this.extraFeatures()],
			...defined({
				you:
					p.kind === "human"
						? { login: p.login, node: p.node, ...defined({ name: p.name }) }
						: undefined,
			}),
			workers,
			machines: workers.length,
			agents:
				this.registry.live().length +
				this.registry.remoteAgents().filter((a) => a.status !== "gone").length,
			firstRun: this.registry.all().length === 0,
		};
	}

	async agent(p: Principal, id: string): Promise<AgentRow> {
		authorize(p, "agents");
		const current = () =>
			this.registry.find(id) ??
			(id === OPERATOR_ID ? this.registry.operator() : undefined);
		let agent = current();
		if (agent) this.history.remember(agent);
		if (agent && agent.status !== "gone") return this.views.row(agent);
		const parts = splitAddress(id);
		const pool = this.registry.pool;
		if (
			parts &&
			parts.machineId !== this.machine().id &&
			pool?.savedAgent &&
			!parts.localId.includes("/") &&
			(!agent || pool.machine(parts.machineId)?.link === "tailnet")
		) {
			try {
				return await pool.savedAgent(id, p);
			} catch (e) {
				if (
					!agent ||
					!(e instanceof RpcError) ||
					(e.code !== "not_found" && e.code !== "unsupported")
				)
					throw e;
				return this.views.row(agent);
			}
		}
		const saved = await this.history.resolve(
			(agent && archiveAddress(agent)) || id,
		);
		agent = current();
		if (agent && agent.status !== "gone") return this.views.row(agent);
		if (!saved) {
			if (agent) return this.views.row(agent);
			fail("not_found", `no agent ${id}`);
		}
		const live = this.registry.live();
		const alreadyOpen = live.some((a) => archiveAddress(a) === saved.id);
		const row = this.views.row({
			...saved,
			id: agent?.id ?? saved.id,
			model: this.archivedModel(saved) ?? saved.model,
		});
		if (row.capabilities)
			row.capabilities.resume = !!(
				!alreadyOpen &&
				saved.cwd &&
				saved.sessionId &&
				(saved.meta.acp === "1"
					? saved.meta.acpResume === "1"
					: driverFor(saved.harness)?.nativeResume?.valid(saved.sessionId))
			);
		const openSessions = saved.cwd
			? live
					.filter(
						(a) =>
							a.id !== saved.id &&
							!a.meta.subagentOf &&
							a.harness === saved.harness &&
							a.cwd === saved.cwd &&
							!isFolderGuess(a) &&
							archiveAddress(a),
					)
					.map(({ id, name }) => ({ id, name }))
			: [];
		const children = await this.subagents
			.list(saved.id, p, true)
			.catch(() => null);
		agent = current();
		if (agent && agent.status !== "gone") return this.views.row(agent);
		return {
			...row,
			archived: true,
			...(children?.total
				? {
						subagents: {
							total: children.total,
							running: 0,
							done: children.total,
						},
					}
				: {}),
			wake: "refuses",
			...(openSessions.length ? { openSessions } : {}),
		};
	}

	tree(
		p: Principal,
		q: {
			group?: TreeGroup;
			filter?: string;
			sort?: TreeSort;
			cursor?: string;
			limit?: number;
			expand?: string;
		},
	) {
		authorize(p, "tree");
		return this.views.tree(q);
	}

	children(
		p: Principal,
		nodeId: string,
		q: { filter?: string; sort?: TreeSort; cursor?: string; limit?: number },
	) {
		authorize(p, "tree");
		return this.views.children(nodeId, q);
	}

	attention(p: Principal) {
		authorize(p, "attention");
		return this.views.attention();
	}

	tasks(p: Principal): { items: AgentChecklistSummary[] } {
		authorize(p, "agents");
		const items: AgentChecklistSummary[] = [];
		for (const row of this.views.agents({
			selector: "*",
			sort: "attention",
			limit: 100,
		}).items) {
			const list = this.checklistFor(row.id);
			if (!list?.length) continue;
			const total = list.filter((i) => i.status !== "cancelled").length;
			if (!total) continue;
			const done = list.filter((i) => i.status === "done").length;
			items.push({
				agentId: row.id,
				agentName: row.name,
				harness: row.harness,
				project: row.project,
				machine: row.machine ?? "",
				state: row.state,
				done,
				total,
				items: list,
			});
		}
		return { items };
	}

	async searchSavedSessions(
		p: Principal,
		query: string,
		scope: "all" | "local" | "peers" = "all",
	) {
		authorize(p, "agents");
		const local =
			scope === "peers"
				? []
				: (await this.discoverSavedSessions(p, query)).items;
		if (scope === "local") return { items: local };
		const peers =
			(await this.registry.pool?.searchSavedSessions?.(query, p)) ?? [];
		return {
			items: [...local, ...peers]
				.sort((a, b) => b.lastSeen - a.lastSeen || a.id.localeCompare(b.id))
				.slice(0, 30),
		};
	}

	async discoverSavedSessions(p: Principal, query: string) {
		authorize(p, "agents");
		await this.history.discover(
			query,
			new Set(this.registry.live().map((a) => archiveAddress(a) ?? a.id)),
		);
		return this.savedSessions(p, query);
	}

	savedSessions(p: Principal, query: string) {
		authorize(p, "agents");
		return {
			items: this.history.search(
				query,
				this.registry.live().map((a) => archiveAddress(a) ?? a.id),
			),
		};
	}

	recent(p: Principal, limit?: number) {
		authorize(p, "recent");
		return this.views.recent(limit);
	}

	agents(
		p: Principal,
		q: { selector?: string; sort?: AgentSort; cursor?: string; limit?: number },
	) {
		authorize(p, "agents");
		return this.views.agents(q);
	}

	facets(
		p: Principal,
		q: { selector?: string; facet?: FacetKey; q?: string; top?: number },
	) {
		authorize(p, "facets");
		return this.views.facets(q);
	}

	search(p: Principal, q: string) {
		authorize(p, "search");
		return this.views.search(q);
	}

	async send(
		p: Principal,
		input: UserSendInput,
	): Promise<DryRunResult | SendResult> {
		authorize(p, "send");
		if (input.clientId && !input.dryRun && p.kind === "human") {
			const key = `${p.login} ${input.clientId}`;
			const now = Date.now();
			for (const [k, v] of this.sent)
				if (now - v.at > CLIENT_ID_TTL_MS) this.sent.delete(k);
				else break;
			const held = this.sent.get(key);
			if (held) return held.result;
			const result = this.sendOnce(p, input) as Promise<SendResult>;
			this.sent.set(key, { at: now, result });
			trimMap(this.sent, MAX_CLIENT_IDS);
			result.catch(() => {
				if (this.sent.get(key)?.result === result) this.sent.delete(key);
			});
			return result;
		}
		return this.sendOnce(p, input);
	}

	async invokeSkill(
		agent: Agent,
		body: string,
		user: VerifiedUser,
	): Promise<Omit<ControlResult, "agentId">> {
		const sent = await this.send(user, { ids: [agent.id], body });
		const r = !sent.dryRun && sent.receipts.find((x) => x.agentId === agent.id);
		const via = "inbox";
		if (!r)
			return {
				result: "failed",
				via,
				detail: "No delivery receipt for this session.",
			};
		const details: Partial<Record<ReceiptState, string>> = {
			queued: "Skill request queued for this session’s next inbox check.",
			held: "Skill request held in this session’s inbox.",
			sent: "Skill request sent to this session.",
			delivered: "Skill request sent to this session.",
			read: "Skill request sent to this session.",
			acked: "Skill request sent to this session.",
			done: "Skill request sent to this session.",
			replied: "Skill request sent to this session.",
		};
		const detail = details[r.state];
		return detail
			? { result: "ok", via, detail }
			: {
					result: "failed",
					via,
					detail: r.detail || `Skill request ${r.state}.`,
				};
	}

	private async sendOnce(
		p: Principal,
		input: UserSendInput,
	): Promise<DryRunResult | SendResult> {
		if (p.kind !== "human")
			fail("forbidden", "only the tailnet user sends this way");
		const sender = this.registry.user(
			p.login,
			p.node,
			p.verified === true,
			p.name,
		);
		const ids = input.ids?.length ? [...new Set(input.ids)] : null;
		const to = input.to?.trim() ?? "";
		if (
			input.imageRefs !== undefined &&
			(!validImageRefs(input.imageRefs) || ids?.length !== 1 || input.viaParent)
		)
			fail(
				"bad_request",
				"Inline image uploads require valid references and one direct recipient",
			);
		if (
			input.forwardRefs !== undefined &&
			(!validImageRefs(input.forwardRefs) ||
				input.imageRefs ||
				!input.viaParent ||
				ids?.length !== 1 ||
				!splitSubagentId(ids[0]!))
		)
			fail(
				"bad_request",
				"Forwarded attachments require one exact child and Send via parent",
			);
		if (!ids && !to) fail("bad_request", "give `to` (a selector) or `ids`");
		if (ids && to) fail("bad_request", "give `to` or `ids`, not both");
		if (ids && ids.length > LIMITS.maxSendIds)
			fail("too_large", `at most ${LIMITS.maxSendIds} ids in one send`);
		const key = ids ? `ids:${[...ids].sort().join(",")}` : `to:${to}`;
		const priority = normalPriority(input.priority ?? "normal");
		let body = input.body ?? "";
		let targets: Agent[];
		if (ids?.some((id) => splitSubagentId(id))) {
			const r = await this.subagentTargets(
				p,
				ids,
				body,
				input.viaParent,
				input.dryRun ? undefined : input.forwardRefs,
			);
			targets = r.targets;
			body = r.body;
		} else targets = this.resolve(ids, to, sender);

		if (input.dryRun) return this.dryRun(p.login, key, targets, priority);
		if (targets.length === 0)
			fail(
				"no_recipients",
				ids ? "none of those agents is live" : `no live agent matches "${to}"`,
			);
		const target = targets[0]!;
		if (input.imageRefs && !isRemote(target)) {
			const images = this.store.uploadedImages(
				input.imageRefs,
				p.login,
				target.id,
			);
			if (!images)
				fail(
					"bad_request",
					"An uploaded image expired or belongs to a different session. Attach it again.",
				);
			body = withUploadedImagePaths(body, images);
		} else if (input.imageRefs && !body.trim()) {
			body =
				input.imageRefs.length === 1 ? "Attached image." : "Attached images.";
		}
		this.onOperatorSend(targets.map((t) => t.id));
		if (input.resolveToken) {
			const token = this.takeToken(input.resolveToken);
			if (!token || token.login !== p.login || token.key !== key)
				fail(
					"stale_token",
					"the resolve token expired or belongs to another send; confirm again",
					this.dryRun(p.login, key, targets, priority),
				);
			const now = new Set(targets.map((t) => t.id));
			let diff = 0;
			for (const id of now) if (!token.ids.has(id)) diff++;
			for (const id of token.ids) if (!now.has(id)) diff++;
			if (diff / Math.max(token.ids.size, 1) > LIMITS.maxDrift)
				fail(
					"drift",
					`the recipients changed since the dry run (${token.ids.size} → ${targets.length}); confirm again`,
					this.dryRun(p.login, key, targets, priority),
				);
		} else if (targets.length > LIMITS.confirmAbove) {
			fail(
				"confirm",
				`a send to ${targets.length} agents needs a dry run first; confirm with its resolveToken`,
				this.dryRun(p.login, key, targets, priority),
			);
		}

		const label = ids
			? ids.length === 1
				? agentAddr(ids[0]!)
				: ids.length <= 10
					? selectAddr(`id=${ids.join("|")}`)
					: `select:ids:${ids.length}`
			: normalizeSendTarget(to!);
		// Direct web sends can be replayed after a browser or daemon restart.
		// Reuse the mailbox's persisted confirmation check, scoped to this host
		// and principal. A client cannot choose another sender's message ID.
		const confirmedId =
			input.clientId && ids?.length === 1
				? `m_${createHash("sha256")
						.update(
							JSON.stringify([this.machine().id, p.login, input.clientId]),
						)
						.digest("hex")
						.slice(0, 32)}`
				: undefined;
		const r = await this.mailbox.send(
			sender,
			{
				to: label,
				body,
				...(input.imageRefs && { imageRefs: input.imageRefs }),
				priority,
				replyTo: null,
				expectReply: Boolean(input.expectReply),
			},
			targets,
			confirmedId,
		);
		const totals: Partial<Record<ReceiptState, number>> = {};
		for (const rc of r.receipts) totals[rc.state] = (totals[rc.state] ?? 0) + 1;
		return {
			dryRun: false,
			message: r.message,
			count: r.receipts.length,
			totals,
			receipts: this.receiptRows(r.receipts.slice(0, RECEIPTS_INLINE), []),
		};
	}

	private async subagentTargets(
		p: Extract<Principal, { kind: "human" }>,
		ids: string[],
		body: string,
		viaParent: boolean | undefined,
		forwardRefs?: string[],
	): Promise<{ targets: Agent[]; body: string }> {
		const targets: Agent[] = [];
		for (const id of ids) {
			if (!splitSubagentId(id)) {
				const agent = this.registry.deliveryAgent(id);
				if (agent && agent.status !== "gone") targets.push(agent);
				continue;
			}
			const row = await this.subagents.get(id, p);
			if (row.archived)
				fail("gone", "The archived child cannot receive messages.");
			const direct = this.subagents.deliveryTarget(row);
			if (direct && !viaParent) {
				targets.push(direct);
				continue;
			}
			if (!viaParent && row.messaging.mode === "direct" && row.state === "done")
				fail("gone", `subagent ${row.name} has finished`);
			if (
				!viaParent ||
				ids.length !== 1 ||
				((row.harness === "kimi" || row.harness === "mistral-vibe") &&
					!row.parentMessageRecipient)
			)
				fail("subagent_unreachable", row.messaging.note, {
					parentId: row.parentId,
					note: row.messaging.note,
				});
			const parent = this.registry.find(row.parentId);
			if (!parent || parent.status === "gone")
				fail("no_recipients", "the parent agent is not live");
			if (forwardRefs) {
				if (row.canForwardAttachments !== true)
					fail(
						"unsupported",
						"Attachment forwarding is unavailable for this child",
					);
				const peer = this.registry.pool?.attachments;
				const address = splitAddress(id);
				const lines = isRemote(parent)
					? await peer?.forwardLines?.(
							parent.id,
							address?.localId ?? id,
							forwardRefs,
							p,
							row.piResumeSessionId,
						)
					: await this.forwardedAttachments(
							p.login,
							parent.id,
							address?.localId ?? id,
							forwardRefs,
							row.piResumeSessionId,
						);
				if (!lines?.length)
					fail(
						"unsupported",
						"The home machine can't verify forwarded attachments",
					);
				body = [body.trim(), ...lines].filter(Boolean).join("\n");
			}
			return {
				targets: [parent],
				body: forParentBody(row, body, !!forwardRefs),
			};
		}
		return {
			targets: [
				...new Map(targets.map((target) => [target.id, target])).values(),
			],
			body,
		};
	}

	private resolve(ids: string[] | null, to: string, sender: Agent): Agent[] {
		if (!ids) {
			const addr = parseAddress(normalizeSendTarget(to));
			if (addr.kind === "select")
				return this.registry.resolvePool(addr.raw, sender);
			if (addr.kind === "agent")
				return this.registry.resolveAgentAddress(addr.target, sender);
			fail(
				"bad_request",
				`Unsupported target address "${addr.kind}:" for send.`,
			);
		}
		const targets = new Map<string, Agent>();
		for (const id of ids) {
			const agent = this.registry.deliveryAgent(id);
			if (agent && agent.status !== "gone") targets.set(agent.id, agent);
		}
		return [...targets.values()];
	}

	private dryRun(
		login: string,
		key: string,
		targets: Agent[],
		priority: Priority,
	): DryRunResult {
		const full = this.store.fullInboxes(LIMITS.inboxCap);
		const rows = targets.map((a) => this.views.row(a, priority, full));
		const expiresAt = Date.now() + LIMITS.resolveTokenMs;
		const resolveToken = randomBytes(16).toString("base64url");
		this.pruneTokens();
		this.tokens.set(resolveToken, {
			login,
			key,
			ids: new Set(targets.map((t) => t.id)),
			expiresAt,
		});
		const byMachine = new Map<string, MachineCount>();
		for (const r of rows) {
			const m = byMachine.get(r.machineId);
			if (m) m.count++;
			else
				byMachine.set(r.machineId, {
					machineId: r.machineId,
					machine: r.machine ?? r.machineId,
					count: 1,
				});
		}
		return {
			dryRun: true,
			count: rows.length,
			machines: byMachine.size,
			breakdown: [...byMachine.values()].sort((a, b) => b.count - a.count),
			totals: wakeTotals(rows),
			resolveToken,
			expiresAt,
			preview: rows.slice(0, PREVIEW),
		};
	}

	private takeToken(id: string): ResolveToken | null {
		const token = this.tokens.get(id);
		this.tokens.delete(id);
		return token && token.expiresAt > Date.now() ? token : null;
	}

	private pruneTokens() {
		const now = Date.now();
		for (const [id, t] of this.tokens)
			if (t.expiresAt <= now) this.tokens.delete(id);
		trimMap(this.tokens, LIMITS.maxResolveTokens - 1);
	}

	private receiptRows(
		receipts: Receipt[],
		replies: { fromId: string; body: string }[],
	): ReceiptRow[] {
		const { id, name } = this.machine();
		const reply = new Map(replies.map((m) => [m.fromId, m.body]));
		return receipts.map((r) => {
			const remote = splitAddress(r.agentId);
			return {
				...r,
				machineId: remote?.machineId ?? id,
				machine: remote
					? (this.registry.pool?.machine(remote.machineId)?.name ??
						remote.machineId)
					: name,
				...defined({
					harness: this.registry.find(r.agentId)?.harness || undefined,
					reply: reply.get(r.agentId),
				}),
			};
		});
	}

	receipts(
		p: Principal,
		messageId: string,
		q: { state?: ReceiptState; offset?: number; limit?: number },
	): Omit<ReceiptsPage, "nextCursor"> {
		authorize(p, "receipts");
		const message = this.store.getMessage(messageId);
		if (
			!message ||
			(p.kind === "human" && message.fromId !== `user:${p.login}`)
		)
			fail("not_found", `no message ${messageId}`);
		const totals = this.store.receiptTotals(messageId);
		const total = q.state
			? (totals[q.state] ?? 0)
			: Object.values(totals).reduce((a, b) => a + (b ?? 0), 0);
		const replies = this.store
			.repliesTo(messageId)
			.map((m) => delivered(m, this.registry.from(m.fromId, m.fromName)));
		return {
			message,
			totals,
			items: this.receiptRows(
				this.store.receiptPage(
					messageId,
					q.state ?? null,
					q.offset ?? 0,
					q.limit ?? 100,
				),
				replies,
			),
			total,
			replies,
		};
	}

	private requireSharing(): SessionSharing {
		if (!this.sharing) fail("unsupported", "Session sharing is not configured");
		return this.sharing;
	}

	private requireHuman(p: Principal): Extract<Principal, { kind: "human" }> {
		if (p.kind !== "human") {
			fail("forbidden", "This operation requires a human operator");
		}
		return p;
	}

	private requireVerifiedHuman(
		p: Principal,
	): Extract<Principal, { kind: "human" }> {
		const user = this.requireHuman(p);
		if (!user.verified) {
			fail(
				"session_required",
				"prove you're human first (Prove Human, Face ID / Touch ID)",
			);
		}
		return user;
	}

	sharingRole(
		agent: Agent,
		operator: string,
		viewerLogin?: string,
	): SharingRole | null {
		return this.requireSharing().roleFor(agent, operator, viewerLogin);
	}

	setSharingDefaultRole(
		p: Principal,
		agent: Agent,
		operator: string,
		defaultRole: SharingRole,
	): SharingState {
		this.requireVerifiedHuman(p);
		return this.requireSharing().setDefaultRole(
			agent,
			operator,
			defaultRole,
			principalLabel(p),
		);
	}

	listSharingGrants(p: Principal, session: string): SharingGrantInfo[] {
		this.requireHuman(p);
		return this.requireSharing().listGrants(session);
	}

	setSharingGrant(
		p: Principal,
		session: string,
		principal: string,
		role: SharingRole,
		expiresAt: number | null,
	): SharingGrantInfo {
		this.requireVerifiedHuman(p);
		return this.requireSharing().setGrant(
			session,
			principal,
			role,
			expiresAt,
			principalLabel(p),
		);
	}

	removeSharingGrant(
		p: Principal,
		session: string,
		principal: string,
	): boolean {
		this.requireVerifiedHuman(p);
		return this.requireSharing().removeGrant(session, principal);
	}

	listShareLinks(p: Principal, session: string): ShareLinkInfo[] {
		this.requireHuman(p);
		return this.requireSharing().listShareLinks(session);
	}

	createShareLink(
		p: Principal,
		session: string,
		role: SharingRole,
		opts: { expiresAt?: number | null; maxUses?: number | null },
	): { link: ShareLinkInfo; token: string } {
		this.requireVerifiedHuman(p);
		return this.requireSharing().createShareLink(session, role, {
			...opts,
			createdBy: principalLabel(p),
		});
	}

	redeemShareLink(
		p: Principal,
		token: string,
	): { grant: SharingGrantInfo; link: ShareLinkInfo } {
		const user = this.requireVerifiedHuman(p);
		return this.requireSharing().redeemShareLink(token, user.login);
	}

	revokeShareLink(p: Principal, id: string, session: string): ShareLinkInfo {
		this.requireVerifiedHuman(p);
		return this.requireSharing().revokeShareLink(id, session);
	}

	activeElevations(p: Principal, session: string): SessionElevationInfo[] {
		this.requireHuman(p);
		return this.requireSharing().activeElevations(session);
	}

	requestElevation(
		p: Principal,
		session: string,
		agentId: string,
		capability: string,
		hitlId?: string | null,
	): SessionElevationInfo {
		this.requireVerifiedHuman(p);
		return this.requireSharing().requestElevation(
			session,
			agentId,
			capability,
			hitlId,
		);
	}

	approveElevation(
		p: Principal,
		id: string,
		ttlSec?: number,
	): SessionElevationInfo {
		this.requireVerifiedHuman(p);
		return this.requireSharing().approveElevation(
			id,
			principalLabel(p),
			ttlSec,
		);
	}

	revokeElevation(p: Principal, id: string): SessionElevationInfo {
		this.requireVerifiedHuman(p);
		return this.requireSharing().revokeElevation(id);
	}

	postSessionChat(
		p: Principal,
		session: string,
		body: string,
	): SessionChatMessage {
		const user = this.requireHuman(p);
		return this.requireSharing().postChat(
			session,
			user.login,
			user.name ?? user.login,
			body,
		);
	}

	listSessionChat(
		p: Principal,
		session: string,
		opts?: { since?: number; limit?: number; onlyUnread?: boolean },
	): SessionChatMessage[] {
		this.requireHuman(p);
		return this.requireSharing().listChat(session, opts);
	}

	peekUnreadSessionChat(p: Principal, session: string): SessionChatMessage[] {
		this.requireHuman(p);
		return this.requireSharing().peekUnreadChat(session);
	}

	consumeUnreadSessionChatDigest(p: Principal, session: string): string | null {
		this.requireHuman(p);
		return this.requireSharing().consumeUnreadChatDigest(session);
	}

	listSessionPresence(p: Principal, session: string): SessionViewerInfo[] {
		this.requireHuman(p);
		return this.sessionPresence.list(session);
	}

	getPreference(p: Principal, key: string): UserPreferenceEntry | null {
		const user = this.requireHuman(p);
		return this.preferences.get(user.login, key);
	}

	getAllPreferences(p: Principal): Record<string, unknown> {
		const user = this.requireHuman(p);
		return this.preferences.getAll(user.login);
	}

	setPreference(
		p: Principal,
		key: string,
		value: unknown,
	): UserPreferenceEntry {
		const user = this.requireHuman(p);
		return this.preferences.set(user.login, key, value);
	}

	removePreference(p: Principal, key: string): boolean {
		const user = this.requireHuman(p);
		return this.preferences.remove(user.login, key);
	}
}
