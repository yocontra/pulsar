import { writeFile } from "node:fs/promises";
import type { Identity } from "../http/identity.ts";
import type { PoolMemberRow, Store } from "../store.ts";
import type { TailnetNode } from "./tailnet.ts";

const OWNER_KEY = "pool_owner";

/** Tailnet pool admission list (daemon-owned, stored in SQLite, mirrored read-only for diagnostics). */
export function isOwner(
	who: { login?: string | null; userId?: string | null },
	owner: string,
	ownerId: string | null = null,
): boolean {
	if (who.login?.toLowerCase() !== owner.toLowerCase()) return false;
	return !ownerId || who.userId === ownerId;
}

export class PoolMembers {
	private readonly store: Store | null;
	private rows: PoolMemberRow[];
	private ownerLogin: string | null;
	private readonly mirror: string | null;
	private mirrorWrite: Promise<void> = Promise.resolve();

	constructor(store: Store | null, mirror: string | null = null) {
		this.store = store;
		this.mirror = mirror;
		this.rows = store?.poolMembers() ?? [];
		this.ownerLogin = store?.metaGet(OWNER_KEY) ?? null;
	}

	get owner(): string | null {
		return this.ownerLogin;
	}

	entries(): PoolMemberRow[] {
		return [...this.rows];
	}

	entry(nodeId: string): PoolMemberRow | undefined {
		return this.rows.find((r) => r.nodeId === nodeId);
	}

	set(row: PoolMemberRow) {
		this.rows = [...this.rows.filter((r) => r.nodeId !== row.nodeId), row];
		this.store?.setPoolMember(row);
		this.writeMirror();
	}

	remove(nodeId: string) {
		this.rows = this.rows.filter((r) => r.nodeId !== nodeId);
		this.store?.removePoolMember(nodeId);
		this.writeMirror();
	}

	setOwner(login: string | null) {
		this.ownerLogin = login;
		if (login === null) this.store?.metaDelete(OWNER_KEY);
		else this.store?.metaSet(OWNER_KEY, login);
		this.writeMirror();
	}

	private allowed(nodeId: string, login: string | null) {
		const e = this.entry(nodeId);
		return (
			e?.verdict === "allow" &&
			(e.login === null ||
				e.login.toLowerCase() === (login ?? "").toLowerCase())
		);
	}

	private denied(nodeId: string) {
		return this.entry(nodeId)?.verdict === "deny";
	}

	/** Discovery admission; with `ownerId` also verifies `userId` to prevent login collisions. */
	admits(
		node: Pick<TailnetNode, "nodeId" | "login" | "tags"> & {
			userId?: string | null;
		},
		owner: string | null,
		ownerId: string | null = null,
	): boolean {
		if (this.denied(node.nodeId)) return false;
		const owned =
			owner !== null && node.tags.length === 0 && isOwner(node, owner, ownerId);
		return owned || this.allowed(node.nodeId, node.login);
	}

	/** Connection-level `/fed` admission from tailnet `whois`. */
	admitsCaller(
		who: Identity,
		owner: string,
		ownerId: string | null = null,
	): boolean {
		if (this.denied(who.nodeId)) return false;
		return isOwner(who, owner, ownerId) || this.allowed(who.nodeId, who.login);
	}

	private writeMirror() {
		const mirror = this.mirror;
		if (!mirror) return;
		const text = `${JSON.stringify(
			{
				"//": "Written by the pulsar daemon for display. Change it with `pulsar mesh`; edits here do nothing.",
				allow: this.rows
					.filter((r) => r.verdict === "allow")
					.map((r) => r.name),
				deny: this.rows.filter((r) => r.verdict === "deny").map((r) => r.name),
				...(this.ownerLogin ? { owner: this.ownerLogin } : {}),
			},
			null,
			"\t",
		)}\n`;
		this.mirrorWrite = this.mirrorWrite
			.then(() => writeFile(mirror, text, { mode: 0o600 }))
			.catch(() => {});
	}

	flushMirror(): Promise<void> {
		return this.mirrorWrite;
	}
}
