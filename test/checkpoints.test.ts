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

const runGitSync = (cwd: string, args: string[]): string =>
	g(cwd, ...args).trim();

function initTempRepo(): string {
	const dir = mkdtempSync(join(tmpdir(), "pulsar-cp-test-"));
	runGitSync(dir, ["init", "-q", "-b", "main"]);
	writeFileSync(join(dir, "alpha.txt"), "v1\n");
	runGitSync(dir, ["add", "alpha.txt"]);
	runGitSync(dir, ["commit", "-q", "-m", "initial commit"]);
	return dir;
}

const ORIGIN = "http://127.0.0.1:7337";
const RP = { rpId: "127.0.0.1", origins: [ORIGIN] };
const OWNER = "me@example.com";

describe("Lock-free checkpoints & commit attribution", () => {
	const dirs: string[] = [];
	const cleanups: Array<() => void> = [];

	afterEach(() => {
		for (const fn of cleanups.splice(0)) fn();
		for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
	});

	test("creates hidden refs without touching .git/index, deduplicates, rewinds safely with backup, and forks cleanly", async () => {
		const repo = initTempRepo();
		dirs.push(repo);

		// Stage a separate file in the user's real .git/index to prove lock-free isolation.
		writeFileSync(join(repo, "staged.txt"), "keep-staged\n");
		runGitSync(repo, ["add", "staged.txt"]);
		const indexPath = join(repo, ".git", "index");
		const beforeIndexBytes = readFileSync(indexPath);

		const { store, attachExtension, close } = createServiceRig();
		const checkpoints = new CheckpointService(store);
		cleanups.push(close);

		const { agent } = attachExtension({
			sessionId: "s_cp1",
			name: "codex@cp",
			cwd: repo,
		});

		// Turn 1 edits
		writeFileSync(join(repo, "alpha.txt"), "v2\n");
		writeFileSync(join(repo, "beta.txt"), "new-file\n");

		const cp1 = await checkpoints.createCheckpoint(agent, {
			label: "draft v2",
			turnId: "turn_1",
			eventId: "ev_1",
			dedupe: true,
			strict: true,
		});
		expect(cp1).toBeTruthy();
		expect(cp1!.ref.startsWith("refs/pulsar/checkpoints/")).toBe(true);
		expect(cp1!.filesChanged).toBeGreaterThanOrEqual(2);
		expect(readFileSync(indexPath)).toEqual(beforeIndexBytes);
		expect(runGitSync(repo, ["diff", "--cached", "--name-only"])).toBe(
			"staged.txt",
		);
		expect(runGitSync(repo, ["rev-parse", "--verify", cp1!.ref])).toBe(
			cp1!.commitSha,
		);

		// Dedupe returns existing checkpoint when tree & HEAD match.
		const cp1Dup = await checkpoints.createCheckpoint(agent, {
			dedupe: true,
			strict: true,
		});
		expect(cp1Dup!.id).toBe(cp1!.id);

		// Turn 2 mutates files further.
		writeFileSync(join(repo, "alpha.txt"), "v3\n");
		rmSync(join(repo, "beta.txt"));
		writeFileSync(join(repo, "extra.txt"), "should-be-removed\n");

		const rewound = await checkpoints.restoreCheckpoint(agent, cp1!.id);
		expect(rewound.checkpoint.id).toBe(cp1!.id);
		expect(rewound.backupCheckpoint).toBeTruthy();
		expect(rewound.backupCheckpoint!.label).toContain("pre-restore backup");
		expect(readFileSync(join(repo, "alpha.txt"), "utf8")).toBe("v2\n");
		expect(readFileSync(join(repo, "beta.txt"), "utf8")).toBe("new-file\n");
		expect(existsSync(join(repo, "extra.txt"))).toBe(false);

		// Restore pre-restore backup to undo the rewind.
		await checkpoints.restoreCheckpoint(agent, rewound.backupCheckpoint!.id);
		expect(readFileSync(join(repo, "alpha.txt"), "utf8")).toBe("v3\n");
		expect(existsSync(join(repo, "beta.txt"))).toBe(false);
		expect(readFileSync(join(repo, "extra.txt"), "utf8")).toBe(
			"should-be-removed\n",
		);

		// Applying checkpoint to a linked worktree restores exact cp1 contents there.
		const wt = join(mkdtempSync(join(tmpdir(), "pulsar-wt-")), "forked");
		dirs.push(wt);
		runGitSync(repo, ["worktree", "add", "-q", "-b", "cp-fork", wt, "HEAD"]);
		await checkpoints.applyCheckpointToWorktree(wt, cp1!.id, agent.id);
		expect(readFileSync(join(wt, "alpha.txt"), "utf8")).toBe("v2\n");
		expect(readFileSync(join(wt, "beta.txt"), "utf8")).toBe("new-file\n");
	});

	test("attributes turn commits + explicit commits for git why prefix lookup", async () => {
		const repo = initTempRepo();
		dirs.push(repo);
		const { store, service, attachExtension, close } = createServiceRig();
		const checkpoints = new CheckpointService(store);
		cleanups.push(close);

		const { agent } = attachExtension({
			sessionId: "s_attr",
			name: "claude@attr",
			harness: "claude",
			branch: "feat/attr",
			cwd: repo,
		});

		await checkpoints.observeBusy(agent);
		writeFileSync(join(repo, "auth.ts"), "export const lock = true;\n");
		runGitSync(repo, ["add", "auth.ts"]);
		runGitSync(repo, ["commit", "-q", "-m", "Add token refresh lock"]);
		const headSha = runGitSync(repo, ["rev-parse", "HEAD"]);

		const recorded = await checkpoints.syncCommitAttributions(agent, {
			turnId: "t_attr",
			eventId: "ev_attr",
			summary: "fallback summary",
		});
		expect(recorded.length).toBe(1);
		expect(recorded[0]!.sha).toBe(headSha);

		const byPrefix = store.getCommitAttribution(
			headSha.slice(0, 7),
			realpathSync(repo),
		);
		expect(byPrefix).toMatchObject({
			sha: headSha,
			agentId: agent.id,
			agentName: "claude@attr",
			harness: "claude",
			summary: "Add token refresh lock",
			turnId: "t_attr",
			eventId: "ev_attr",
		});
		const viaService = await service.gitWhy(headSha.slice(0, 7), repo, {
			kind: "human",
			login: OWNER,
			node: "laptop",
		});
		expect(viaService.attribution?.sha).toBe(headSha);

		// Explicit short-SHA commit expands to full SHA and avoids duplicate rows.
		writeFileSync(join(repo, "ui.ts"), "export const v = 1;\n");
		runGitSync(repo, ["add", "ui.ts"]);
		runGitSync(repo, ["commit", "-q", "-m", "Ship UI toggle"]);
		const fullSha2 = runGitSync(repo, ["rev-parse", "HEAD"]);
		await checkpoints.recordExplicitCommit(
			agent,
			fullSha2.slice(0, 7),
			"Ship UI toggle",
		);
		expect(store.getCommitAttribution(fullSha2.slice(0, 8))?.sha).toBe(
			fullSha2,
		);
		expect(store.listAgentCommits(agent.id).length).toBe(2);
	});

	test("manage_agent checkpoint is auto-allowed on owned descendant, while restore escalates for confirmation", async () => {
		const repo = initTempRepo();
		dirs.push(repo);
		const { store, service, attachExtension, enrollPasskey, close } =
			createServiceRig({
				service: { approvals: { timeoutMs: 10_000 } },
			});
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

		// Passkey setup for confirming destructive restore
		const auth = await enrollPasskey({
			origin: ORIGIN,
			rpId: RP.rpId,
			label: "Touch",
			owner: OWNER,
		});

		// checkpoint on owned child succeeds via policy
		writeFileSync(join(repo, "alpha.txt"), "child-edit\n");
		const cpRes = await control.execute(parent.caller, {
			action: "checkpoint",
			target: `agent:${child.agent.name}`,
			label: "owned-save",
		});
		expect(cpRes.ok).toBe(true);
		expect(cpRes.approvedBy).toBe("policy");
		expect(cpRes.checkpoint?.label).toBe("owned-save");

		// fork from checkpoint passes checkpointRef
		const forkRes = await control.execute(parent.caller, {
			action: "fork",
			target: `agent:${child.agent.name}`,
			ref: cpRes.checkpoint!.id,
		});
		expect(forkRes.ok).toBe(true);
		expect(launched[0]?.params.checkpointRef).toBe(cpRes.checkpoint!.id);

		// restore on owned child MUST escalate to confirm even under auto-owned!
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
		const restored = await restorePromise;
		expect(restored.approvedBy).toBe("confirm");
		expect(readFileSync(join(repo, "alpha.txt"), "utf8")).toBe("child-edit\n");
	});

	test("HTTP checkpoint, commit attribution, and git why routes enforce session auth and return data", async () => {
		const repo = initTempRepo();
		dirs.push(repo);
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
		expect(created.status).toBe(200);
		expect(created.body.ok).toBe(true);

		const listed = await rig.json<{ items: Array<{ id: string }> }>(
			`/agents/${encodeURIComponent(agent.id)}/checkpoints`,
		);
		expect(listed.status).toBe(200);
		expect(
			listed.body.items.some((c) => c.id === created.body.checkpoint.id),
		).toBe(true);

		writeFileSync(join(repo, "alpha.txt"), "http-modified\n");
		const restoreRes = await rig.postAs(
			`/agents/${encodeURIComponent(agent.id)}/checkpoints/${encodeURIComponent(created.body.checkpoint.id)}/restore`,
			{},
			token,
		);
		expect(restoreRes.status).toBe(200);
		expect(readFileSync(join(repo, "alpha.txt"), "utf8")).toBe("http-cp-1\n");

		// Attributed commit query via /git/why
		writeFileSync(join(repo, "gamma.txt"), "x\n");
		runGitSync(repo, ["add", "gamma.txt"]);
		runGitSync(repo, ["commit", "-q", "-m", "Commit via HTTP test"]);
		const sha = runGitSync(repo, ["rev-parse", "HEAD"]);
		await rig.service.checkpoints.recordExplicitCommit(
			agent,
			sha,
			"Commit via HTTP test",
		);

		const why = await rig.json<{
			attribution: { agentId: string; summary: string } | null;
		}>(`/git/why?sha=${encodeURIComponent(sha.slice(0, 7))}`);
		expect(why.status).toBe(200);
		expect(why.body.attribution?.agentId).toBe(agent.id);
		expect(why.body.attribution?.summary).toBe("Commit via HTTP test");
	});
});
