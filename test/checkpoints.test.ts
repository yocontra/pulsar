import { afterEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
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

const runGit = (cwd: string, args: string[]) => g(cwd, ...args).trim(),
	[ORIGIN, RP, OWNER] = [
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
		const beforeIdx = readFileSync(join(repo, ".git", "index")),
			{ store, attachExtension, close } = createServiceRig();
		cleanups.push(close);
		const checkpoints = new CheckpointService(store),
			{ agent } = attachExtension({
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
			readFileSync(join(repo, ".git", "index")).equals(beforeIdx),
			runGit(repo, ["diff", "--cached", "--name-only"]),
			runGit(repo, ["rev-parse", "--verify", cp1!.ref]),
			(await checkpoints.createCheckpoint(agent, {
				dedupe: true,
				strict: true,
			}))!.id,
		]).toEqual([true, true, true, "staged.txt", cp1!.commitSha, cp1!.id]);

		writeFileSync(join(repo, "alpha.txt"), "v3\n");
		rmSync(join(repo, "beta.txt"));
		writeFileSync(join(repo, "extra.txt"), "should-be-removed\n");
		const rewound = await checkpoints.restoreCheckpoint(agent, cp1!.id);
		expect([
			rewound.checkpoint.id,
			rewound.backupCheckpoint!.label?.includes("pre-restore backup"),
			readFileSync(join(repo, "alpha.txt"), "utf8"),
			readFileSync(join(repo, "beta.txt"), "utf8"),
			existsSync(join(repo, "extra.txt")),
		]).toEqual([cp1!.id, true, "v2\n", "new-file\n", false]);

		const wt = join(mkdtempSync(join(tmpdir(), "pulsar-wt-")), "forked");
		dirs.push(wt);
		runGit(repo, ["worktree", "add", "-q", "-b", "cp-fork", wt, "HEAD"]);
		await checkpoints.applyCheckpointToWorktree(wt, cp1!.id, agent.id);
		expect([
			readFileSync(join(wt, "alpha.txt"), "utf8"),
			readFileSync(join(wt, "beta.txt"), "utf8"),
		]).toEqual(["v2\n", "new-file\n"]);
	});

	test("restore removes later files whose path git would quote", async () => {
		const repo = initRepo(),
			{ store, attachExtension, close } = createServiceRig();
		cleanups.push(close);
		const checkpoints = new CheckpointService(store),
			{ agent } = attachExtension({
				sessionId: "s_cp_quote",
				name: "codex@cp",
				cwd: repo,
			});
		const cp = await checkpoints.createCheckpoint(agent, { strict: true });
		// Windows does not allow a double quote in a file name.
		const later = ["café.txt", " lead space.txt"];
		if (process.platform !== "win32") later.push('quo"te.txt');
		for (const name of later) writeFileSync(join(repo, name), "later\n");
		const restored = await checkpoints.restoreCheckpoint(agent, cp!.id);
		expect(later.filter((name) => existsSync(join(repo, name)))).toEqual([]);
		expect(restored.filesRestored).toBe(later.length);
	});

	test("attributes turn & explicit commits for git why prefix lookup", async () => {
		const repo = initRepo(),
			{ store, service, attachExtension, close } = createServiceRig();
		cleanups.push(close);
		const checkpoints = new CheckpointService(store),
			{ agent } = attachExtension({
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
		await checkpoints.syncCommitAttributions(agent, {
			turnId: "t_attr",
			eventId: "ev_attr",
			summary: "fallback",
		});
		expect(
			await service.gitWhy(headSha.slice(0, 7), repo, {
				kind: "human",
				login: OWNER,
				node: "laptop",
			}),
		).toMatchObject({
			attribution: {
				sha: headSha,
				agentId: agent.id,
				agentName: "claude@attr",
				summary: "Add token refresh lock",
				turnId: "t_attr",
			},
		});
	});

	test("commits made between turns are not attributed to the agent", async () => {
		const repo = initRepo(),
			{ store, attachExtension, close } = createServiceRig();
		cleanups.push(close);
		const checkpoints = new CheckpointService(store),
			{ agent } = attachExtension({
				sessionId: "s_between",
				harness: "claude",
				cwd: repo,
			}),
			commit = (msg: string) =>
				runGit(repo, ["commit", "-q", "--allow-empty", "-m", msg]),
			ended = async () =>
				(await checkpoints.syncCommitAttributions(agent)).map((c) => c.summary);

		await checkpoints.observeBusy(agent);
		commit("agent one");
		// The next turn can start while the end of this one is still recorded.
		const first = ended();
		const next = checkpoints.observeBusy(agent);
		expect(await first).toEqual(["agent one"]);
		await next;
		expect(await ended()).toEqual([]);

		commit("human");
		await checkpoints.observeBusy(agent);
		commit("agent two");
		// A short idle moment inside one turn reports busy again.
		await checkpoints.observeBusy(agent);
		expect(await ended()).toEqual(["agent two"]);
	});

	test("manage_agent checkpoint auto-allows owned descendant while restore requires confirmation", async () => {
		const repo = initRepo(),
			{ store, service, attachExtension, enrollPasskey, close } =
				createServiceRig({ service: { approvals: { timeoutMs: 10_000 } } });
		store.setAgentControlPolicy("auto-owned");
		cleanups.push(close);

		const launched: Array<{ params: Record<string, unknown> }> = [],
			control = new AgentControl({
				store,
				registry: service.registry,
				approvals: service.approvals,
				inspector: service.inspector,
				controls: service.controls,
				events: service.events,
				sessionHistory: () =>
					(service as unknown as { history: never }).history,
				checkpoints: service.checkpoints,
				conversation: () => Promise.reject(new Error("none")),
				machineName: () => "studio",
				launchStart: async (_u, _m, params) => {
					launched.push({
						params: params as unknown as Record<string, unknown>,
					});
					return { id: "l_cp" } as never;
				},
				stopAgent: (p, id) => service.stopAgent(p, id),
			}),
			parent = attachExtension({
				sessionId: "s_parent-ctl",
				name: "parent-ctl",
				cwd: repo,
			}),
			child = attachExtension({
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
			}),
			forkRes = await control.execute(parent.caller, {
				action: "fork",
				target: `agent:${child.agent.name}`,
				ref: cpRes.checkpoint!.id,
			});
		expect([
			cpRes.ok,
			cpRes.approvedBy,
			cpRes.checkpoint?.label,
			forkRes.ok,
			launched[0]?.params.checkpointRef,
		]).toEqual([true, "policy", "owned-save", true, cpRes.checkpoint!.id]);

		writeFileSync(join(repo, "alpha.txt"), "dirty-after-save\n");
		const restorePromise = control.execute(parent.caller, {
			action: "restore",
			target: `agent:${child.agent.name}`,
			ref: cpRes.checkpoint!.id,
		});
		await until(() => service.approvals.pendingFor(parent.agent.id).length > 0);
		const card = service.approvals.pendingFor(parent.agent.id)[0]!;
		expect(card.tool).toBe("pulsar.manage_agent");
		const user = { kind: "human" as const, login: OWNER, node: "phone" },
			opts = await service.approvals.options(
				user,
				RP,
				card.requestId,
				"allow-once",
				{ note: null },
			);
		if ("register" in opts) throw new Error("unexpected registration");
		await service.approvals.decide(user, RP, card.requestId, {
			decision: "allow-once",
			assertion: auth.assert(opts.options as { challenge: string }),
		});
		expect([
			(await restorePromise).approvedBy,
			readFileSync(join(repo, "alpha.txt"), "utf8"),
		]).toEqual(["confirm", "child-edit\n"]);
	});

	test("HTTP checkpoint, restore & git why routes enforce session auth and persist", async () => {
		const repo = initRepo(),
			rig = await createHttpRig({ owner: OWNER });
		cleanups.push(rig.close);
		const { agent } = rig.attachExtension({
				sessionId: "s_http_cp",
				name: "http-cp",
				cwd: repo,
			}),
			{ token } = await rig.startSession({ label: "Mac" }),
			aid = encodeURIComponent(agent.id);

		writeFileSync(join(repo, "alpha.txt"), "http-cp-1\n");
		const created = await rig.postAs<{
				ok: boolean;
				checkpoint: { id: string };
			}>(`/agents/${aid}/checkpoints`, { label: "http save" }, token),
			listed = await rig.json<{ items: Array<{ id: string }> }>(
				`/agents/${aid}/checkpoints`,
			);
		expect([
			created.status,
			created.body.ok,
			listed.status,
			listed.body.items.some((c) => c.id === created.body.checkpoint.id),
		]).toEqual([200, true, 200, true]);

		writeFileSync(join(repo, "alpha.txt"), "http-modified\n");
		expect(
			(
				await rig.postAs(
					`/agents/${aid}/checkpoints/${encodeURIComponent(created.body.checkpoint.id)}/restore`,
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
		expect(
			await rig.json(`/git/why?sha=${encodeURIComponent(sha.slice(0, 7))}`),
		).toMatchObject({
			status: 200,
			body: {
				attribution: { agentId: agent.id, summary: "Commit via HTTP test" },
			},
		});
	});
});
