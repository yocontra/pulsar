import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { appendFileSync, copyFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { driverFor } from "../src/harnesses/index.ts";
import type { HarnessDriver } from "../src/harnesses/types.ts";
import type { AgentRow } from "../src/http/wire.ts";
import {
	callTouches,
	parseQuestion,
	rank,
	workFrom,
} from "../src/service/ask-core.ts";
import type { PulsarService } from "../src/service/index.ts";
import {
	newParseState,
	type TranscriptEvent,
} from "../src/transcripts/types.ts";
import { createHttpRig } from "./http-harness.ts";

const FIX = join(import.meta.dir, "fixtures", "transcripts");
const CLAUDE_LOG = join(FIX, "claude", "session.jsonl");
const CODEX_LOG = join(
	FIX,
	"codex",
	"rollout-2026-11-10T11-00-00-0000bbbb-1111-4222-8333-444455556666.jsonl",
);
const parsed = (harness: string, file: string) =>
	(driverFor(harness) as HarnessDriver).transcript!.parse(
		readFileSync(file, "utf8"),
		newParseState({ atStart: true }),
	);

test("workFrom & callTouches track real edits, apply_patch & isolate denied sibling", () => {
	const claudeWork = workFrom(parsed("claude", CLAUDE_LOG), "/work/demo");
	expect(claudeWork.touches.map((t) => [t.verb, t.path])).toEqual([
		["Edited", "/work/demo/src/auth/session.ts"],
	]);
	expect(claudeWork.lastText).toBeTruthy();
	expect(
		workFrom(parsed("codex", CODEX_LOG), "/work/demo").touches.map((t) => [
			t.verb,
			t.path,
		]),
	).toEqual([["Patched", "/work/demo/src/net.ts"]]);

	const events: TranscriptEvent[] = ["left", "right"].flatMap(
		(sidechain, i) => {
			const tool = {
				name: "edit",
				callId: "1",
				cwd: `/checkout/${sidechain}`,
				input: { path: "same.ts" },
			};
			return [
				{
					id: `call-${i}`,
					sidechain,
					ts: 1,
					role: "assistant",
					kind: "tool_call",
					tool,
					text: "",
				},
				{
					id: `result-${i}`,
					sidechain,
					ts: 2,
					role: "tool",
					kind: "tool_result",
					tool: { ...tool, detail: { denied: i === 0 } },
					text: "",
				},
			];
		},
	);
	expect(workFrom(events, "/parent").touches.map((t) => t.path)).toEqual([
		"/checkout/right/same.ts",
	]);

	expect(callTouches("edit", { path: "src/a.ts" }, "/w")).toEqual([
		{ path: "/w/src/a.ts", verb: "Edited" },
	]);
	expect(callTouches("write", { filePath: "/x/b.md" }, "/w")).toEqual([
		{ path: "/x/b.md", verb: "Wrote" },
	]);
	expect(
		callTouches("MultiEdit", { file_path: "../c.ts", edits: [] }, "/w/sub"),
	).toEqual([{ path: "/w/c.ts", verb: "Edited" }]);
	expect(
		callTouches(
			"exec_command",
			{
				cmd: "apply_patch <<'EOF'\n*** Begin Patch\n*** Add File: d.ts\n+x\n*** Delete File: e.ts\n*** End Patch\nEOF",
			},
			"/w",
		),
	).toEqual([
		{ path: "/w/d.ts", verb: "Wrote" },
		{ path: "/w/e.ts", verb: "Deleted" },
	]);
	expect([
		callTouches("Read", { file_path: "/w/a.ts" }, "/w"),
		callTouches("bash", { command: "ls" }, "/w"),
	]).toEqual([[], []]);
});

test("parseQuestion & rank score scope, tags, branch/words & caller exclusion", () => {
	const metaRows = [
		{ name: "fixer", project: "demo", machine: "studio", branch: "fix-1378" },
	] as AgentRow[];
	expect(
		parseQuestion("who is editing src/auth/session.ts on demo?", metaRows),
	).toMatchObject({ paths: ["src/auth/session.ts"], projects: ["demo"] });
	expect(parseQuestion("who has PR 1402 or #1378", metaRows).numbers).toEqual([
		"1402",
		"1378",
	]);
	expect(parseQuestion("what is fixer doing", metaRows).agents).toEqual([
		"fixer",
	]);
	expect(parseQuestion("who's idle on studio", metaRows)).toMatchObject({
		state: "idle",
		machines: ["studio"],
	});
	expect(parseQuestion("anyone on fix-1378", metaRows).branches).toEqual([
		"fix-1378",
	]);
	expect(parseQuestion("who touched package.json", metaRows).paths).toEqual([
		"package.json",
	]);

	const mk = (over: Partial<AgentRow>) =>
		({
			name: "a",
			id: "a",
			project: "demo",
			machine: "m",
			branch: null,
			tags: [],
			state: "idle",
			lastSeen: 0,
			activity: null,
			cwd: null,
			...over,
		}) as AgentRow;
	const list = [mk({ id: "1" }), mk({ id: "2", state: "busy" })];
	expect(
		rank(
			"who is idle on demo",
			parseQuestion("who is idle on demo", list),
			list,
			() => null,
		).matches.map((m) => m.agent.id),
	).toEqual(["1"]);
	expect(
		rank(
			"who works on quantum",
			parseQuestion("who works on quantum", list),
			list,
			() => null,
		).total,
	).toBe(0);

	const rev = mk({ id: "rev", name: "rev", tags: ["role:reviewer"] });
	const ev =
		rank(
			"who is the reviewer",
			parseQuestion("who is the reviewer", [rev]),
			[rev],
			() => null,
		).matches[0]?.evidence ?? [];
	expect(ev).toContain("tag role:reviewer");
	expect(ev.join(" ")).not.toContain("branch null");

	const bRows = [
		mk({
			id: "caller",
			name: "me",
			project: "pulsar",
			branch: "windows",
			activity: "Reading files",
			lastSeen: 100,
		}),
		mk({
			id: "worker",
			name: "reduce-cli-setup-noise",
			project: "pulsar",
			branch: "windows",
			activity: "Windows parity: CI job, process/lock",
			lastSeen: 100,
		}),
		mk({
			id: "bystander",
			name: "other",
			project: "pulsar",
			branch: "windows",
			activity: null,
			lastSeen: 100,
		}),
	];
	const q = "who is working on windows parity";
	expect(
		rank(
			q,
			parseQuestion(q, bRows),
			bRows,
			() => null,
			1000,
			20,
			"caller",
		).matches.map((m) => m.agent.name),
	).toEqual(["reduce-cli-setup-noise"]);
	expect(
		rank(
			"what is me doing",
			parseQuestion("what is me doing", bRows),
			bRows,
			() => null,
			1000,
			20,
			"caller",
		).matches.map((m) => m.agent.name),
	).toEqual(["me"]);
});

describe("ask on a daemon (askPool)", () => {
	let rig: Awaited<ReturnType<typeof createHttpRig>>;
	let store: Awaited<ReturnType<typeof createHttpRig>>["store"];
	let service: PulsarService;
	let base: string;
	const logs = new Map<string, string>();
	const ask = async (question: string, selector?: string) =>
		service.askPool(
			{ question, ...(selector ? { selector } : {}) },
			{ kind: "human", login: "me@example.com", node: "phone" },
		);

	beforeAll(async () => {
		rig = await createHttpRig({
			prefix: "ask",
			tempDir: true,
			service: (dir) => {
				for (const [id, src] of [
					["c1", CLAUDE_LOG],
					["x1", CODEX_LOG],
				] as const) {
					const file = join(dir!, `${id}.jsonl`);
					copyFileSync(src, file);
					logs.set(id, file);
				}
				return {
					transcripts: {
						resolve: (agent) => {
							const path = agent.sessionId
								? logs.get(agent.sessionId)
								: undefined;
							const support = driverFor(agent.harness)?.transcript;
							return path && support
								? {
										source: { kind: "file", path },
										parse: support.parse,
										cwd: agent.cwd,
									}
								: null;
						},
					},
				};
			},
		});
		({ service, store, base } = rig);
		for (const [h, s, n, tags] of [
			["claude", "c1", "fixer", ["pr:1402"]],
			["codex", "x1", "netter", []],
			["pi", "p1", "bystander", []],
		] as const)
			rig.seedAgent({
				harness: h,
				sessionId: s,
				branch: n === "netter" ? "fix-1378" : "main",
				tags: [...tags],
				name: n,
				status: "idle",
			});
	});
	afterAll(() => rig.close());

	test("transcript evidence, caller privacy, mtime cache, metadata matching & retired HTTP route", async () => {
		const r = await ask("who is editing src/auth/session.ts?");
		expect(r.matches.map((m) => m.agent.name)).toEqual(["fixer"]);
		expect(r.matches[0]!.evidence[0]).toMatch(
			/^Edited src\/auth\/session\.ts \d+[smhd] ago$/,
		);
		const net = await ask("who touched net.ts");
		expect([
			net.matches[0]!.agent.name,
			/^Patched src\/net\.ts/.test(net.matches[0]!.evidence[0]!),
		]).toEqual(["netter", true]);
		expect(store.auditLog(5)).toEqual([]);

		const asUser = await service.askPool(
			{ question: "what is fixer doing" },
			{ kind: "human", login: "me@example.com", node: "phone" },
		);
		const asAgent = await service.askPool(
			{ question: "what is fixer doing" },
			{ kind: "agent", agentId: "pi:p1" },
		);
		expect(
			asUser.matches[0]!.evidence.some((e) => e.startsWith("last said: ")),
		).toBe(true);
		expect([
			asAgent.matches[0]!.agent.name,
			asAgent.matches[0]!.evidence.some((e) => e.startsWith("last said: ")),
		]).toEqual(["fixer", false]);

		const before = service.ask.reads;
		await ask("who touched net.ts");
		expect(service.ask.reads).toBe(before);
		appendFileSync(logs.get("x1")!, "\n");
		await ask("who touched net.ts");
		expect(service.ask.reads).toBeGreaterThan(before);

		expect((await ask("who has PR 1402")).matches[0]).toMatchObject({
			agent: { name: "fixer" },
			evidence: ["PR #1402"],
		});
		expect((await ask("who is on issue 1378")).matches[0]!.evidence).toContain(
			"branch fix-1378",
		);
		expect((await ask("who is idle on demo")).total).toBe(3);
		expect((await ask("who touched net.ts", "harness=claude")).total).toBe(0);

		const res = await fetch(`${base}/api/v1/ask`, {
			method: "POST",
			headers: { "X-Pulsar": "1", "Content-Type": "application/json" },
			body: JSON.stringify({ question: "who touched net.ts" }),
		});
		expect(res.status).toBe(404);
	});
});
