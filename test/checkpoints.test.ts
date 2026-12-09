import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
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
import { StaticIdentity } from "../src/http/identity.ts";
import type {
	SessionOptionsResponse,
	SessionVerifyResponse,
} from "../src/http/wire.ts";
import { AgentControl } from "../src/service/agent-control.ts";
import type { Caller } from "../src/service/caller.ts";
import { CheckpointService } from "../src/service/checkpoints.ts";
import { PulsarService } from "../src/service/index.ts";
import { Store } from "../src/store.ts";
import { HttpTransport } from "../src/transport/http.ts";
import { registration, until } from "./helpers.ts";
import { SoftAuthenticator } from "./webauthn.ts";

const GIT_ENV: NodeJS.ProcessEnv = {
	...process.env,
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_AUTHOR_NAME: "Test User",
	GIT_AUTHOR_EMAIL: "test@example.com",
	GIT_COMMITTER_NAME: "Test User",
	GIT_COMMITTER_EMAIL: "test@example.com",
};

function runGitSync(cwd: string, args: string[]): string {
	return execFileSync("git", ["-C", cwd, ...args], {
		env: GIT_ENV,
		encoding: "utf8",
	}).trim();
}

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

		const store = new Store(":memory:");
		const checkpoints = new CheckpointService(store);
		const service = new PulsarService({
			store,
			scan: false,
			machine: "studio",
		});
		cleanups.push(() => {
			service.stop();
			store.close();
		});

		const caller: Caller = {
			principal: { kind: "terminal" },
			closed: new AbortController().signal,
			emit: () => {},
		};
		service.attach(caller);
		service.setRole(caller, "extension");
		const agent = service.registerAgent(
			caller,
			registration({ sessionId: "s_cp1", name: "codex@cp", cwd: repo }),
		);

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
		const store = new Store(":memory:");
		const checkpoints = new CheckpointService(store);
		const service = new PulsarService({
			store,
			scan: false,
			machine: "studio",
		});
		cleanups.push(() => {
			service.stop();
			store.close();
		});

		const caller: Caller = {
			principal: { kind: "terminal" },
			closed: new AbortController().signal,
			emit: () => {},
		};
		service.attach(caller);
		service.setRole(caller, "extension");
		const agent = service.registerAgent(
			caller,
			registration({
				sessionId: "s_attr",
				name: "claude@attr",
				harness: "claude",
				branch: "feat/attr",
				cwd: repo,
			}),
		);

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
		const store = new Store(":memory:");
		store.setAgentControlPolicy("auto-owned");
		const service = new PulsarService({
			store,
			scan: false,
			machine: "studio",
			approvals: { timeoutMs: 10_000 },
		});
		cleanups.push(() => {
			service.stop();
			store.close();
		});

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

		const connect = (name: string) => {
			const ac = new AbortController();
			const caller: Caller = {
				principal: { kind: "terminal" },
				closed: ac.signal,
				emit: () => {},
			};
			service.attach(caller);
			service.setRole(caller, "extension");
			const agent = service.registerAgent(
				caller,
				registration({ sessionId: `s_${name}`, name, cwd: repo }),
			);
			return { caller, agent };
		};
		const parent = connect("parent-ctl");
		const child = connect("child-ctl");
		store.setLineage(child.agent.id, parent.agent.id, "spawn");

		// Passkey setup for confirming destructive restore
		const auth = new SoftAuthenticator({ origin: ORIGIN, rpId: RP.rpId });
		const reg = await service.approvals.passkeys.registrationOptions(
			OWNER,
			RP,
			{ label: "Touch" },
		);
		await service.approvals.passkeys.verifyRegistration(
			OWNER,
			RP,
			auth.register(reg),
		);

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
		const store = new Store(":memory:");
		const service = new PulsarService({
			store,
			scan: false,
			machine: "studio",
		});
		const http = new HttpTransport(service, {
			identity: new StaticIdentity(OWNER, "mac"),
			owner: OWNER,
			hosts: ["127.0.0.1"],
			port: 0,
			webRoot: null,
		});
		await http.listen();
		const origin = `http://127.0.0.1:${http.port}`;
		const base = `${origin}/api/v1`;
		cleanups.push(() => {
			void http.close();
			service.stop();
			store.close();
		});

		const caller: Caller = {
			principal: { kind: "terminal" },
			closed: new AbortController().signal,
			emit: () => {},
		};
		service.attach(caller);
		service.setRole(caller, "extension");
		const agent = service.registerAgent(
			caller,
			registration({ sessionId: "s_http_cp", name: "http-cp", cwd: repo }),
		);

		const headers = {
			Origin: origin,
			"X-Pulsar": "1",
			"Content-Type": "application/json",
		};
		const auth = new SoftAuthenticator({
			origin,
			rpId: "localhost",
		});
		const rOpts = (await (
			await fetch(`${base}/passkeys/register/options`, {
				method: "POST",
				headers,
				body: JSON.stringify({ label: "Mac" }),
			})
		).json()) as { options: Parameters<SoftAuthenticator["register"]>[0] };
		const regVerify = await fetch(`${base}/passkeys/register/verify`, {
			method: "POST",
			headers,
			body: JSON.stringify({ response: auth.register(rOpts.options) }),
		});
		expect(regVerify.status).toBe(200);
		const optsRes = await fetch(`${base}/session/options`, {
			method: "POST",
			headers,
			body: JSON.stringify({ device: "Mac" }),
		});
		expect(optsRes.status).toBe(200);
		const opts = (await optsRes.json()) as SessionOptionsResponse;
		const verifyRes = await fetch(`${base}/session/verify`, {
			method: "POST",
			headers,
			body: JSON.stringify({
				requestId: opts.requestId,
				assertion: auth.assert(opts.options as never),
			}),
		});
		expect(verifyRes.status).toBe(200);
		const session = (await verifyRes.json()) as SessionVerifyResponse;
		const sessionHeaders = {
			...headers,
			Authorization: `Bearer ${session.token}`,
		};

		writeFileSync(join(repo, "alpha.txt"), "http-cp-1\n");
		const created = await fetch(
			`${base}/agents/${encodeURIComponent(agent.id)}/checkpoints`,
			{
				method: "POST",
				headers: sessionHeaders,
				body: JSON.stringify({ label: "http save" }),
			},
		);
		expect(created.status).toBe(200);
		const cpJson = (await created.json()) as {
			ok: boolean;
			checkpoint: { id: string };
		};
		expect(cpJson.ok).toBe(true);

		const listed = await fetch(
			`${base}/agents/${encodeURIComponent(agent.id)}/checkpoints`,
			{ headers },
		);
		expect(listed.status).toBe(200);
		const listJson = (await listed.json()) as { items: Array<{ id: string }> };
		expect(listJson.items.some((c) => c.id === cpJson.checkpoint.id)).toBe(
			true,
		);

		writeFileSync(join(repo, "alpha.txt"), "http-modified\n");
		const restoreRes = await fetch(
			`${base}/agents/${encodeURIComponent(agent.id)}/checkpoints/${encodeURIComponent(cpJson.checkpoint.id)}/restore`,
			{
				method: "POST",
				headers: sessionHeaders,
				body: "{}",
			},
		);
		expect(restoreRes.status).toBe(200);
		expect(readFileSync(join(repo, "alpha.txt"), "utf8")).toBe("http-cp-1\n");

		// Attributed commit query via /git/why
		writeFileSync(join(repo, "gamma.txt"), "x\n");
		runGitSync(repo, ["add", "gamma.txt"]);
		runGitSync(repo, ["commit", "-q", "-m", "Commit via HTTP test"]);
		const sha = runGitSync(repo, ["rev-parse", "HEAD"]);
		await service.checkpoints.recordExplicitCommit(
			agent,
			sha,
			"Commit via HTTP test",
		);

		const why = await fetch(
			`${base}/git/why?sha=${encodeURIComponent(sha.slice(0, 7))}`,
			{ headers },
		);
		expect(why.status).toBe(200);
		const whyJson = (await why.json()) as {
			attribution: { agentId: string; summary: string } | null;
		};
		expect(whyJson.attribution?.agentId).toBe(agent.id);
		expect(whyJson.attribution?.summary).toBe("Commit via HTTP test");
	});
});
