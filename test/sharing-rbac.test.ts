import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	authorizeSharedFedAction,
	canPerformSharedOp,
	enforceSharedRole,
} from "../src/federation/shared.ts";
import type { ServerEvents } from "../src/http/wire/events.ts";
import type { Identity } from "../src/net/identity.ts";
import { RpcError } from "../src/rpc.ts";
import { authorizeSharedRole } from "../src/service/authorize.ts";
import { archiveAddress } from "../src/service/session-history.ts";
import { SessionSharing } from "../src/service/sharing.ts";
import { Store } from "../src/store.ts";
import { HttpTransport } from "../src/transport/http.ts";
import type { Agent } from "../src/types.ts";
import { createHttpRig, startSession } from "./http-harness.ts";

function makeAgent(overrides: Partial<Agent> = {}): Agent {
	return {
		id: "a1",
		name: "alpha-1",
		harness: "claude",
		cwd: "/work/repo",
		project: "repo",
		branch: "main",
		sessionId: "conv-123",
		status: "idle",
		inbound: "accept",
		reach: "push",
		registered: true,
		createdAt: Date.now(),
		lastSeen: Date.now(),
		model: "sonnet",
		pid: 12345,
		activity: null,
		tags: [],
		meta: {},
		...overrides,
	};
}

function expectForbidden(fn: () => unknown) {
	let caught: unknown;
	try {
		fn();
	} catch (e) {
		caught = e;
	}
	expect(caught).toBeInstanceOf(RpcError);
	expect((caught as RpcError).code).toBe("forbidden");
}

describe("sharing RBAC unit tests", () => {
	const dirs: string[] = [];
	const openStore = () => {
		const dir = mkdtempSync(join(tmpdir(), "pulsar-sharing-rbac-"));
		dirs.push(dir);
		return new Store(join(dir, "test.db"));
	};

	afterEach(() => {
		while (dirs.length) {
			rmSync(dirs.pop()!, { recursive: true, force: true });
		}
	});

	test("default_role defaults to editor and supports explicit updates", () => {
		const store = openStore();
		const sharing = new SessionSharing(store);
		const agent = makeAgent();
		const owner = "owner@example.com";

		expect(sharing.get(agent, owner)).toEqual({
			shared: false,
			revision: 0,
			defaultRole: "editor",
		});
		expect(sharing.roleFor(agent, owner, "alice")).toBeNull();

		const s1 = sharing.change(agent, owner, true, 0, owner);
		expect(s1.shared).toBe(true);
		expect(s1.defaultRole).toBe("editor");
		expect(sharing.roleFor(agent, owner, "alice")).toBe("editor");

		const s2 = sharing.setDefaultRole(agent, owner, "viewer", owner);
		expect(s2.shared).toBe(true);
		expect(s2.defaultRole).toBe("viewer");
		expect(s2.revision).toBeGreaterThan(s1.revision);
		expect(sharing.roleFor(agent, owner, "alice")).toBe("viewer");
		store.close();
	});

	test("per-principal grants override default_role and expire cleanly", () => {
		let now = 1_000_000;
		const store = openStore();
		const sharing = new SessionSharing(store, { now: () => now });
		const agent = makeAgent();
		const owner = "owner@example.com";
		const key = archiveAddress(agent)!;

		sharing.change(agent, owner, true, 0, owner, "viewer");
		expect(sharing.roleFor(agent, owner, "alice")).toBe("viewer");

		// Unexpired grant overrides default_role
		const grant = sharing.setGrant(
			key,
			"alice",
			"participant",
			now + 60_000,
			owner,
		);
		expect(grant.role).toBe("participant");
		expect(sharing.roleFor(agent, owner, "alice")).toBe("participant");
		expect(sharing.roleFor(agent, owner, "bob")).toBe("viewer");
		expect(sharing.listGrants(key)).toHaveLength(1);

		// Expired grant is ignored by listGrants and roleFor
		now += 61_000;
		expect(sharing.listGrants(key)).toHaveLength(0);
		expect(sharing.roleFor(agent, owner, "alice")).toBe("viewer");

		// Perpetual grant and removal
		sharing.setGrant(key, "bob", "editor", null, owner);
		expect(sharing.roleFor(agent, owner, "bob")).toBe("editor");
		expect(sharing.removeGrant(key, "bob")).toBe(true);
		expect(sharing.removeGrant(key, "bob")).toBe(false);
		expect(sharing.roleFor(agent, owner, "bob")).toBe("viewer");
		store.close();
	});

	test("share links hash token, enforce revocation/expiry/maxUses, and redeem to grants", () => {
		let now = 2_000_000;
		const store = openStore();
		const sharing = new SessionSharing(store, { now: () => now });
		const agent = makeAgent();
		const owner = "owner@example.com";
		const key = archiveAddress(agent)!;

		sharing.change(agent, owner, true, 0, owner, "viewer");

		const { link, token } = sharing.createShareLink(key, "participant", {
			expiresAt: now + 10_000,
			maxUses: 2,
			createdBy: owner,
		});
		expect(token.length).toBeGreaterThanOrEqual(20);
		expect(link.uses).toBe(0);
		expect(link.maxUses).toBe(2);

		// DB stores SHA-256 hash, never raw token
		const rawRow = store.one(
			"SELECT token_hash FROM session_share_links WHERE id=?",
			link.id,
		);
		expect(String(rawRow?.token_hash)).toBe(
			createHash("sha256").update(token).digest("hex"),
		);
		expect(String(rawRow?.token_hash)).not.toContain(token);
		expect(JSON.stringify(sharing.listShareLinks(key))).not.toContain(token);

		// Redeem 1 & 2 succeed
		const r1 = sharing.redeemShareLink(token, "alice");
		expect(r1.grant.role).toBe("participant");
		expect(r1.link.uses).toBe(1);
		expect(sharing.roleFor(agent, owner, "alice")).toBe("participant");

		const r2 = sharing.redeemShareLink(token, "bob");
		expect(r2.link.uses).toBe(2);

		// 3rd redeem hits maxUses
		expect(() => sharing.redeemShareLink(token, "carol")).toThrow(RpcError);

		// Expired link fails
		const exp = sharing.createShareLink(key, "editor", {
			expiresAt: now + 5_000,
			createdBy: owner,
		});
		now += 6_000;
		expect(() => sharing.redeemShareLink(exp.token, "dave")).toThrow(RpcError);

		// Revoked link fails
		const rev = sharing.createShareLink(key, "editor", { createdBy: owner });
		const revoked = sharing.revokeShareLink(rev.link.id, key);
		expect(revoked.revokedAt).toBe(now);
		expect(() => sharing.redeemShareLink(rev.token, "eve")).toThrow(RpcError);
		store.close();
	});

	test("a share link never lowers the access a teammate already has", () => {
		const now = 2_000_000;
		const store = openStore();
		const sharing = new SessionSharing(store, { now: () => now });
		const agent = makeAgent();
		const owner = "owner@example.com";
		const key = archiveAddress(agent)!;
		sharing.change(agent, owner, true, 0, owner, "participant");
		const { token } = sharing.createShareLink(key, "viewer", {
			expiresAt: now + 10_000,
			maxUses: 2,
			createdBy: owner,
		});

		sharing.setGrant(key, "alice", "editor", null, owner);
		const alice = sharing.redeemShareLink(token, "alice");
		expect(alice.grant).toMatchObject({ role: "editor", expiresAt: null });
		expect(sharing.roleFor(agent, owner, "alice")).toBe("editor");

		sharing.setGrant(key, "bob", "viewer", null, owner);
		sharing.redeemShareLink(token, "bob");
		expect(
			sharing.listGrants(key).find((g) => g.principal === "bob")?.expiresAt,
		).toBeNull();

		const carol = sharing.redeemShareLink(token, "carol");
		expect(carol.grant.role).toBe("participant");
		expect(sharing.roleFor(agent, owner, "carol")).toBe("participant");
		expect(sharing.listShareLinks(key)[0]?.uses).toBe(0);

		const up = sharing.createShareLink(key, "editor", {
			maxUses: 2,
			createdBy: owner,
		});
		sharing.redeemShareLink(up.token, "bob");
		sharing.redeemShareLink(up.token, "bob");
		expect(sharing.roleFor(agent, owner, "bob")).toBe("editor");
		expect(sharing.redeemShareLink(up.token, "dave").link.uses).toBe(2);
		store.close();
	});

	test("the chat list without a start time returns the newest messages", () => {
		let now = 1_000;
		const store = openStore();
		const sharing = new SessionSharing(store, { now: () => now++ });
		for (let i = 0; i < 5; i++) sharing.postChat("s", "a@x", "A", `m${i}`);
		const bodies = (opts: Parameters<typeof sharing.listChat>[1]) =>
			sharing.listChat("s", opts).map((m) => m.body);
		expect(bodies({ limit: 2 })).toEqual(["m3", "m4"]);
		expect(bodies({ limit: 2, since: 0 })).toEqual(["m0", "m1"]);
		store.close();
	});

	test("elevations lifecycle emits events and filters inactive entries", () => {
		let now = 3_000_000;
		const events: ServerEvents["elevation"][] = [];
		const store = openStore();
		const sharing = new SessionSharing(store, {
			now: () => now,
			onElevation: (ev) => events.push(ev),
		});
		const agent = makeAgent();
		const key = archiveAddress(agent)!;

		const req = sharing.requestElevation(
			key,
			agent.id,
			"terminal.io",
			"hitl-1",
		);
		expect(req.approvedBy).toBeNull();
		expect(sharing.activeElevations(key)).toHaveLength(0);

		const approved = sharing.approveElevation(req.id, "owner@example.com", 60);
		expect(approved.approvedBy).toBe("owner@example.com");
		expect(approved.expiresAt).toBe(now + 60_000);
		expect(sharing.activeElevations(key)).toHaveLength(1);

		const revoked = sharing.revokeElevation(req.id);
		expect(revoked.revokedAt).toBe(now);
		expect(sharing.activeElevations(key)).toHaveLength(0);

		// Less than one second would be approved and expired at once.
		expect(() =>
			sharing.approveElevation(req.id, "owner@example.com", 0.5),
		).toThrow("ttlSec must be between 1 and");

		// Second elevation expires naturally
		const req2 = sharing.requestElevation(key, agent.id, "git.push");
		sharing.approveElevation(req2.id, "owner@example.com", 10);
		expect(sharing.activeElevations(key)).toHaveLength(1);
		now += 11_000;
		expect(sharing.activeElevations(key)).toHaveLength(0);

		expect(events.map((e) => e.action)).toEqual([
			"requested",
			"approved",
			"revoked",
			"requested",
			"approved",
		]);
		store.close();
	});

	test("authorizeSharedRole and federation helpers enforce strict role matrix", () => {
		// Viewer: read-only allowed, writes/actions denied
		for (const op of [
			"tree",
			"agents",
			"transcript.read",
			"changes",
			"files",
			"terminal.read",
			"presence.read",
			"chat.read",
		]) {
			expect(() => authorizeSharedRole("viewer", op)).not.toThrow();
			expect(canPerformSharedOp("viewer", op)).toBe(true);
		}
		for (const op of [
			"send",
			"reply",
			"chat",
			"doc.comment",
			"stop",
			"approve",
			"terminal.io",
			"git.commit",
			"git.push",
			"agents.sharing",
		]) {
			expectForbidden(() => authorizeSharedRole("viewer", op));
			expect(canPerformSharedOp("viewer", op)).toBe(false);
		}

		// Participant: viewer + send/reply/chat/doc.comment; denied privileged mutations
		for (const op of [
			"tree",
			"transcript.read",
			"changes",
			"files",
			"terminal.read",
			"send",
			"reply",
			"chat",
			"doc.comment",
		]) {
			expect(() => authorizeSharedRole("participant", op)).not.toThrow();
		}
		for (const op of [
			"stop",
			"approve",
			"terminal.io",
			"git.commit",
			"git.push",
			"git.pr",
			"git.comment",
			"git.merge",
			"agents.sharing",
			"sharing.grant",
			"agents.yolo",
			"queue.withdraw",
		]) {
			expectForbidden(() => authorizeSharedRole("participant", op));
		}

		// Editor: full shared controls
		for (const op of [
			"send",
			"stop",
			"approve",
			"terminal.io",
			"git.commit",
			"chat",
			"agents.mode",
		]) {
			expect(() => authorizeSharedRole("editor", op)).not.toThrow();
		}

		// Federation helpers
		expectForbidden(() => enforceSharedRole(null, "tree"));
		expectForbidden(() =>
			authorizeSharedFedAction("viewer", {
				op: "terminal.write",
				termId: "t1",
				data: "ls\n",
			}),
		);
		expectForbidden(() =>
			authorizeSharedFedAction("participant", {
				op: "acting.run",
				name: "git.push",
				agent: "a1",
				params: {},
				assertion: {},
			}),
		);
		expect(() =>
			authorizeSharedFedAction("viewer", {
				op: "transcript.page",
				agent: "a1",
				cursor: null,
			}),
		).not.toThrow();
		expect(() =>
			authorizeSharedFedAction("editor", {
				op: "stop",
				agent: "a1",
				assertion: {},
			}),
		).not.toThrow();
	});
});

describe("sharing RBAC HTTP integration", () => {
	test("owner routes manage roles/grants/links/elevations and shared routes enforce viewer/participant/editor", async () => {
		const ownerIdentity: Identity = {
			login: "owner@example.com",
			node: "owner-mac",
			nodeId: "node-owner",
		};
		const teamIdentity: Identity = {
			login: "teammate@example.com",
			node: "teammate-laptop",
			nodeId: "node-team",
			sharedOperator: "teammate@example.com",
		};
		const rig = await createHttpRig({
			owner: "owner@example.com",
			identity: { identify: async () => ownerIdentity },
		});
		const teamHttp = new HttpTransport(rig.service, {
			identity: { identify: async () => teamIdentity },
			owner: "owner@example.com",
			hosts: ["127.0.0.1"],
			port: 0,
			webRoot: null,
		});
		await teamHttp.listen();
		const teamBase = `http://127.0.0.1:${teamHttp.port}`;
		const teamOrigin = `http://localhost:${teamHttp.port}`;
		const teamFetch = async <T = Record<string, unknown>>(
			path: string,
			init: RequestInit = {},
		) => {
			const res = await fetch(`${teamBase}/api/v1${path}`, {
				...init,
				headers: {
					"X-Pulsar": "1",
					...(init.body ? { "Content-Type": "application/json" } : {}),
					...(init.headers as Record<string, string> | undefined),
				},
			});
			return { status: res.status, body: (await res.json()) as T };
		};
		try {
			const agent = rig.seedAgent({
				harness: "claude",
				sessionId: "rbac-http-1",
				cwd: "/work/rbac",
				project: "rbac",
				name: "rbac-agent",
				status: "idle",
				tags: ["harness:claude", "project:rbac"],
			});
			const { token: ownerTok } = await rig.startSession();
			const ownerAuth = { Authorization: `Bearer ${ownerTok}` };

			// Share with defaultRole = viewer
			const sharedRes = await rig.json<{
				shared: boolean;
				revision: number;
				defaultRole: string;
			}>(`/agents/${agent.id}/sharing`, {
				method: "PUT",
				headers: ownerAuth,
				body: JSON.stringify({
					shared: true,
					revision: 0,
					defaultRole: "viewer",
				}),
			});
			expect(sharedRes.status).toBe(200);
			expect(sharedRes.body.defaultRole).toBe("viewer");
			const rev = sharedRes.body.revision;

			// Owner updates defaultRole endpoint
			const roleRes = await rig.json<{ defaultRole: string; revision: number }>(
				`/agents/${agent.id}/sharing/role`,
				{
					method: "PUT",
					headers: ownerAuth,
					body: JSON.stringify({ defaultRole: "viewer" }),
				},
			);
			expect(roleRes.status).toBe(200);

			// Create & redeem share link
			const linkRes = await rig.json<{
				link: { id: string; role: string; uses: number };
				token: string;
			}>(`/agents/${agent.id}/sharing/links`, {
				method: "POST",
				headers: ownerAuth,
				body: JSON.stringify({ role: "participant", maxUses: 1 }),
			});
			expect(linkRes.status).toBe(200);
			expect(linkRes.body.token).toBeTruthy();

			const redeemRes = await rig.json<{
				grant: { principal: string; role: string };
				link: { uses: number };
			}>("/share-links/redeem", {
				method: "POST",
				headers: ownerAuth,
				body: JSON.stringify({ token: linkRes.body.token }),
			});
			expect(redeemRes.status).toBe(200);
			expect(redeemRes.body.grant.role).toBe("participant");
			expect(redeemRes.body.link.uses).toBe(1);

			// Owner lists links without raw token
			const linksList = await rig.json<{ items: unknown[] }>(
				`/agents/${agent.id}/sharing/links`,
			);
			expect(linksList.status).toBe(200);
			expect(JSON.stringify(linksList.body)).not.toContain(linkRes.body.token);

			// Owner grants explicit viewer role to teammate
			const grantRes = await rig.json<{ principal: string; role: string }>(
				`/agents/${agent.id}/sharing/grants/teammate%40example.com`,
				{
					method: "PUT",
					headers: ownerAuth,
					body: JSON.stringify({ role: "viewer" }),
				},
			);
			expect(grantRes.status).toBe(200);
			expect(grantRes.body.role).toBe("viewer");

			// Viewer denied send & chat on /shared/:id
			const { token: teamTok } = await startSession(teamBase, {
				origin: teamOrigin,
			});
			const teamAuth = { Authorization: `Bearer ${teamTok}` };

			const roleCheck = await teamFetch<{ role: string }>(
				`/shared/${agent.id}/role?revision=${rev}`,
				{ headers: teamAuth },
			);
			expect(roleCheck.status).toBe(200);
			expect(roleCheck.body.role).toBe("viewer");

			const viewerSend = await teamFetch(`/shared/${agent.id}/send`, {
				method: "POST",
				headers: teamAuth,
				body: JSON.stringify({ revision: rev, body: "hi" }),
			});
			expect(viewerSend.status).toBe(403);

			const viewerChatPost = await teamFetch(`/shared/${agent.id}/chat`, {
				method: "POST",
				headers: teamAuth,
				body: JSON.stringify({ revision: rev, body: "hey team" }),
			});
			expect(viewerChatPost.status).toBe(403);

			// Upgrade teammate to participant
			await rig.json(
				`/agents/${agent.id}/sharing/grants/teammate%40example.com`,
				{
					method: "PUT",
					headers: ownerAuth,
					body: JSON.stringify({ role: "participant" }),
				},
			);

			// Participant allowed chat, denied stop
			const participantChat = await teamFetch(`/shared/${agent.id}/chat`, {
				method: "POST",
				headers: teamAuth,
				body: JSON.stringify({ revision: rev, body: "looks good" }),
			});
			expect(participantChat.status).toBe(200);

			const participantStop = await teamFetch(`/shared/${agent.id}/stop`, {
				method: "POST",
				headers: teamAuth,
				body: JSON.stringify({ revision: rev }),
			});
			expect(participantStop.status).toBe(403);

			// Owner requests, approves, revokes elevation
			const elReq = await rig.json<{ id: string }>(
				`/agents/${agent.id}/sharing/elevations`,
				{
					method: "POST",
					headers: ownerAuth,
					body: JSON.stringify({ capability: "terminal.io" }),
				},
			);
			expect(elReq.status).toBe(200);
			const elApprove = await rig.json<{ approvedBy: string }>(
				`/sharing/elevations/${elReq.body.id}/approve`,
				{
					method: "POST",
					headers: ownerAuth,
					body: JSON.stringify({ ttlSec: 120 }),
				},
			);
			expect(elApprove.status).toBe(200);
			expect(elApprove.body.approvedBy).toContain("owner@example.com");

			const elList = await rig.json<{ items: { id: string }[] }>(
				`/agents/${agent.id}/sharing/elevations`,
			);
			expect(elList.body.items.map((x) => x.id)).toContain(elReq.body.id);

			const elRevoke = await rig.json<{ revokedAt: number }>(
				`/sharing/elevations/${elReq.body.id}/revoke`,
				{ method: "POST", headers: ownerAuth },
			);
			expect(elRevoke.status).toBe(200);
			expect(elRevoke.body.revokedAt).toBeGreaterThan(0);
		} finally {
			await teamHttp.close();
			await rig.close();
		}
	});
});
