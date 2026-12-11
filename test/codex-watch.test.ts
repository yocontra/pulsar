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
import type { ServerPrompt } from "../src/harnesses/types.ts";
import type { Agent } from "../src/types.ts";
import { FakeCodex } from "./codex-fake.ts";
import { until as baseUntil, restoreEnv } from "./helpers.ts";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	for (const c of cleanups.splice(0).reverse()) await c();
});

const T1 = "019a0000-0000-7000-8000-000000000001";
const T2 = "019a0000-0000-7000-8000-000000000002";
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const until = (ok: () => boolean) => baseUntil(ok, 2000, 5);
const ALLOW = { decision: "allow-once" as const, answer: null, note: null };
const SESSION = { ...ALLOW, decision: "allow-session" as const };
const exec = (threadId: string, itemId: string, command = "rm -rf build") => ({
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
	const dir = mkdtempSync(join(tmpdir(), "pcx-"));
	const f = new FakeCodex(join(dir, "c.sock"));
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
		const f = await fake();
		f.loaded.add(T1);
		const w = watchOn(f);
		const id1 = f.request(
			"item/commandExecution/requestApproval",
			exec(T1, "call_1"),
		);
		expect(await w.sync([T1, T2])).toBe(true);
		expect([w.covers(T1), w.covers(T2)]).toEqual([true, false]);
		expect(
			f.calls.filter((c) => c.method === "thread/resume").map((c) => c.params),
		).toEqual([{ threadId: T1, excludeTurns: true }]);
		expect(f.inits()[0]).toMatchObject({
			clientInfo: { name: "pulsar" },
			capabilities: { experimentalApi: true },
		});
		await w.sync([T1, T2]);
		expect(f.calls.filter((c) => c.method === "thread/resume")).toHaveLength(1);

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
		expect(p1!.readOnly).toBeUndefined();
		expect(await w.reply({ ...p1!, sessionId: T1 }, ALLOW)).toBe(true);
		expect(f.answers).toEqual([{ id: id1, result: { decision: "accept" } }]);
		expect(w.prompts(T1)).toEqual([]);

		const method = "item/commandExecution/requestApproval";
		const params = {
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
		expect(pNet.sessionRules).toEqual([
			"Connect to http://fixture.example.test:8199",
			"Environment: local",
		]);
		expect(await w.reply({ ...pNet, sessionId: T2 }, SESSION)).toBe(false);
		expect(
			await w.reply(
				{ ...pNet, sessionRules: ["Connect to a different host"] },
				SESSION,
			),
		).toBe(false);
		expect(await w.reply(pNet, SESSION)).toBe(true);
		expect(f.answers.at(-1)).toEqual({
			id: idNet,
			result: { decision: "acceptForSession" },
		});

		const next = f.request(method, {
			...params,
			availableDecisions: ["accept", "cancel"],
		});
		await until(() => !!w.prompts(T1)[0]);
		expect(w.prompts(T1)[0]!.sessionRules).toBeNull();
		expect(await w.reply(pNet, SESSION)).toBe(false);
		expect(await w.reply(pNet, ALLOW)).toBe(true);
		expect(f.answers.at(-1)).toEqual({
			id: next,
			result: { decision: "accept" },
		});
		for (const invalid of [
			{ environmentId: "other" },
			{ itemId: "unknown-format" },
		])
			expect(
				codexPrompt(method, { ...params, ...invalid })?.sessionRules,
			).toBeNull();
	});

	test("questions, TUI-answered dismissal, read-only requests & drop-reconnect replay", async () => {
		const f = await fake();
		f.loaded.add(T1);
		const w = watchOn(f);
		await w.sync([T1]);

		const idQ = f.request("item/tool/requestUserInput", {
			threadId: T1,
			turnId: "turn-1",
			itemId: "call_q",
			isBlocking: true,
			autoResolutionMs: null,
			questions: [
				{
					id: "color",
					header: "Color",
					question: "Which color?",
					isOther: true,
					isSecret: false,
					options: [
						{ label: "Red", description: "warm" },
						{ label: "Blue", description: "cool" },
					],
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
		f.request("item/permissions/requestApproval", {
			threadId: T1,
			itemId: "call_perm",
			reason: "network",
		});
		f.request("item/commandExecution/requestApproval", {
			...exec(T1, "call_stdin"),
			kind: "writeStdin",
		});
		await until(() => w.prompts(T1).length === 2);
		expect(w.prompts(T1).map((p) => [p.tool, p.readOnly])).toEqual([
			["permissions", true],
			["exec", true],
		]);
		expect(f.answers).toHaveLength(1);

		const f2 = await fake();
		f2.loaded.add(T1);
		const w2 = watchOn(f2);
		await w2.sync([T1]);
		const idR = f2.request(
			"item/commandExecution/requestApproval",
			exec(T1, "call_r"),
		);
		await until(() => w2.prompts(T1).length > 0);
		const key = w2.prompts(T1)[0]!.key;
		f2.dropClients();
		while (w2.connected) await tick(5);
		expect([w2.covers(T1), w2.prompts(T1).map((p) => p.key)]).toEqual([
			true,
			[key],
		]);
		expect(
			await w2.reply({ ...w2.prompts(T1)[0]!, sessionId: T1 }, ALLOW),
		).toBe(false);
		await w2.sync([T1]);
		await until(() => w2.connected);
		await tick(50);
		const [pr] = w2.prompts(T1);
		expect(pr!.key).toBe(key);
		expect(await w2.reply({ ...pr!, sessionId: T1 }, ALLOW)).toBe(true);
		expect(f2.answers).toEqual([{ id: idR, result: { decision: "accept" } }]);
	});

	test("unresumable starvation guard, unsubscribe left threads & missing socket", async () => {
		const f = await fake();
		const waiting = Array.from({ length: 8 }, (_, i) => `unready-${i}`);
		for (const th of waiting) {
			f.loaded.add(th);
			f.unresumable.add(th);
		}
		f.loaded.add(T1);
		const id = f.request(
			"item/commandExecution/requestApproval",
			exec(T1, "late"),
		);
		const w = watchOn(f);
		await w.sync([...waiting, T1]);
		expect(w.covers(T1)).toBe(false);
		await w.sync([...waiting, T1]);
		expect(w.covers(T1)).toBe(true);
		await until(() => w.prompts(T1).length === 1);
		expect(await w.reply({ ...w.prompts(T1)[0]!, sessionId: T1 }, ALLOW)).toBe(
			true,
		);
		expect(f.answers).toEqual([{ id, result: { decision: "accept" } }]);

		const f2 = await fake();
		f2.loaded.add(T1);
		f2.loaded.add(T2);
		f2.unresumable.add(T2);
		const w2 = watchOn(f2);
		await w2.sync([T1, T2]);
		expect([w2.covers(T1), w2.covers(T2)]).toEqual([true, false]);
		f2.unresumable.delete(T2);
		await w2.sync([T2]);
		expect([w2.covers(T1), w2.covers(T2)]).toEqual([false, true]);
		expect(f2.calls.filter((c) => c.method === "thread/unsubscribe")).toEqual([
			{ method: "thread/unsubscribe", params: { threadId: T1 } },
		]);

		const none = new CodexWatch({
			socket: () => join(tmpdir(), "pcx-none", "c.sock"),
		});
		expect([await none.sync([T1]), none.covers(T1)]).toEqual([false, false]);
	});
});

test("decision mappings & driver live vs rollout read-only prompts", async () => {
	const m = "item/commandExecution/requestApproval";
	expect(codexResult(m, ALLOW)).toEqual({ decision: "accept" });
	for (const availableDecisions of [
		undefined,
		null,
		[
			"accept",
			{ acceptWithExecpolicyAmendment: { execpolicy_amendment: ["rm"] } },
			"cancel",
		],
	]) {
		const params = { ...exec(T1, "request"), availableDecisions };
		expect(codexPrompt(m, params)?.sessionRules).toBeNull();
		expect(codexResult(m, SESSION, params)).toBeNull();
		expect(codexResult(m, ALLOW, params)).toEqual({ decision: "accept" });
	}
	const params = {
		...exec(T1, "request"),
		availableDecisions: ["acceptForSession"],
	};
	expect(codexPrompt(m, params)?.sessionRules).toEqual([
		"Command: rm -rf build",
		"Directory: /repo",
	]);
	expect(codexResult(m, SESSION, params)).toEqual({
		decision: "acceptForSession",
	});
	expect(
		codexResult("item/fileChange/requestApproval", SESSION, params),
	).toBeNull();
	expect(
		codexResult(m, { decision: "deny", answer: null, note: "no" }),
	).toEqual({ decision: "decline" });
	expect(
		codexResult("item/tool/requestUserInput", {
			decision: "deny",
			answer: null,
			note: null,
		}),
	).toEqual({ answers: {} });
	expect([
		codexResult("item/tool/call", ALLOW),
		codexPrompt("item/tool/call", {}),
	]).toEqual([null, null]);

	const home = mkdtempSync(join(tmpdir(), "pcxh-"));
	const previous = process.env.CODEX_HOME;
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
		}) as Agent;
	const source = codex.serverInteractions!;
	await source.pending([agent(T1), agent(T2)]);
	await until(() => f.clients > 0);
	await tick(50);
	const ps: ServerPrompt[] = await source.pending([agent(T1), agent(T2)]);
	expect(ps).toHaveLength(1);
	expect(ps[0]).toMatchObject({ sessionId: T1, tool: "exec" });
	expect(ps[0]!.readOnly).toBeUndefined();
	setSystemTime(new Date(Date.now() + 11_000));
	cleanups.push(() => setSystemTime());
	const later = await source.pending([agent(T1), agent(T2)]);
	expect(later.map((p) => [p.key.endsWith("call_d"), p.readOnly])).toEqual([
		[true, undefined],
		[false, true],
	]);
	expect(later[1]!.key).toBe("call_x");
	expect(await source.reply(ps[0]!, ALLOW)).toBe(true);
	expect(f.answers).toHaveLength(1);
});
