import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { appendFileSync, copyFileSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { driverFor } from "../src/harnesses/index.ts";
import type { HarnessDriver } from "../src/harnesses/types.ts";
import type { ChangesSummary, FileDiff } from "../src/http/wire.ts";
import { authorize } from "../src/service/authorize.ts";
import type { Agent } from "../src/types.ts";
import { cleanupRepos, g, gitRepo, tmpFolder } from "./git-repo.ts";
import { until } from "./helpers.ts";
import { createHttpRig } from "./http-harness.ts";

const PI = join(
	import.meta.dir,
	"fixtures/transcripts/pi/2026-11-10T12-00-00-000Z_0000dddd-1111-4222-8333-444455556666.jsonl",
);
let rig: Awaited<ReturnType<typeof createHttpRig>>;
const files = new Map<string, string>();
const enc = encodeURIComponent;

function addAgent(sessionId: string, cwd: string | null): Agent {
	const file = join(rig.dir!, `${sessionId}.jsonl`);
	copyFileSync(PI, file);
	files.set(sessionId, file);
	return rig.seedAgent({ sessionId, cwd });
}

beforeAll(async () => {
	const parse = (driverFor("pi") as HarnessDriver).transcript!.parse;
	rig = await createHttpRig({
		prefix: "http-changes",
		tempDir: true,
		service: {
			transcripts: {
				pollMs: 20,
				resolve: (a) =>
					a.sessionId && files.get(a.sessionId)
						? { source: { kind: "file", path: files.get(a.sessionId)! }, parse }
						: null,
			},
			changes: { pollMs: 600_000, debounceMs: 20 },
		},
		http: { hub: { coalesceMs: 60_000 } },
	});
});
afterAll(async () => {
	await rig.close();
	cleanupRepos();
});

describe("changes & inspect HTTP routes", () => {
	test("summary, file diff, change memory, worktree history, error cases & auth", async () => {
		const repo = gitRepo();
		appendFileSync(join(repo, "a.txt"), "four\n");
		const agent = addAgent("ch-1", repo);
		const res = await rig.api(`/api/v1/agents/${enc(agent.id)}/changes`);
		expect([res.status, res.headers.get("cache-control")]).toEqual([
			200,
			"no-store",
		]);
		const s = (await res.json()) as ChangesSummary;
		expect(s).toMatchObject({
			agent: agent.id,
			mode: "worktree",
			available: true,
			branch: "main",
			total: 1,
		});
		const f = await rig.api(
			`/api/v1/agents/${enc(agent.id)}/changes/file?path=a.txt`,
		);
		const d = (await f.json()) as FileDiff;
		expect([f.status, d.patch!.includes("+four"), d.key]).toEqual([
			200,
			true,
			s.files[0]!.key,
		]);

		expect([
			(
				await rig.api(
					`/api/v1/agents/${enc(agent.id)}/changes/file?path=${enc("../../etc/passwd")}`,
				)
			).status,
			(await rig.api(`/api/v1/agents/${enc(agent.id)}/changes/file`)).status,
			(await rig.api(`/api/v1/agents/${enc(agent.id)}/changes?mode=nope`))
				.status,
			(await rig.api("/api/v1/agents/pi%3Anobody/changes")).status,
		]).toEqual([404, 400, 400, 404]);

		const repo2 = gitRepo();
		const chHist = addAgent("ch-history", repo2);
		expect(
			(await rig.service.changes.summary(chHist.id, "worktree")).hasChanges,
		).toBe(false);
		appendFileSync(join(repo2, "a.txt"), "edit\n");
		expect(
			(await rig.service.changes.summary(chHist.id, "worktree")).hasChanges,
		).toBe(true);
		g(repo2, "restore", ".");
		expect(
			await rig.service.changes.summary(chHist.id, "worktree"),
		).toMatchObject({
			total: 0,
			hasChanges: true,
		});

		const edited = addAgent("older-edit", gitRepo());
		const msg = (data: object) =>
			`${JSON.stringify({ type: "message", id: crypto.randomUUID(), timestamp: new Date().toISOString(), message: data })}\n`;
		appendFileSync(
			files.get("older-edit")!,
			msg({
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "prev",
						name: "edit",
						arguments: { path: "a.txt" },
					},
				],
			}) +
				msg({
					role: "toolResult",
					toolCallId: "prev",
					toolName: "edit",
					isError: false,
					content: [{ type: "text", text: "ok" }],
				}),
		);
		expect(
			(await rig.json<ChangesSummary>(`/agents/${enc(edited.id)}/changes`))
				.body,
		).toMatchObject({
			total: 0,
			hasChanges: true,
		});

		expect(
			(await rig.json(`/agents/${enc(addAgent("ch-3", null).id)}/changes`))
				.body,
		).toMatchObject({
			available: false,
			reason: "no_cwd",
		});
		expect(
			(
				await rig.json(
					`/agents/${enc(addAgent("ch-4", tmpFolder()).id)}/changes`,
				)
			).body,
		).toMatchObject({
			available: false,
			reason: "not_a_repo",
		});
		const me = { kind: "agent" as const, agentId: "pi:me" };
		expect(() => authorize(me, "transcript.read", "pi:other")).toThrow();
		expect(() => authorize(me, "transcript.read", "pi:me")).not.toThrow();
	});

	test("changes SSE topic & GET /agents/:id/inspect", async () => {
		const repo = gitRepo();
		const agent = addAgent("ch-sse", repo);
		const sse = await rig.openSse();
		const changes = () =>
			sse.events.filter(
				(e) => e.event === "changes" && e.data.agent === agent.id,
			) as unknown as { data: ChangesSummary }[];
		expect(
			(await sse.subscribe({ changes: { agent: agent.id, mode: "worktree" } }))
				.status,
		).toBe(200);
		await until(() => changes().length === 1, 5000);
		expect(changes()[0]!.data.files).toEqual([]);

		appendFileSync(join(repo, "a.txt"), "edited\n");
		const t = new Date(Date.now() + 5000);
		utimesSync(join(repo, "a.txt"), t, t);
		appendFileSync(
			files.get("ch-sse")!,
			`${JSON.stringify({ type: "message", id: "edit-1", timestamp: "2026-11-10T12:00:09.000Z", message: { role: "user", content: "edited a.txt" } })}\n`,
		);
		await until(() => changes().length >= 2, 5000);
		expect(
			changes()
				.at(-1)!
				.data.files.map((f) => f.path),
		).toEqual(["a.txt"]);
		await sse.close();

		const insp = addAgent("insp-1", gitRepo());
		const r = await rig.json<{ view: string }>(
			`/agents/${enc(insp.id)}/inspect`,
		);
		expect([r.status, r.body.view]).toEqual([200, "summary"]);
		expect(
			(
				await rig.json<{ text: string }>(
					`/agents/${enc(insp.id)}/inspect?view=instructions&note=hi`,
				)
			).body.text,
		).toContain("Note: hi");
		expect(
			(await rig.api(`/api/v1/agents/${enc(insp.id)}/inspect?view=files`))
				.status,
		).toBe(400);
	});

	test("a refused change of a child is a conflict, not a server error", async () => {
		const parent = addAgent("child-commit", gitRepo());
		const res = await rig.post<{ error: { code: string } }>(
			`/api/v1/agents/${enc(`${parent.id}/sub:worker`)}/git/commit`,
			{ files: ["a.txt"], message: "m" },
		);
		expect([res.status, res.body.error.code]).toEqual([409, "unsupported"]);
	});
});
