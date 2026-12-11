import { afterEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentControl } from "../src/service/agent-control.ts";
import { CheckpointService } from "../src/service/checkpoints.ts";
import { g } from "./git-repo.ts";
import { until } from "./helpers.ts";
import { createHttpRig, createServiceRig } from "./http-harness.ts";

const runGit = (cwd: string, args: string[]) => g(cwd, ...args).trim();
const [ORIGIN, RP, OWNER] = [
	"http://127.0.0.1:7337",
	{ rpId: "127.0.0.1", origins: ["http://127.0.0.1:7337"] },
	"me@example.com",
];

describe("Lock-free checkpoints & commit attribution", () => {
	const dirs: string[] = [],
		cleanups: Array<() => void> = [];
	afterEach(() => {
		for (const fn of cleanups.splice(0)) fn();
		for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
	});
	function initRepo() {
		const dir = mkdtempSync(join(tmpdir(), "pulsar-cp-test-"));
		dirs.push(dir);
		runGit(dir, ["init", "-q", "-b", "main"]);
		writeFileSync(join(dir, "alpha.txt"), "v1\n");
		runGit(dir, ["add", "alpha.txt"]);
		runGit(dir, ["commit", "-q", "-m", "initial commit"]);
		return dir;
	}

	test("creates hidden refs without touching .git/index, deduplicates, rewinds with backup & forks", async () => {
		const repo = initRepo();
		writeFileSync(join(repo, "staged.txt"), "keep-staged\n");
		runGit(repo, ["add", "staged.txt"]);
		const beforeIdx = readFileSync(join(repo, ".git", "index"));

		const { store, attachExtension, close } = createServiceRig();
		cleanups.push(close);
		const checkpoints = new CheckpointService(store);
		const { agent } = attachExtension({
			sessionId: "s_cp1",
			name: "codex@cp",
			cwd: repo,
		});

		writeFileSync(join(repo, "alpha.txt"), "v2\n");
		writeFileSync(join(repo, "beta.txt"), "new-file\n");
		const cp1 = await checkpoints.createCheckpoint(agent, {
			label: "draft v2",
			turnId: "turn_1",
			eventId: "ev_1",
			dedupe: true,
			strict: true,
		});
		expect([
			cp1!.ref.startsWith("refs/pulsar/checkpoints/"),
			(cp1!.filesChanged ?? 0) >= 2,
		]).toEqual([true, true]);
		expect(readFileSync(join(repo, ".git", "index"))).toEqual(beforeIdx);
		expect([
			runGit(repo, ["diff", "--cached", "--name-only"]),
			runGit(repo, ["rev-parse", "--verify", cp1!.ref]),
		]).toEqual(["staged.txt", cp1!.commitSha]);
		expect(
			(await checkpoints.createCheckpoint(agent, {
				dedupe: true,
				strict: true,
			}))!.id,
		).toBe(cp1!.id);

		writeFileSync(join(repo, "alpha.txt"), "v3\n");
		rmSync(join(repo, "beta.txt"));
		writeFileSync(join(repo, "extra.txt"), "should-be-removed\n");
		const rewound = await checkpoints.restoreCheckpoint(agent, cp1!.id);
		expect([
			rewound.checkpoint.id,
			rewound.backupCheckpoint!.label?.includes("pre-restore backup"),
		]).toEqual([cp1!.id, true]);
		expect([
			readFileSync(join(repo, "alpha.txt"), "utf8"),
			readFileSync(join(repo, "beta.txt"), "utf8"),
			existsSync(join(repo, "extra.txt")),
		]).toEqual(["v2\n", "new-file\n", false]);

		await checkpoints.restoreCheckpoint(agent, rewound.backupCheckpoint!.id);
		expect([
			readFileSync(join(repo, "alpha.txt"), "utf8"),
			existsSync(join(repo, "beta.txt")),
			readFileSync(join(repo, "extra.txt"), "utf8"),
		]).toEqual(["v3\n", false, "should-be-removed\n"]);

		const wt = join(mkdtempSync(join(tmpdir(), "pulsar-wt-")), "forked");
		dirs.push(wt);
		runGit(repo, ["worktree", "add", "-q", "-b", "cp-fork", wt, "HEAD"]);
		await checkpoints.applyCheckpointToWorktree(wt, cp1!.id, agent.id);
		expect([
			readFileSync(join(wt, "alpha.txt"), "utf8"),
			readFileSync(join(wt, "beta.txt"), "utf8"),
		]).toEqual(["v2\n", "new-file\n"]);
	});

	test("attributes turn & explicit commits for git why prefix lookup", async () => {
		const repo = initRepo();
		const { store, service, attachExtension, close } = createServiceRig();
		cleanups.push(close);
		const checkpoints = new CheckpointService(store);
		const { agent } = attachExtension({
			sessionId: "s_attr",
			name: "claude@attr",
			harness: "claude",
			branch: "feat/attr",
			cwd: repo,
		});

		await checkpoints.observeBusy(agent);
		writeFileSync(join(repo, "auth.ts"), "export const lock = true;\n");
		runGit(repo, ["add", "auth.ts"]);
		runGit(repo, ["commit", "-q", "-m", "Add token refresh lock"]);
		const headSha = runGit(repo, ["rev-parse", "HEAD"]);
		const rec = await checkpoints.syncCommitAttributions(agent, {
			turnId: "t_attr",
			eventId: "ev_attr",
			summary: "fallback summary",
		});
		expect([rec.length, rec[0]!.sha]).toEqual([1, headSha]);
		expect(
			store.getCommitAttribution(headSha.slice(0, 7), realpathSync(repo)),
		).toMatchObject({
			sha: headSha,
			agentId: agent.id,
			agentName: "claude@attr",
			harness: "claude",
			summary: "Add token refresh lock",
			turnId: "t_attr",
			eventId: "ev_attr",
		});
		expect(
			(
				await service.gitWhy(headSha.slice(0, 7), repo, {
					kind: "human",
					login: OWNER,
					node: "laptop",
				})
			).attribution?.sha,
		).toBe(headSha);

		writeFileSync(join(repo, "ui.ts"), "export const v = 1;\n");
		runGit(repo, ["add", "ui.ts"]);
		runGit(repo, ["commit", "-q", "-m", "Ship UI toggle"]);
		const sha2 = runGit(repo, ["rev-parse", "HEAD"]);
		await checkpoints.recordExplicitCommit(
			agent,
			sha2.slice(0, 7),
			"Ship UI toggle",
		);
		expect([
			store.getCommitAttribution(sha2.slice(0, 8))?.sha,
			store.listAgentCommits(agent.id).length,
		]).toEqual([sha2, 2]);
	});

	test("manage_agent checkpoint auto-allows owned descendant while restore requires confirmation", async () => {
		const repo = initRepo();
		const { store, service, attachExtension, enrollPasskey, close } =
			createServiceRig({ service: { approvals: { timeoutMs: 10_000 } } });
		store.setAgentControlPolicy("auto-owned");
		cleanups.push(close);

		const launched: Array<{ params: Record<string, unknown> }> = [];
		const control = new AgentControl({
			store,
			registry: service.registry,
			approvals: service.approvals,
			inspector: service.inspector,
			controls: service.controls,
			events: service.events,
			sessionHistory: () => (service as unknown as { history: never }).history,
			checkpoints: service.checkpoints,
			machineName: () => "studio",
			launchStart: async (_u, _m, params) => {
				launched.push({ params: params as unknown as Record<string, unknown> });
				return {
					id: "l_cp",
					machineId: service.machineId,
					machine: "studio",
					harness: params.harness,
					cwd: params.cwd,
					branch: null,
					step: "done",
					detail: null,
					error: null,
					agentId: null,
					session: null,
					prompt: false,
					sent: false,
					startedAt: Date.now(),
					updatedAt: Date.now(),
				};
			},
			stopAgent: (p, id) => service.stopAgent(p, id),
		});
		const parent = attachExtension({
			sessionId: "s_parent-ctl",
			name: "parent-ctl",
			cwd: repo,
		});
		const child = attachExtension({
			sessionId: "s_child-ctl",
			name: "child-ctl",
			cwd: repo,
		});
		store.setLineage(child.agent.id, parent.agent.id, "spawn");
		const auth = await enrollPasskey({
			origin: ORIGIN,
			rpId: RP.rpId,
			label: "Touch",
			owner: OWNER,
		});

		writeFileSync(join(repo, "alpha.txt"), "child-edit\n");
		const cpRes = await control.execute(parent.caller, {
			action: "checkpoint",
			target: `agent:${child.agent.name}`,
			label: "owned-save",
		});
		expect(cpRes).toMatchObject({
			ok: true,
			approvedBy: "policy",
			checkpoint: { label: "owned-save" },
		});
		const forkRes = await control.execute(parent.caller, {
			action: "fork",
			target: `agent:${child.agent.name}`,
			ref: cpRes.checkpoint!.id,
		});
		expect([forkRes.ok, launched[0]?.params.checkpointRef]).toEqual([
			true,
			cpRes.checkpoint!.id,
		]);

		writeFileSync(join(repo, "alpha.txt"), "dirty-after-save\n");
		const restorePromise = control.execute(parent.caller, {
			action: "restore",
			target: `agent:${child.agent.name}`,
			ref: cpRes.checkpoint!.id,
		});
		await until(() => service.approvals.pendingFor(parent.agent.id).length > 0);
		const card = service.approvals.pendingFor(parent.agent.id)[0]!;
		expect(card.tool).toBe("pulsar.manage_agent");
		const opts = await service.approvals.options(
			{ kind: "human", login: OWNER, node: "phone" },
			RP,
			card.requestId,
			"allow-once",
			{ note: null },
		);
		if ("register" in opts) throw new Error("unexpected registration");
		await service.approvals.decide(
			{ kind: "human", login: OWNER, node: "phone" },
			RP,
			card.requestId,
			{
				decision: "allow-once",
				assertion: auth.assert(opts.options as { challenge: string }),
			},
		);
		expect([
			(await restorePromise).approvedBy,
			readFileSync(join(repo, "alpha.txt"), "utf8"),
		]).toEqual(["confirm", "child-edit\n"]);
	});

	test("HTTP checkpoint, restore & git why routes enforce session auth and persist", async () => {
		const repo = initRepo();
		const rig = await createHttpRig({ owner: OWNER });
		cleanups.push(rig.close);
		const { agent } = rig.attachExtension({
			sessionId: "s_http_cp",
			name: "http-cp",
			cwd: repo,
		});
		const { token } = await rig.startSession({ label: "Mac" });

		writeFileSync(join(repo, "alpha.txt"), "http-cp-1\n");
		const created = await rig.postAs<{
			ok: boolean;
			checkpoint: { id: string };
		}>(
			`/agents/${encodeURIComponent(agent.id)}/checkpoints`,
			{ label: "http save" },
			token,
		);
		expect([created.status, created.body.ok]).toEqual([200, true]);
		const listed = await rig.json<{ items: Array<{ id: string }> }>(
			`/agents/${encodeURIComponent(agent.id)}/checkpoints`,
		);
		expect([
			listed.status,
			listed.body.items.some((c) => c.id === created.body.checkpoint.id),
		]).toEqual([200, true]);

		writeFileSync(join(repo, "alpha.txt"), "http-modified\n");
		expect(
			(
				await rig.postAs(
					`/agents/${encodeURIComponent(agent.id)}/checkpoints/${encodeURIComponent(created.body.checkpoint.id)}/restore`,
					{},
					token,
				)
			).status,
		).toBe(200);
		expect(readFileSync(join(repo, "alpha.txt"), "utf8")).toBe("http-cp-1\n");

		writeFileSync(join(repo, "gamma.txt"), "x\n");
		runGit(repo, ["add", "gamma.txt"]);
		runGit(repo, ["commit", "-q", "-m", "Commit via HTTP test"]);
		const sha = runGit(repo, ["rev-parse", "HEAD"]);
		await rig.service.checkpoints.recordExplicitCommit(
			agent,
			sha,
			"Commit via HTTP test",
		);
		const why = await rig.json<{
			attribution: { agentId: string; summary: string } | null;
		}>(`/git/why?sha=${encodeURIComponent(sha.slice(0, 7))}`);
		expect([why.status, why.body.attribution]).toEqual([
			200,
			expect.objectContaining({
				agentId: agent.id,
				summary: "Commit via HTTP test",
			}),
		]);
	});
});
