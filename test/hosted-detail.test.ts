import { expect, test } from "bun:test";
import { delimiter, join } from "node:path";
import { RemoteHosted } from "../src/federation/hosted.ts";
import { cleanHostedDetail, viewHostedDetail } from "../src/hosted/details.ts";
import type { HostedReport } from "../src/hosted/wire.ts";
import { StaticIdentity } from "../src/net/identity.ts";
import { PulsarService } from "../src/service/index.ts";
import type { PoolMachine } from "../src/service/pool.ts";
import { Store } from "../src/store.ts";
import { HttpTransport } from "../src/transport/http.ts";
import { withEnv, withTempDir, writeFakeBin } from "./helpers.ts";

const user = {
	kind: "human",
	login: "owner@example.net",
	node: "home",
} as const;
const cursor = {
	provider: "cursor",
	id: "bc-test",
	machineId: "remote",
} as const;
const task = {
	id: cursor.id,
	title: "Task name",
	status: "Running",
	context: null,
	url: null,
	updatedAt: null,
};
const detail = {
	...cursor,
	state: "ready",
	detail: { kind: "task", task },
} as const;

test("hosted details bound text, sanitize links & validate remote machine/owner", async () => {
	const res = await viewHostedDetail(
		{ ...cursor, provider: "codex" },
		async () =>
			`\u001b[31mCloud status\u001b[0m\r\nOutput\0: ${"x".repeat(45_000)}`,
	);
	if (res.state !== "ready" || res.detail.kind !== "text")
		throw new Error("Missing Codex text");
	expect(res.detail.text).toHaveLength(32_000);
	expect(res.detail.text.slice(0, 23)).toContain("Cloud status\nOutput :");

	const raw = {
		...detail,
		secret: "unused",
		detail: {
			kind: "task",
			task: {
				...task,
				url: "https://cursor.com/agents/bc-test?token=secret#s",
				secret: "u",
			},
		},
	};
	expect(cleanHostedDetail(cursor, raw)).toEqual({
		...detail,
		detail: {
			kind: "task",
			task: { ...task, url: "https://cursor.com/agents/bc-test" },
		},
	});
	expect(
		cleanHostedDetail(cursor, {
			...raw,
			detail: {
				kind: "task",
				task: {
					...task,
					url: "https://cursor.com.evil.example/agents/bc-test",
				},
			},
		}),
	).toEqual(detail);
	expect(cleanHostedDetail(cursor, { ...raw, id: "bc-other" })).toMatchObject({
		state: "unavailable",
		reason: "read-failed",
	});

	let [link, mockRes]: [PoolMachine["link"], unknown] = ["tailnet", detail];
	const remote = new RemoteHosted({
		machines: () => [{ machineId: "remote", name: "Remote", link, agents: 0 }],
		act: async (target, action, as) => {
			expect([target, as]).toEqual(["remote/", user]);
			return action.op === "hosted.detail"
				? { ok: true, detail: mockRes }
				: {
						ok: true,
						page: {
							state: "ready",
							tasks: [task],
							nextCursor: "two",
							secret: "p",
						},
					};
		},
	});
	expect(
		await remote.detail(cursor.provider, cursor.id, cursor.machineId, user),
	).toEqual(detail);
	mockRes = { ...detail, machineId: "other" };
	expect(
		await remote.detail(cursor.provider, cursor.id, cursor.machineId, user),
	).toMatchObject({ state: "unavailable", reason: "read-failed" });
	expect(
		await remote.older(
			{ provider: "cursor", machine: "remote", cursor: "one+/=" },
			user,
		),
	).toEqual({ state: "ready", tasks: [task], nextCursor: "two" });
	link = "asleep";
	expect(
		await remote.detail(cursor.provider, cursor.id, cursor.machineId, user),
	).toMatchObject({ state: "unavailable", reason: "source-unreachable" });
});

test("HTTP detail/pages enforce auth and no-store", () =>
	withTempDir("pulsar-hosted-detail-", async (dir) => {
		const store = new Store(join(dir, "db"));
		const service = new PulsarService({ store, machine: "home", scan: false });
		const http = new HttpTransport(service, {
			identity: new StaticIdentity(user.login, user.node),
			owner: user.login,
			hosts: ["127.0.0.1"],
			port: 0,
			webRoot: null,
		});
		writeFakeBin(
			dir,
			"codex",
			'#!/bin/sh\ncase "$1 $2" in "cloud status") [ "$3" = "cloud-test" ] || exit 1; printf "Test status\\n";; "cloud list") case "$6" in "") printf \'{"tasks":[],"cursor":"page+/="}\';; --cursor=page+/=) printf \'{"tasks":[{"id":"cloud-older"}],"cursor":null}\';; *) exit 1;; esac;; *) exit 1;; esac',
		);
		writeFakeBin(dir, "gh", "#!/bin/sh\nprintf '[]'\n");
		await withEnv(
			{ PATH: [dir, process.env.PATH].filter(Boolean).join(delimiter) },
			async () => {
				try {
					await http.listen();
					const get = (u: string) =>
						fetch(`http://127.0.0.1:${http.port}/api/v1/hosted${u}`, {
							headers: { "X-Pulsar": "1" },
						});
					const local = await get(
						`/codex/tasks/cloud-test?machine=${service.machineId}`,
					);
					expect([
						local.status,
						local.headers.get("cache-control"),
						await local.json(),
					]).toEqual([
						200,
						"no-store",
						expect.objectContaining({
							provider: "codex",
							state: "ready",
							detail: { kind: "text", text: "Test status" },
						}),
					]);
					const first = (await (await get("")).json()) as HostedReport;
					expect(first.providers).toContainEqual(
						expect.objectContaining({
							provider: "codex",
							machineId: service.machineId,
							nextCursor: "page+/=",
						}),
					);
					const page = (await (
						await get(
							`/codex/older?machine=${service.machineId}&cursor=page%2B%2F%3D`,
						)
					).json()) as Record<string, unknown>;
					expect(page).toMatchObject({
						state: "ready",
						tasks: [{ id: "cloud-older" }],
					});
					expect([
						"nextCursor" in page,
						(await get("/codex/tasks/-invalid")).status,
					]).toEqual([false, 400]);
					expect(
						await (await get("/codex/tasks/cloud-test?machine=other")).json(),
					).toMatchObject({
						state: "unavailable",
						reason: "source-unreachable",
					});
					await expect(
						service.hostedTask({ kind: "terminal" }, "codex", "cloud-test"),
					).rejects.toMatchObject({ code: "forbidden" });
				} finally {
					await http.close();
					service.stop();
					store.close();
				}
			},
		);
	}));

test("hosted details validate URLs and follow-up flags for claude-managed", () => {
	const src = {
		provider: "claude-managed" as const,
		id: "ses_1",
		machineId: "home",
	};
	const cleaned = cleanHostedDetail(src, {
		...src,
		state: "ready",
		detail: {
			kind: "task",
			task: {
				id: "ses_1",
				title: "T",
				status: "idle",
				canFollowUp: true,
				context: "agent_1",
				url: null,
				updatedAt: null,
			},
		},
	});
	expect(cleaned.state).toBe("ready");
	if (cleaned.state === "ready" && cleaned.detail.kind === "task") {
		expect(cleaned.detail.task.url).toBeNull();
		expect(cleaned.detail.task.canFollowUp).toBe(true);
	}
	const bad = cleanHostedDetail(src, {
		...src,
		state: "ready",
		detail: {
			kind: "task",
			task: {
				id: "ses_1",
				title: "T",
				status: "idle",
				context: null,
				url: "https://api.anthropic.com/v1/sessions/ses_1",
				updatedAt: null,
			},
		},
	});
	if (bad.state === "ready" && bad.detail.kind === "task") {
		expect(bad.detail.task.url).toBeNull();
	}
});
