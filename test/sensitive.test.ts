import { expect, test } from "bun:test";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { LiveHistory } from "../src/service/live-history.ts";
import { checkLaunchPolicy, protect } from "../src/service/sensitive-policy.ts";
import { until, withEnv, withTempDir } from "./helpers.ts";
import { createHttpRig } from "./http-harness.ts";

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
						expect(id).toBeTruthy();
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
