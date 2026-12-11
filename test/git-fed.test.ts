import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import type { GitStatus } from "../src/http/wire.ts";
import { fakeGh } from "./fake-gh.ts";
import { createFedHarness, type FedNode as Node } from "./fed-harness.ts";
import { cleanupRepos, g, gitRepo, tmpFolder } from "./git-repo.ts";
import { until } from "./helpers.ts";
import type { SoftAuthenticator } from "./webauthn.ts";

setDefaultTimeout(30_000);

process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";
for (const k of ["AUTHOR", "COMMITTER"]) {
	process.env[`GIT_${k}_NAME`] = "t";
	process.env[`GIT_${k}_EMAIL`] = "t@example.com";
}
const gh = fakeGh();
process.env.FAKE_GH_DIR = gh.dir;
process.env.PATH = `${gh.dir}${delimiter}${process.env.PATH ?? ""}`;

const {
	tailnet,
	originOf,
	startNode,
	stopAll,
	discoverAll,
	agent,
	enrollOn,
	rawApi,
} = createFedHarness("gitfed");

let home: Node;
let relay: Node;
let repo: string;
let bare: string;
let address: string;
let phone: SoftAuthenticator;

beforeAll(async () => {
	tailnet.add("phone");
	home = await startNode("home");
	relay = await startNode("relay");
	bare = tmpFolder();
	g(bare, "init", "-q", "--bare");
	repo = gitRepo();
	g(repo, "remote", "add", "origin", "https://github.com/acme/demo.git");
	g(repo, "config", "remote.origin.pushurl", bare);
	g(repo, "push", "-q", "-u", "origin", "main");
	g(repo, "switch", "-q", "-c", "feat");
	const homeAgent = agent(home, { name: "hotel", cwd: repo }).agent.id;
	await discoverAll();
	address = `${home.service.machineId}/${homeAgent}`;
	await until(() => relay.service.registry.find(address) !== undefined, 5000);
	phone = await enrollOn(home);
});

afterAll(async () => {
	await stopAll();
	cleanupRepos();
});

const enc = encodeURIComponent;
const api = (path: string, body?: unknown) =>
	rawApi("relay", path, {
		method: body === undefined ? "GET" : "POST",
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
async function signed(op: string, params: unknown) {
	const res = await api("/acting/options", { op, agent: address, params });
	expect(res.status).toBe(200);
	return phone.assert((await res.json()) as { challenge: string }, {
		origin: originOf("relay"),
	});
}

test("relayed git status, commit/push/PR with exact single-use WebAuthn proofs, clean refusal & PR review", async () => {
	appendFileSync(join(repo, "a.txt"), "four\n");
	const st = await api(`/agents/${enc(address)}/git/status`);
	expect(st.status).toBe(200);
	expect(await st.json()).toMatchObject({
		agent: address,
		available: true,
		branch: "feat",
		dirty: 1,
		github: true,
		gh: "ok",
	} satisfies Partial<GitStatus>);
	expect(
		await (await api(`/agents/${enc(address)}/git/pr`)).json(),
	).toMatchObject({ agent: address, pr: null });

	gh.set({ prs: {}, next: 5 });
	const params = { files: ["a.txt"], message: "Relayed" };
	const badCommit = await signed("git.commit", { ...params, message: "Other" });
	expect(
		(
			await api(`/agents/${enc(address)}/git/commit`, {
				...params,
				assertion: badCommit,
			})
		).status,
	).toBe(403);
	expect(g(repo, "log", "-1", "--format=%s").trim()).toBe("init");
	expect((await api(`/agents/${enc(address)}/git/commit`, params)).status).toBe(
		401,
	);

	const assertion = await signed("git.commit", params);
	const committed = await api(`/agents/${enc(address)}/git/commit`, {
		...params,
		assertion,
	});
	expect(committed.status).toBe(200);
	expect(await committed.json()).toMatchObject({
		branch: "feat",
		subject: "Relayed",
	});
	expect(
		(
			await api(`/agents/${enc(address)}/git/commit`, {
				...params,
				assertion,
			})
		).status,
	).toBe(403);

	const pushed = await api(`/agents/${enc(address)}/git/push`, {
		assertion: await signed("git.push", {}),
	});
	expect(pushed.status).toBe(200);
	expect(await pushed.json()).toMatchObject({
		pushed: true,
		upstream: "origin/feat",
	});
	expect(g(bare, "log", "-1", "--format=%s", "feat").trim()).toBe("Relayed");

	const pr = await api(`/agents/${enc(address)}/git/pr`, {
		assertion: await signed("git.pr", {}),
	});
	expect(pr.status).toBe(200);
	expect(await pr.json()).toMatchObject({ created: true, pr: { number: 5 } });

	const clean = await api(`/agents/${enc(address)}/git/commit`, {
		files: ["a.txt"],
		message: "Again",
		assertion: await signed("git.commit", {
			files: ["a.txt"],
			message: "Again",
		}),
	});
	expect(clean.status).toBe(409);
	expect(((await clean.json()) as { error: unknown }).error).toEqual({
		code: "git_refused",
		message: "Worktree is clean. Make changes before committing.",
	});

	const head = "c".repeat(40);
	const thread = "PRRT_kwDOFed1";
	gh.set({
		prs: {
			feat: {
				number: 5,
				url: "https://github.com/acme/demo/pull/5",
				title: "Relayed",
				state: "OPEN",
				baseRefName: "main",
				headRefName: "feat",
				headRefOid: head,
				body: "",
				statusCheckRollup: [],
				reviews: [],
			},
		},
		files: [
			{
				filename: "a.txt",
				status: "modified",
				additions: 1,
				deletions: 0,
				changes: 1,
				patch: "@@ -1 +1,2 @@\n one\n+four",
			},
		],
		threads: [
			{
				id: thread,
				isResolved: false,
				viewerCanResolve: true,
				viewerCanReply: true,
				path: "a.txt",
				line: 2,
				diffSide: "RIGHT",
				comments: { nodes: [{ databaseId: 1, body: "Hm" }] },
			},
		],
		threadPrs: { [thread]: { number: 5, repo: "acme/demo" } },
	});
	const rev = await api(`/agents/${enc(address)}/git/review`);
	expect(rev.status).toBe(200);
	expect(await rev.json()).toMatchObject({
		agent: address,
		pr: { number: 5 },
		head,
		files: [{ path: "a.txt" }],
		threads: [{ id: thread, line: 2 }],
	});
	expect(
		await (
			await api(`/agents/${enc(address)}/git/review/file?path=a.txt`)
		).json(),
	).toMatchObject({
		agent: address,
		path: "a.txt",
		patch: "@@ -1 +1,2 @@\n one\n+four",
	});
	expect(
		(await api(`/agents/${enc(address)}/git/review/file?path=b.txt`)).status,
	).toBe(404);

	const resolve = { number: 5, thread, resolved: true };
	expect(
		(
			await api(`/agents/${enc(address)}/git/resolve`, {
				...resolve,
				assertion: await signed("git.resolve", { ...resolve, resolved: false }),
			})
		).status,
	).toBe(403);
	expect(
		(await api(`/agents/${enc(address)}/git/resolve`, resolve)).status,
	).toBe(401);
	expect(
		(
			await api(`/agents/${enc(address)}/git/resolve`, {
				...resolve,
				assertion: await signed("git.resolve", resolve),
			})
		).status,
	).toBe(200);
	expect((gh.state().threads as { isResolved: boolean }[])[0]!.isResolved).toBe(
		true,
	);

	const review = { number: 5, head, event: "comment", body: "Looks fine" };
	expect(
		(
			await api(`/agents/${enc(address)}/git/review`, {
				...review,
				assertion: await signed("git.review", review),
			})
		).status,
	).toBe(200);
	expect(gh.state().submitted).toEqual([
		{ number: "5", commit: head, event: "COMMENT", body: "Looks fine" },
	]);

	const audit = home.store.db
		.prepare(
			"SELECT op FROM audit WHERE op LIKE 'git.%' AND ok = 1 ORDER BY id",
		)
		.all() as { op: string }[];
	expect(audit.map((a) => a.op)).toEqual([
		"git.commit.relayed",
		"git.commit",
		"git.push.relayed",
		"git.push",
		"git.pr.relayed",
		"git.pr",
		"git.commit.relayed",
		"git.resolve.relayed",
		"git.resolve",
		"git.review.relayed",
		"git.review",
	]);
});
