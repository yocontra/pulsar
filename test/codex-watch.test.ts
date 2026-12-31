import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codex } from "../src/harnesses/codex.ts";
import {
	CodexWatch,
	codexPrompt,
	codexResult,
} from "../src/harnesses/codex-watch.ts";
import type { Agent } from "../src/types.ts";
import { FakeCodex } from "./codex-fake.ts";
import { until as baseUntil, restoreEnv } from "./helpers.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	for (const c of cleanups.splice(0).reverse()) await c();
});

const [T1, T2] = [
		"019a0000-0000-7000-8000-000000000001",
		"019a0000-0000-7000-8000-000000000002",
	],
	tick = (ms = 20) => new Promise((r) => setTimeout(r, ms)),
	until = (ok: () => boolean) => baseUntil(ok, 2000, 5),
	ALLOW = { decision: "allow-once" as const, answer: null, note: null },
	SESSION = { ...ALLOW, decision: "allow-session" as const },
	exec = (threadId: string, itemId: string, command = "rm -rf build") => ({
		kind: "command",
		threadId,
		turnId: "turn-1",
		itemId,
		startedAtMs: 1,
		environmentId: null,
		command,
		cwd: "/repo",
		reason: "clean the build",
	});

async function fake() {
	const dir = mkdtempSync(join(tmpdir(), "pcx-")),
		f = new FakeCodex(join(dir, "c.sock"));
	await f.listen();
	cleanups.push(
		() => rmSync(dir, { recursive: true, force: true }),
		() => f.close(),
	);
	return f;
}
function watchOn(f: FakeCodex) {
	const w = new CodexWatch({ socket: () => f.path, timeoutMs: 2000 });
	cleanups.push(() => w.close());
	return w;
}

describe("Codex prompts answered from the app", () => {
	test("rejoins loaded threads, replays pending exec & enforces exact network session grants", async () => {
		const f = await fake(),
			w = watchOn(f);
		f.loaded.add(T1);
		const id1 = f.request(
			"item/commandExecution/requestApproval",
			exec(T1, "call_1"),
		);
		expect([await w.sync([T1, T2]), w.covers(T1), w.covers(T2)]).toEqual([
			true,
			true,
			false,
		]);
		expect(
			f.calls.filter((c) => c.method === "thread/resume").map((c) => c.params),
		).toEqual([{ threadId: T1, excludeTurns: true }]);

		await until(() => w.prompts(T1).length > 0);
		const [p1] = w.prompts(T1);
		expect(p1).toMatchObject({
			kind: "permission",
			tool: "exec",
			input: {
				command: "rm -rf build",
				cwd: "/repo",
				reason: "clean the build",
			},
			sessionRules: null,
		});
		expect([
			p1!.readOnly,
			await w.reply({ ...p1!, sessionId: T1 }, ALLOW),
		]).toEqual([undefined, true]);
		expect([f.answers, w.prompts(T1)]).toEqual([
			[{ id: id1, result: { decision: "accept" } }],
			[],
		]);

		const method = "item/commandExecution/requestApproval",
			params = {
				threadId: T1,
				turnId: "turn",
				kind: "command",
				itemId: "network#local#http#fixture.example.test#8199#request",
				environmentId: "local",
				networkApprovalContext: {
					host: "fixture.example.test",
					protocol: "http",
				},
				availableDecisions: ["accept", "acceptForSession", "cancel"],
			};
		const idNet = f.request(method, params);
		await until(() => !!w.prompts(T1)[0]);
		const pNet = { ...w.prompts(T1)[0]!, sessionId: T1 };
		expect([
			pNet.sessionRules,
			await w.reply({ ...pNet, sessionId: T2 }, SESSION),
			await w.reply(
				{ ...pNet, sessionRules: ["Connect to a different host"] },
				SESSION,
			),
			await w.reply(pNet, SESSION),
			f.answers.at(-1),
		]).toEqual([
			["Connect to http://fixture.example.test:8199", "Environment: local"],
			false,
			false,
			true,
			{ id: idNet, result: { decision: "acceptForSession" } },
		]);
	});

	test("questions, TUI-answered dismissal, stdin requests & drop-reconnect replay", async () => {
		const f = await fake(),
			w = watchOn(f);
		f.loaded.add(T1);
		await w.sync([T1]);

		const idQ = f.request("item/tool/requestUserInput", {
			threadId: T1,
			turnId: "turn-1",
			itemId: "call_q",
			questions: [
				{
					id: "color",
					header: "Color",
					question: "Which color?",
					isOther: true,
					options: [{ label: "Blue", description: "cool" }],
				},
			],
		});
		await until(() => w.prompts(T1).length > 0);
		const [pq] = w.prompts(T1);
		expect(pq).toMatchObject({
			kind: "question",
			prompt: {
				kind: "question",
				questions: [
					{ id: "color", question: "Which color?", allowOther: true },
				],
			},
		});
		expect(
			await w.reply(
				{ ...pq!, sessionId: T1 },
				{
					decision: "answer",
					answer: { kind: "question", answers: { color: ["Blue"] } },
					note: null,
				},
			),
		).toBe(true);
		expect(f.answers).toEqual([
			{ id: idQ, result: { answers: { color: { answers: ["Blue"] } } } },
		]);

		const idPatch = f.request("item/fileChange/requestApproval", {
			threadId: T1,
			turnId: "turn-1",
			itemId: "call_p",
			startedAtMs: 1,
		});
		await until(() => w.prompts(T1).length > 0);
		const [pp] = w.prompts(T1);
		expect(pp!.tool).toBe("apply_patch");
		f.answerElsewhere(idPatch);
		await until(() => w.prompts(T1).length === 0);
		expect(await w.reply({ ...pp!, sessionId: T1 }, ALLOW)).toBe(false);

		f.request("item/tool/call", { threadId: T1, tool: "x", arguments: {} });
		f.request("item/commandExecution/requestApproval", {
			...exec(T1, "call_stdin"),
			kind: "writeStdin",
		});
		await until(() => w.prompts(T1).length === 1);
		expect([
			w.prompts(T1).map((p) => [p.tool, p.readOnly]),
			f.answers.length,
		]).toEqual([[["exec", undefined]], 1]);

		const f2 = await fake(),
			w2 = watchOn(f2);
		f2.loaded.add(T1);
		await w2.sync([T1]);
		const idR = f2.request(
			"item/commandExecution/requestApproval",
			exec(T1, "call_r"),
		);
		await until(() => w2.prompts(T1).length > 0);
		const stale = w2.prompts(T1)[0]!;
		const key = stale.key;
		f2.dropClients();
		while (w2.connected) await tick(5);
		expect([
			w2.covers(T1),
			w2.prompts(T1).map((p) => p.key),
			await w2.reply({ ...w2.prompts(T1)[0]!, sessionId: T1 }, ALLOW),
		]).toEqual([true, [key], false]);
		await w2.sync([T1]);
		await until(() => w2.connected);
		await tick(50);
		const [pr] = w2.prompts(T1);
		expect(await w2.reply({ ...stale, sessionId: T1 }, ALLOW)).toBe(false);
		expect([
			pr!.key,
			await w2.reply({ ...pr!, sessionId: T1 }, ALLOW),
			f2.answers,
		]).toEqual([key, true, [{ id: idR, result: { decision: "accept" } }]]);
	});

	test("a watch closed while it connects stays closed", async () => {
		const f = await fake(),
			w = watchOn(f);
		f.loaded.add(T1);
		const synced = w.sync([T1]);
		w.close();
		expect([await synced, w.connected]).toEqual([false, false]);
	});

	test("unresumable starvation guard, unsubscribe left threads & missing socket", async () => {
		const f = await fake(),
			waiting = Array.from({ length: 8 }, (_, i) => `unready-${i}`),
			w = watchOn(f);
		for (const th of waiting) {
			f.loaded.add(th);
			f.unresumable.add(th);
		}
		f.loaded.add(T1);
		f.loaded.add(T2);
		f.unresumable.add(T2);
		const id = f.request(
			"item/commandExecution/requestApproval",
			exec(T1, "late"),
		);
		await w.sync([...waiting, T1, T2]);
		expect([w.covers(T1), w.covers(T2)]).toEqual([false, false]);
		await w.sync([T1, T2]);
		expect([w.covers(T1), w.covers(T2)]).toEqual([true, false]);
		await until(() => w.prompts(T1).length === 1);
		expect(await w.reply({ ...w.prompts(T1)[0]!, sessionId: T1 }, ALLOW)).toBe(
			true,
		);
		expect(f.answers).toEqual([{ id, result: { decision: "accept" } }]);
		f.unresumable.delete(T2);
		await w.sync([T2]);
		expect([
			w.covers(T1),
			w.covers(T2),
			f.calls.filter((c) => c.method === "thread/unsubscribe"),
			await new CodexWatch({
				socket: () => join(tmpdir(), "pcx-none", "c.sock"),
			}).sync([T1]),
		]).toEqual([
			false,
			true,
			[{ method: "thread/unsubscribe", params: { threadId: T1 } }],
			false,
		]);
	});
});

test("decision mappings & driver live vs rollout read-only prompts", async () => {
	const m = "item/commandExecution/requestApproval",
		amend = {
			...exec(T1, "request"),
			availableDecisions: [
				"accept",
				{ acceptWithExecpolicyAmendment: { execpolicy_amendment: ["rm"] } },
				"cancel",
			],
		},
		sessionOk = {
			...exec(T1, "request"),
			availableDecisions: ["acceptForSession"],
		};
	expect([
		codexResult(m, ALLOW),
		codexPrompt(m, amend)?.sessionRules,
		codexResult(m, SESSION, amend),
		codexResult(m, SESSION, sessionOk),
		codexResult(m, { decision: "deny", answer: null, note: "no" }),
		codexPrompt("item/tool/call", {}),
	]).toEqual([
		{ decision: "accept" },
		null,
		null,
		{ decision: "acceptForSession" },
		{ decision: "decline" },
		null,
	]);

	const home = mkdtempSync(join(tmpdir(), "pcxh-")),
		previous = process.env.CODEX_HOME;
	process.env.CODEX_HOME = home;
	cleanups.push(() => {
		restoreEnv("CODEX_HOME", previous);
		rmSync(home, { recursive: true, force: true });
	});
	mkdirSync(join(home, "app-server-control"), { recursive: true });
	const f = new FakeCodex(
		join(home, "app-server-control", "app-server-control.sock"),
	);
	await f.listen();
	cleanups.push(() => f.close());
	f.loaded.add(T1);
	f.request(m, exec(T1, "call_d"));
	const day = join(home, "sessions", "2026", "11", "21");
	mkdirSync(day, { recursive: true });
	const approval = (call_id: string, command: string[]) =>
		JSON.stringify({
			type: "event_msg",
			payload: { type: "exec_approval_request", call_id, command },
		});
	writeFileSync(
		join(day, `rollout-2026-11-21T10-00-00-${T1}.jsonl`),
		`${approval("call_d", ["rm", "-rf", "build"])}\n${approval("call_x", ["ls"])}\n`,
	);
	const agent = (sessionId: string) =>
			({
				id: `codex:${sessionId}`,
				harness: "codex",
				sessionId,
				status: "busy",
			}) as Agent,
		source = codex.serverInteractions!;
	await source.pending([agent(T1), agent(T2)]);
	await until(() => f.clients > 0);
	await tick(50);
	const ps = await source.pending([agent(T1), agent(T2)]);
	expect([ps.length, ps[0]!.sessionId, ps[0]!.tool, ps[0]!.readOnly]).toEqual([
		1,
		T1,
		"exec",
		undefined,
	]);
	setSystemTime(new Date(Date.now() + 11_000));
	cleanups.push(() => setSystemTime());
	const later = await source.pending([agent(T1), agent(T2)]);
	expect([
		later.map((p) => [p.key.endsWith("call_d"), p.readOnly]),
		later[1]!.key,
		await source.reply(ps[0]!, ALLOW),
		f.answers.length,
	]).toEqual([
		[
			[true, undefined],
			[false, true],
		],
		"call_x",
		true,
		1,
	]);
});

test("Codex reports independent live policy and mode for each subscribed thread", async () => {
	const f = await fake(),
		w = watchOn(f);
	f.loaded.add(T1);
	f.loaded.add(T2);
	f.settings.set(T1, {
		collaborationMode: { mode: "plan" },
		approvalPolicy: "never",
		sandbox: { type: "dangerFullAccess" },
	});
	f.settings.set(T2, {
		collaborationMode: { mode: "default" },
		approvalPolicy: "never",
		sandbox: { type: "workspaceWrite" },
	});
	await w.sync([T1, T2]);
	expect(w.sessionSettings(T1)).toMatchObject({
		mode: "plan",
		nativeYolo: true,
		connected: true,
	});
	expect(w.sessionSettings(T2)).toMatchObject({
		mode: "default",
		nativeYolo: false,
		connected: true,
	});
	f.updateSettings(T1, {
		collaborationMode: { mode: "default" },
		approvalPolicy: "on-request",
		sandboxPolicy: { type: "workspaceWrite" },
	});
	await until(() => w.sessionSettings(T1).nativeYolo === false);
	expect(w.sessionSettings(T1).mode).toBe("default");
	expect(w.sessionSettings(T2).policy).toBe("never · workspaceWrite");
	await w.sync([T2]);
	expect(w.sessionSettings(T1)).toEqual({ connected: false });
	f.dropClients();
	await until(() => !w.connected);
	expect(w.sessionSettings(T2)).toEqual({ connected: false });
});

test("Codex scopes grants exactly and routes concurrent MCP forms without item IDs", async () => {
	const f = await fake(),
		w = watchOn(f);
	f.loaded.add(T1);
	await w.sync([T1]);
	const method = "item/permissions/requestApproval";
	const permissions = { network: { enabled: true }, fileSystem: null };
	const params = { threadId: T1, turnId: "turn", permissions, itemId: "grant" };
	const id = f.request(method, params);
	await until(() => w.prompts(T1).length === 1);
	const grant = { ...w.prompts(T1)[0]!, sessionId: T1 };
	expect(grant.input).toEqual({
		scope: "turn",
		permissions: { network: { enabled: true } },
	});
	expect(await w.reply({ ...grant, input: {} }, ALLOW)).toBe(false);
	const pending = w.reply(grant, ALLOW);
	expect(await w.reply(grant, SESSION)).toBe(false);
	expect(await pending).toBe(true);
	expect(f.answers).toEqual([
		{
			id,
			result: { scope: "turn", permissions: { network: { enabled: true } } },
		},
	]);
	expect(codexResult(method, SESSION, params)).toEqual({
		scope: "session",
		permissions: { network: { enabled: true } },
	});
	expect(codexResult(method, { ...ALLOW, decision: "deny" }, params)).toEqual({
		scope: "turn",
		permissions: {},
	});
	const form = {
		threadId: T1,
		mode: "form",
		serverName: "calendar",
		message: "How many?",
		requestedSchema: {
			type: "object",
			properties: { count: { type: "integer" } },
			required: ["count"],
		},
	};
	const first = f.request("mcpServer/elicitation/request", form);
	const second = f.request("mcpServer/elicitation/request", form);
	await until(() => w.prompts(T1).length === 2);
	const [a, b] = w.prompts(T1);
	expect(a!.kind).toBe("question");
	expect(
		await w.reply(
			{ ...b!, sessionId: T1 },
			{
				decision: "answer",
				answer: { kind: "question", answers: { count: ["3"] } },
				note: null,
			},
		),
	).toBe(true);
	expect(
		await w.reply(
			{ ...a!, sessionId: T1 },
			{ decision: "answer", answer: { kind: "cancel" }, note: null },
		),
	).toBe(true);
	expect(f.answers.slice(1)).toEqual([
		{
			id: second,
			result: { action: "accept", content: { count: 3 }, _meta: null },
		},
		{ id: first, result: { action: "decline", content: null, _meta: null } },
	]);
});

test("Codex rejects unavailable command choices and maps cancellation", () => {
	const method = "item/commandExecution/requestApproval";
	const params = {
		...exec(T1, "stdin"),
		kind: "writeStdin",
		availableDecisions: ["accept", "cancel"],
	};
	expect(codexResult(method, SESSION, params)).toBeNull();
	expect(
		codexResult(method, { ...ALLOW, decision: "deny" }, params),
	).toBeNull();
	const picker = codexPrompt(method, params);
	expect(picker).toMatchObject({
		kind: "select",
		allowOnce: true,
		prompt: {
			options: [{ label: "1. Allow once" }, { label: "2. Cancel turn" }],
		},
	});
	expect(
		codexResult(
			method,
			{
				decision: "answer",
				answer: { kind: "select", value: "2. Cancel turn" },
				note: null,
			},
			params,
		),
	).toEqual({ decision: "cancel" });
	const amendment = {
		acceptWithExecpolicyAmendment: { execpolicy_amendment: ["test"] },
	};
	const mixed = {
		...params,
		availableDecisions: ["accept", amendment, "decline"],
	};
	expect(
		codexResult(
			method,
			{
				decision: "answer",
				answer: { kind: "select", value: "2. Change policy" },
				note: null,
			},
			mixed,
		),
	).toEqual({ decision: amendment });
	expect(
		codexPrompt(method, { ...params, availableDecisions: ["accept"] })?.prompt,
	).toEqual({
		kind: "select",
		title: "Choose a Codex decision",
		options: [{ label: "1. Allow once" }],
	});
	expect(
		codexResult(method, ALLOW, { availableDecisions: ["acceptForSession"] }),
	).toBeNull();
});

test("URL elicitation binds the HTTPS link to a separate confirmation", () => {
	const method = "mcpServer/elicitation/request";
	const params = {
		mode: "url",
		message: "Sign in",
		url: "https://example.org/login",
	};
	expect(codexPrompt(method, params)).toMatchObject({
		kind: "confirm",
		input: { url: params.url },
	});
	expect(
		codexResult(
			method,
			{
				decision: "answer",
				answer: { kind: "confirm", confirmed: true },
				note: null,
			},
			params,
		),
	).toMatchObject({ action: "accept", content: null });
	for (const url of [
		"javascript:bad()",
		"https://evil@example.org",
		"http://example.org",
	])
		expect(codexPrompt(method, { ...params, url })?.readOnly).toBe(true);
});
