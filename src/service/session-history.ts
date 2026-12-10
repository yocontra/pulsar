import { basename } from "node:path";
import { DRIVERS, driverFor } from "../harnesses/index.ts";
import type { SavedNativeSession } from "../harnesses/types.ts";
import type { SavedSessionHit } from "../http/wire.ts";
import type { Store } from "../store.ts";
import { type Agent, isFolderGuess } from "../types.ts";
import { splitAddress } from "./pool.ts";
import { defined } from "./util.ts";

type Binding = Pick<
	Agent,
	| "name"
	| "harness"
	| "sessionId"
	| "cwd"
	| "project"
	| "branch"
	| "model"
	| "createdAt"
	| "lastSeen"
	| "meta"
>;

/** A pi-style process can host several conversations over its lifetime. */
export function archiveAddress(agent: Agent): string | null {
	if (agent.sessionId && !agent.sessionId.startsWith("pid:")) return agent.id;
	const key = agent.meta.resumeKey;
	if (agent.harness === "omp" && agent.meta.ompVerifiedKey !== key) return null;
	if (
		!driverFor(agent.harness)?.extension ||
		!key?.startsWith(`${agent.harness}:`)
	)
		return null;
	const sessionId = key.slice(agent.harness.length + 1);
	if (!/^[a-zA-Z0-9_-]{1,190}$/.test(sessionId)) return null;
	return key;
}

/** Native pi and OMP address the process, which can switch host conversations. */
export function conversationScope(agent: Agent): string | null | undefined {
	if (
		(agent.harness === "pi" || agent.harness === "omp") &&
		!agent.sessionId &&
		agent.meta.acp !== "1" &&
		!agent.meta.subagentOf &&
		!splitAddress(agent.id)
	)
		return archiveAddress(agent);
}

export function inConversation(
	agent: Agent,
	resumeKey: string | null | undefined,
): boolean {
	const scope = conversationScope(agent);
	return scope === undefined || resumeKey == null || resumeKey === scope;
}

/** Transcript references for links opened on this machine. Never used for delivery. */
export class SessionHistory {
	constructor(store: Store, machine: string) {
		this.store = store;
		this.machine = machine;
	}
	private readonly store: Store;
	private readonly machine: string;

	private localId(id: string) {
		const address = splitAddress(id);
		return address && address.machineId === this.store.machineId()
			? address.localId
			: id;
	}

	remember(agent: Agent) {
		const id = archiveAddress(agent);
		if (
			!id ||
			agent.id.includes("/") ||
			agent.meta.machineId ||
			agent.meta.subagentOf ||
			isFolderGuess(agent) ||
			(!driverFor(agent.harness)?.transcript && agent.meta.acp !== "1")
		)
			return;
		this.save(id, {
			name: agent.name,
			harness: agent.harness,
			sessionId:
				id === agent.id ? agent.sessionId : id.slice(agent.harness.length + 1),
			cwd: agent.cwd,
			project: agent.project,
			branch: agent.branch,
			model: agent.model,
			createdAt: agent.createdAt,
			lastSeen: agent.lastSeen,
			meta: defined({
				...(agent.meta.acp === "1"
					? {
							acp: "1",
							acpResume: agent.meta.acpResume === "1" ? "1" : "0",
							acpToolScope:
								agent.harness === "antigravity" &&
								agent.meta.acpToolScope === "1"
									? "1"
									: undefined,
							acpTitle: agent.meta.acpTitle || undefined,
						}
					: {}),
				resumeKey: agent.meta.resumeKey || undefined,
				ompVerifiedKey: agent.meta.ompVerifiedKey || undefined,
			}),
		});
	}

	/** Repair an old process snapshot only after its running extension proved
	 * that its reported key identifies a different conversation. */
	async repairOmpClaim(key: string, current: Agent) {
		if (!key.startsWith("omp:")) return;
		const saved = this.get(key);
		if (
			!saved ||
			saved.meta.resumeKey !== key ||
			saved.meta.ompVerifiedKey === key
		)
			return;
		const base = this.store.assignedName(current.id)?.base ?? current.name;
		const suffix = saved.name.startsWith(`${base}-`)
			? saved.name.slice(base.length + 1)
			: "";
		if (
			saved.name !== current.name &&
			saved.name !== base &&
			!(/^[1-9]\d*$/.test(suffix) && Number(suffix) >= 2)
		)
			return;
		const id = key.slice(4);
		const native = await driverFor("omp")?.readSession?.(id);
		// A concurrent verified capture wins. Leave the provider's journal alone.
		const removed = this.store.run(
			`DELETE FROM session_history WHERE id=? AND json_extract(binding,'$.meta.resumeKey')=? AND json_extract(binding,'$.meta.ompVerifiedKey') IS NULL`,
			key,
			key,
		);
		if (removed && native) this.saveNative(key, "omp", id, native);
	}

	private save(id: string, binding: Binding, recovered = false) {
		this.store.run(
			`INSERT INTO session_history (id,binding) VALUES (?,?)
			ON CONFLICT(id) DO UPDATE SET binding=excluded.binding WHERE ? = 0 AND binding != excluded.binding`,
			id,
			JSON.stringify(binding),
			Number(recovered),
		);
	}

	async discover(query: string, live: Set<string>) {
		const terms = query.trim().toLowerCase().split(/\s+/);
		if (query.trim().length < 3) return;
		await Promise.all(
			DRIVERS.map(async (driver) => {
				if (!driver.searchSessions || !driver.readSession) return;
				try {
					for (const { id, name } of await driver.searchSessions(terms)) {
						const key = `${driver.id}:${id}`;
						if (live.has(key) || this.get(key)) continue;
						const session = await driver.readSession(id);
						if (session)
							this.saveNative(key, driver.id, id, { ...session, name });
					}
				} catch {
					/* The provider may have no local index. */
				}
			}),
		);
	}

	search(
		query: string,
		liveIds: string[],
		limit = 30,
		before?: Pick<SavedSessionHit, "lastSeen" | "id">,
	): SavedSessionHit[] {
		return this.store.all(
			`SELECT id, coalesce(nullif(json_extract(binding,'$.meta.acpTitle'),''),json_extract(binding,'$.name')) AS name,
				json_extract(binding,'$.harness') AS harness,
				json_extract(binding,'$.project') AS project,
				json_extract(binding,'$.lastSeen') AS lastSeen
			FROM session_history
			WHERE id NOT IN (SELECT value FROM json_each(?))
				AND NOT EXISTS (SELECT 1 FROM json_each(?) t WHERE instr(lower(json_extract(binding,'$.name') || ' ' || coalesce(json_extract(binding,'$.project'),'') || ' ' || coalesce(json_extract(binding,'$.meta.acpTitle'),'') || ' ' || session_history.id),t.value)=0)
			AND (? IS NULL OR lastSeen < ? OR (lastSeen = ? AND id > ?))
			ORDER BY lastSeen DESC, id LIMIT ?`,
			JSON.stringify(liveIds),
			JSON.stringify(query.trim().toLowerCase().split(/\s+/)),
			before?.lastSeen ?? null,
			before?.lastSeen ?? null,
			before?.lastSeen ?? null,
			before?.id ?? null,
			limit,
		) as unknown as SavedSessionHit[];
	}

	get(id: string): Agent | undefined {
		const key = this.localId(id);
		if (key.includes("/")) return;
		const row = this.store.one(
			"SELECT binding FROM session_history WHERE id=?",
			key,
		);
		if (!row) return;
		return {
			...JSON.parse(String(row.binding)),
			id: key,
			machine: this.machine,
			tags: [],
			pid: null,
			status: "gone",
			activity: null,
			registered: false,
			reach: "pull",
			inbound: "refuse",
		};
	}

	async resolve(id: string): Promise<Agent | undefined> {
		const known = this.get(id);
		if (known) return known;
		await this.recover(id);
		return this.get(id);
	}

	/** Import a pre-existing native conversation only if the driver verifies its exact ID. */
	async recover(id: string) {
		const key = this.localId(id);
		if (key.includes("/") || key.length > 512) return;
		const colon = key.indexOf(":");
		if (colon < 1) return;
		const harness = key.slice(0, colon);
		const sessionId = key.slice(colon + 1).replaceAll("%2F", "/");
		const native = await driverFor(harness)?.readSession?.(sessionId);
		if (!native) return;
		this.saveNative(key, harness, sessionId, native);
	}

	private saveNative(
		key: string,
		harness: string,
		sessionId: string,
		native: SavedNativeSession,
	) {
		const project = native.cwd ? basename(native.cwd) : null;
		this.save(
			key,
			{
				harness,
				sessionId,
				name: native.name || (project ? `${harness}@${project}` : harness),
				cwd: native.cwd,
				project,
				branch: null,
				model: null,
				lastSeen: native.lastSeen,
				createdAt: native.lastSeen,
				meta: {},
			},
			true,
		);
	}
}
