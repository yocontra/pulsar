import { expect, test } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, delimiter, dirname, join } from "node:path";
import { attachedLine } from "../src/attached-text.ts";
import { acpTranscriptPath } from "../src/harnesses/acp-transcript.ts";
import type { PulsarService } from "../src/service/index.ts";
import { OutgoingPreviews } from "../src/service/outgoing-previews.ts";
import { protectSession } from "../src/service/protect-session.ts";
import {
	checkLaunchPolicy,
	protect,
	protectedId,
} from "../src/service/sensitive-policy.ts";
import { Store } from "../src/store.ts";
import { LiveHistory } from "../src/transcripts/live-history.ts";
import { until, withEnv, withTempDir } from "./helpers.ts";
import { createHttpRig, createServiceRig } from "./http-harness.ts";

test("live history replaces streaming chunks and bounds retained events", () => {
	const history = new LiveHistory();
	const row = {
		id: "a",
		role: "user",
		kind: "text",
		ts: 1,
		text: "alpha",
	} as const;
	history.append(row);
	history.append({ ...row, text: "beta" });
	expect(history.values().map((r) => r.text)).toEqual(["beta"]);
	for (let i = 0; i < 2020; i++) history.append({ ...row, id: String(i) });
	expect(history.values()).toHaveLength(2000);
	expect(history.page(history.page(null).cursor).events.at(-1)?.id).toBe(
		"1919",
	);
	expect(() => history.page("a")).toThrow();
});

test("project restrictions apply to nested workspaces and resumed IDs", async () =>
	withTempDir("ps-policy-", (dir) =>
		withEnv({ PULSAR_HOME: dir }, async () => {
			const sub = join(dir, "work");
			await mkdir(sub);
			await expect(
				checkLaunchPolicy("kiro", sub, "ordinary", true),
			).rejects.toThrow("before resuming");
			await protect("project", dir);
			await expect(checkLaunchPolicy("kiro", sub)).rejects.toThrow(
				"sensitive Kiro",
			);
			await expect(
				checkLaunchPolicy("codex", sub, undefined, true),
			).rejects.toThrow("sensitive Kiro");
			await checkLaunchPolicy("kiro", sub, undefined, true);
		}),
	));

test.skipIf(process.platform === "win32")(
	"only verified owner can control isolated ACP and content never enters normal storage",
	async () =>
		withTempDir("ps-secret-", (dir) =>
			withEnv(
				{
					PULSAR_HOME: join(dir, "state"),
					PATH: dir + delimiter + process.env.PATH,
				},
				async () => {
					const marker = crypto.randomUUID();
					await writeFile(
						join(dir, "kiro-cli"),
						`#!/bin/sh
exec "${process.execPath}" "${dir}/fixture.js" "$@"
`,
						{ mode: 0o700 },
					);
					await writeFile(
						join(dir, "fixture.js"),
						`
import {createInterface} from "node:readline";
const rpc=x=>console.log(JSON.stringify({jsonrpc:"2.0",...x}));
for await(const line of createInterface({input:process.stdin})){
 const {id,method,params}=JSON.parse(line);
 if(method==="initialize")rpc({id,result:{protocolVersion:1,agentCapabilities:{loadSession:true}}});
 if(method==="session/new"){
 if(params.mcpServers.length)process.exit(1);
 rpc({id,result:{sessionId:"fixture"}})}
 if(method==="session/prompt"){
 rpc({method:"session/update",params:{sessionId:"fixture",update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"echo "+params.prompt[0].text}}}});
 rpc({id,result:{stopReason:"end_turn"}})
 }
}`,
					);
					const r = await createHttpRig();
					try {
						const path = "/sensitive";
						expect((await r.post(path, { action: "list" })).status).not.toBe(
							200,
						);
						await r.startSession();
						const opened = await r.postAs<{ id: string }>(path, {
							action: "open",
							harness: "kiro",
							cwd: dir,
						});
						expect(opened.status).toBe(200);
						const id = opened.body.id;
						expect(id).toEqual(expect.stringMatching(/\S/));
						expect(
							(await r.post(path, { action: "read", id })).status,
						).not.toBe(200);
						expect(
							(await r.postAs(path, { action: "send", id, text: marker }))
								.status,
						).toBe(200);
						await until(async () =>
							JSON.stringify(
								(await r.postAs(path, { action: "read", id })).body,
							).includes(`echo ${marker}`),
						);
						expect(r.service.registry.live()).toHaveLength(0);
						expect((await r.postAs(path, { action: "close", id })).status).toBe(
							200,
						);
						await expect(
							checkLaunchPolicy("kiro", dir, "fixture"),
						).rejects.toThrow("Sensitive");
						for (const f of await readdir(join(dir, "state"), {
							recursive: true,
							withFileTypes: true,
						})) {
							if (f.isFile())
								expect(
									(await readFile(join(f.parentPath, f.name), "utf8")).includes(
										marker,
									),
								).toBe(false);
						}
					} finally {
						await r.close();
					}
				},
			),
		),
	20000,
);

test("protecting a session removes its archived outgoing attachments and upload grants", async () =>
	withTempDir("ps-protect-", (dir) =>
		withEnv({ PULSAR_HOME: join(dir, "state") }, async () => {
			const rig = createServiceRig();
			try {
				const { service, store } = rig,
					owner = "me@example.com",
					marker = `secret-${crypto.randomUUID()}`,
					png = Buffer.concat([
						Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
						Buffer.from(marker),
					]),
					upload = "a".repeat(24),
					path = join(dir, `up_${upload}-pic.png`);
				let close = () => {};
				const conn = rig.attachExtension(
					{
						sessionId: "protect-1",
						cwd: dir,
						meta: { acpProtect: "1", acpResume: "1" },
					},
					(event) => {
						if (event === "acp.protect") close();
					},
				);
				close = conn.close;
				await conn.call("set_status", { status: "idle" });
				const id = conn.agent.id,
					grant = {
						path,
						mimeType: "image/png",
						size: png.length,
						sha256: createHash("sha256").update(png).digest("hex"),
						expiresAt: Date.now() + 60_000,
					};
				await writeFile(path, png);
				store.saveUploadedImage(upload, owner, id, grant);
				store.saveUploadedImage("b".repeat(24), owner, `preview:${id}`, grant);
				await new OutgoingPreviews(store).remember(id, owner, {
					id: "m_protect",
					threadId: "t_protect",
					fromId: `user:${owner}`,
					fromName: "user",
					to: id,
					body: `Look\n\n${attachedLine({ path, type: "image/png", size: png.length })}`,
					priority: "normal",
					replyTo: null,
					expectReply: false,
					createdAt: Date.now(),
				});
				const archived = async () =>
					(
						await readdir(join(dir, "state"), {
							recursive: true,
							withFileTypes: true,
						}).catch(() => [])
					).filter((f) => f.isFile() && f.name === grant.sha256).length;
				const grants = () =>
					store.one("SELECT count(*) AS n FROM uploaded_images")?.n;
				expect([await archived(), grants()]).toEqual([1, 2]);
				await protectSession(service, owner, id, 0);
				expect([await archived(), grants()]).toEqual([0, 0]);
				expect(
					(await readdir(join(dir, "state", "outgoing")).catch(() => []))
						.length,
				).toBe(0);
			} finally {
				rig.close();
			}
		}),
	));

const leftovers = async (closes: boolean) =>
	withTempDir("ps-protect-", (dir) =>
		withEnv({ PULSAR_HOME: join(dir, "state") }, async () => {
			const rig = createServiceRig();
			try {
				const { service, store } = rig;
				let close = () => {};
				const conn = rig.attachExtension(
					{
						sessionId: "protect-2",
						cwd: dir,
						meta: { acpProtect: "1", acpResume: "1" },
					},
					(event) => {
						if (event === "acp.protect" && closes) close();
					},
				);
				close = conn.close;
				await conn.call("set_status", { status: "idle" });
				const peer = rig.attachExtension({ sessionId: "peer", cwd: dir });
				await conn.call("send", {
					to: `agent:${peer.agent.id}`,
					body: "private words",
				});
				const path = acpTranscriptPath(conn.agent.harness, "protect-2");
				await mkdir(dirname(path), { recursive: true });
				await writeFile(path, "private words\n");
				await writeFile(`${path}.${"c".repeat(64)}.jsonl`, "child words\n");
				const other = acpTranscriptPath(conn.agent.harness, "other");
				await writeFile(other, "other session\n");
				const result = await protectSession(
					service,
					"me@example.com",
					conn.agent.id,
					0,
					20,
				).then(
					() => "done",
					(e) => String(e),
				);
				return {
					result,
					files: (await readdir(dirname(path))).filter(
						(f) => f !== basename(other),
					),
					messages: store.one("SELECT count(*) AS n FROM messages")?.n,
				};
			} finally {
				rig.close();
			}
		}),
	);

test("protecting a session removes the transcripts of its subagents", async () => {
	expect(await leftovers(true)).toEqual({
		result: "done",
		files: [],
		messages: 0,
	});
});

test("protecting a session removes its saved data when the agent does not disconnect", async () => {
	const { result, ...left } = await leftovers(false);
	expect(left).toEqual({ files: [], messages: 0 });
	expect(result).toContain("did not disconnect");
});

/** Makes a session sensitive, then runs `after` with its transcript and store. */
const interrupted = async (
	disconnectMs: number,
	after: (t: {
		path: string;
		restart: () => PulsarService;
		pending: () => number;
		agent: ChildProcess;
		request: Promise<unknown>;
	}) => Promise<void>,
) =>
	withTempDir("ps-protect-", (dir) =>
		withEnv({ PULSAR_HOME: join(dir, "state") }, async () => {
			const agent = spawn(process.execPath, [
				"-e",
				"setInterval(() => {}, 1000)",
			]);
			const store = new Store(":memory:");
			const rigs = [createServiceRig({ store })];
			try {
				const conn = rigs[0]!.attachExtension({
					sessionId: "protect-3",
					pid: agent.pid!,
					cwd: dir,
					meta: { acpProtect: "1", acpResume: "1" },
				});
				await conn.call("set_status", { status: "idle" });
				const path = acpTranscriptPath(conn.agent.harness, "protect-3");
				await mkdir(dirname(path), { recursive: true });
				await writeFile(path, "private words\n");
				const request = protectSession(
					rigs[0]!.service,
					"me@example.com",
					conn.agent.id,
					0,
					disconnectMs,
				).catch((e) => String(e));
				await after({
					path,
					agent,
					request,
					pending: () => store.metaByPrefix("protect:purge:").length,
					restart: () => {
						const rig = createServiceRig({ store });
						rigs.push(rig);
						rig.service.start();
						return rig.service;
					},
				});
				for (const rig of rigs) rig.close();
				await request;
			} finally {
				for (const rig of rigs) rig.close();
				store.close();
				agent.kill("SIGKILL");
			}
		}),
	);

test("a daemon start finishes a deletion that a daemon stop interrupted", async () =>
	interrupted(60_000, async ({ path, restart }) => {
		await until(async () => protectedId("pi", "protect-3"));
		expect(existsSync(path)).toBe(true);
		restart();
		await until(() => !existsSync(path));
	}));

test("saved data that a sensitive agent writes after the disconnect is removed until it exits", async () =>
	interrupted(20, async ({ path, agent, request, pending, restart }) => {
		expect(await request).toContain("did not disconnect");
		await writeFile(path, "more private words\n");
		const service = restart();
		await until(() => !existsSync(path));
		expect(pending()).toBe(1);

		await writeFile(path, "last private words\n");
		const exited = once(agent, "exit");
		agent.kill("SIGKILL");
		await exited;
		await until(() => {
			service.jobs.wake("purge-protected");
			return pending() === 0;
		});
		expect(existsSync(path)).toBe(false);
	}));

test("Kiro steering requires a matching injection, including early acknowledgments", async () => {
	const { KiroSteering } = await import("../src/harnesses/kiro-steering.ts");
	const steering = new KiroSteering();
	steering.update({ kind: "steering_injected", messageId: "a" });
	expect(await steering.wait("a")).toBe(true);
	const delivered = steering.wait("b");
	steering.update({ kind: "steering_cleared", messageId: "c" });
	steering.update({ kind: "steering_injected", messageId: "b" });
	expect(await delivered).toBe(true);
	expect(await steering.wait("c")).toBe(false);
	const stopped = steering.wait("d");
	steering.close();
	expect(await stopped).toBe(false);
});

test("storage cleanup previews expired inspection files and preserves active or unrelated files", async () =>
	withTempDir("ps-inspect-", async (dir) => {
		const { utimes, stat } = await import("node:fs/promises");
		const { inspectRoot } = await import("../src/paths.ts");
		const { storage } = await import("../src/cli/storage.ts");
		await withEnv(
			{ TMPDIR: dir, TEMP: dir, TMP: dir, PULSAR_HOME: join(dir, "state") },
			async () => {
				const root = inspectRoot();
				expect(root.startsWith(dir)).toBe(true);
				const old = join(root, "terminal", "old");
				const recent = join(root, "terminal", "recent");
				const unrelated = join(dir, "state", "inspect", "terminal", "old");
				for (const folder of [old, recent, unrelated])
					await mkdir(folder, { recursive: true });
				for (const folder of [old, unrelated]) await utimes(folder, 1, 1);
				await storage(["clean"]);
				expect((await stat(old)).isDirectory()).toBe(true);
				await storage(["clean", "--apply"]);
				await expect(stat(old)).rejects.toThrow();
				for (const folder of [recent, unrelated])
					expect((await stat(folder)).isDirectory()).toBe(true);
			},
		);
	}));
