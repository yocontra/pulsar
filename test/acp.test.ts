import { expect, setDefaultTimeout, test } from "bun:test";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readAcpChildren } from "../src/harnesses/acp-child-index.ts";
import { AcpChildren } from "../src/harnesses/acp-children.ts";
import {
	acpTranscript,
	acpTranscriptPath,
} from "../src/harnesses/acp-transcript.ts";
import type { AttachmentUpload, InteractionAnswer } from "../src/http/wire.ts";
import type { TranscriptPageResult } from "../src/service/transcripts.ts";
import { dedupe } from "../src/transcripts/tailer.ts";
import { newParseState } from "../src/transcripts/types.ts";
import type { PublicAgent } from "../src/types.ts";
import { JPEG_BASE64, PNG_BASE64 } from "./fixtures/acp-image-samples.ts";
import { SAMPLE_PDF } from "./fixtures/sample-pdf.ts";
import {
	until as baseUntil,
	operator,
	startDaemon,
	withDaemon,
	withEnv,
	withTempDir,
} from "./helpers.ts";
import { SoftAuthenticator } from "./webauthn.ts";

setDefaultTimeout(120_000);
const until = (check: () => boolean | Promise<boolean>, ms = 10_000) =>
	baseUntil(check, ms);
const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const FIXTURE = fileURLToPath(
	new URL("./fixtures/acp-agent.ts", import.meta.url),
);
const USER = {
	kind: "human",
	login: "test@example.com",
	node: "fixture",
	verified: true,
} as const;
const WIN = process.platform === "win32";

function installBin(dir: string, name: string) {
	const bin = join(dir, name);
	writeFileSync(
		bin,
		`#!/bin/sh\nexec "${process.execPath}" "${FIXTURE}" "$@"\n`,
	);
	chmodSync(bin, 0o700);
}
function spawnAcp(
	home: string,
	harness: string,
	opts: {
		resume?: string;
		mode?: string;
		settings?: string[];
		cwd?: string;
		env?: Record<string, string>;
		capture?: boolean;
	} = {},
) {
	const child = spawn(
		process.execPath,
		[
			CLI,
			"acp",
			harness,
			...(opts.resume ? ["--resume", opts.resume] : []),
			...(opts.settings ?? []),
		],
		{
			cwd: opts.cwd ?? home,
			env: {
				...process.env,
				HOME: home,
				PATH: `${home}${delimiter}${process.env.PATH}`,
				...(opts.mode ? { ACP_FIXTURE_MODE: opts.mode } : {}),
				...opts.env,
			},
			stdio: [
				"pipe",
				opts.capture ? "pipe" : "ignore",
				opts.capture ? "pipe" : "ignore",
			],
		},
	);
	let out = "";
	if (opts.capture)
		for (const s of [child.stdout, child.stderr])
			s?.on("data", (c) => {
				out += String(c);
			});
	return {
		child,
		exit: new Promise<number | null>((done) => child.once("close", done)),
		output: () => out,
	};
}

test("ACP child attention survives metadata updates, clears on recovery & Stop tracks run", () =>
	withTempDir("acp-child-unit-", (dir) =>
		withEnv({ PULSAR_HOME: dir }, async () => {
			for (const [h, id] of [
				["antigravity", "att-root"],
				["opencode", "stop-root"],
			] as const)
				mkdirSync(dirname(acpTranscriptPath(h, id)), { recursive: true });
			const ch = new AcpChildren("antigravity", "att-root", () => {});
			const rd = () => readAcpChildren("antigravity", "att-root");
			const ann = (u: { state?: { state: string }; title?: string }) =>
				ch.update(
					"att-root",
					{ sessionUpdate: "subagent_update", sessionId: "child", ...u },
					() => {},
				);
			ann({ state: { state: "requires_action" } });
			ann({ title: "New title" });
			await ch.flush();
			expect((await rd())[0]).toMatchObject({
				state: "running",
				requiresAction: true,
			});
			const rec = new AcpChildren(
				"antigravity",
				"att-root",
				() => {},
				await rd(),
			);
			rec.persist();
			await rec.flush();
			expect((await rd())[0]).toMatchObject({
				state: "unknown",
				requiresAction: false,
			});

			const oc = new AcpChildren("opencode", "stop-root", () => {});
			const st = (id: string, state: string, stopReason?: string) =>
				oc.update(
					"stop-root",
					{
						sessionUpdate: "subagent_update",
						sessionId: id,
						state: { state, stopReason },
						capabilities: { cancel: {} },
					},
					() => {},
				);
			st("child", "running");
			const stop = oc.cancel("child", async () => {});
			st("child", "idle");
			st("child", "running");
			const later = oc.cancel("child", async () => {});
			st("child", "idle", "cancelled");
			expect([await stop, await later]).toEqual(["pending", "interrupted"]);
			await oc.flush();
		}),
	));

test("legacy ACP model launch and /model round trip", () =>
	withDaemon(async ({ daemon, home }) => {
		installBin(home, "agy");
		const id = "antigravity:fixture%2Facp";
		const bridge = spawnAcp(home, "antigravity", {
			mode: "legacy-models",
			settings: ["--model", "fixture-base", "--effort", "high"],
			capture: true,
		});
		const current = () => daemon.service.registry.find(id);
		const catalog = async () =>
			(await daemon.service.controls.commands(id)).commands.find(
				(c) => c.name === "model",
			);
		const run = (line: string) =>
			daemon.service.acting.run(
				USER,
				"agents.command",
				{ agent: id },
				{ line },
			);
		try {
			await until(() => current()?.status === "idle");
			expect(await catalog()).toMatchObject({
				currentArgument: "fixture-base",
				argumentChoices: [
					{ value: "fixture-base", label: "Base" },
					{ value: "vendor/plan:v2", label: "Planner" },
				],
			});
			expect(await run("/model vendor/plan:v2")).toMatchObject({
				result: "ok",
				via: "acp",
			});
			await until(() => current()?.model === "vendor/plan:v2");
			expect((await catalog())?.currentArgument).toBe("vendor/plan:v2");
			expect(await run("/model fixture-base")).not.toMatchObject({
				result: "ok",
			});
			expect((await catalog())?.currentArgument).toBe("vendor/plan:v2");
		} catch (error) {
			throw new Error(bridge.output(), { cause: error });
		} finally {
			bridge.child.kill("SIGTERM");
			await bridge.exit;
		}
	}));

test(
	"the bridge reports an ACP agent that stops by itself",
	() =>
		withDaemon(async ({ daemon, home }) => {
			installBin(home, "agy");
			const bridge = spawnAcp(home, "antigravity", { capture: true });
			const current = () =>
				daemon.service.registry.find("antigravity:fixture%2Facp");
			try {
				await until(() => bridge.output().includes("ACP session"));
				await until(() => current()?.status === "idle");
				process.kill(current()!.pid!, "SIGKILL");
				expect(await bridge.exit).toBe(1);
				expect(bridge.output()).toMatch(/ACP agent exited \((SIGKILL|1)\)/);
			} finally {
				bridge.child.kill("SIGTERM");
				await bridge.exit;
			}
		}),
	15_000,
);

test("managed ACP lifecycle, controls, media, permissions, subagents, steering, load & archive", async () => {
	let answerable = false;
	const env = await startDaemon({
		approvals: { answerable: () => answerable },
	});
	const ws = join(env.home, "project");
	const d = env.daemon;
	const op = await operator();
	const bridges = new Set<ReturnType<typeof spawnAcp>>();
	let bridge: ReturnType<typeof spawnAcp> | undefined;
	installBin(env.home, "agy");
	mkdirSync(join(ws, ".agents/skills/fixture-command"), { recursive: true });
	writeFileSync(
		join(ws, ".agents/skills/fixture-command/SKILL.md"),
		"---\nname: fixture-command\ndescription: A fixture skill\n---\n",
	);
	const launch = (
		resume?: string,
		mode?: string,
		settings: string[] = [],
		cwd = ws,
	) => {
		const e = spawnAcp(env.home, "antigravity", {
			resume,
			mode,
			settings,
			cwd,
			capture: true,
		});
		bridges.add(e);
		void e.exit.then(() => bridges.delete(e));
		return e;
	};
	const sid = "fixture/acp";
	const aid = "antigravity:fixture%2Facp";
	const cur = async () =>
		(await op.call<PublicAgent[]>("list")).find((a) => a.id === aid);
	const waitOut = (n: string, ms = 10_000) =>
		until(() => Boolean(bridge?.output().includes(n)), ms);
	const sendMsg = (
		body: string,
		opts: { to?: string; expectReply?: boolean } = {},
	) =>
		op.call<{ message: { id: string }; receipts: { state: string }[] }>(
			"send",
			{
				to: opts.to ?? `agent:${aid}`,
				body,
				...opts,
			},
		);
	const ctrl = () => d.service.controls;
	const rcpt = (m: string) => d.store.receipt(m, aid);
	const readTx = (id: string) =>
		op.call<TranscriptPageResult>("transcript.read", { agent: id });
	const killAndWait = async () => {
		bridge!.child.kill("SIGTERM");
		expect(await bridge!.exit).toBe(WIN ? null : 0);
	};
	const expectExit1 = async (
		mode: string | undefined,
		needle: string | RegExp,
		opts?: { resume?: string; settings?: string[]; cwd?: string; not?: string },
	) => {
		const b = launch(opts?.resume, mode, opts?.settings, opts?.cwd);
		expect(await b.exit).toBe(1);
		expect(b.output()).toMatch(needle);
		if (opts?.not) expect(b.output()).not.toContain(opts.not);
	};
	const imageMsg = async (text: string) =>
		(await readTx(aid)).events.find(
			(e) => e.text.includes(text) && e.images?.length,
		)!;

	try {
		await expectExit1("invalid-id", "ACP returned an invalid session ID");
		bridge = launch(undefined, "steer");
		await waitOut(`ACP session ${sid}`, 4000);
		expect(await cur()).toMatchObject({ reach: "push", model: "fixture-base" });
		await expectExit1("collision-watch", "is live in another process", {
			not: "Fixture received session/close",
		});
		await until(async () => (await cur())?.status === "idle");

		const normal = await sendMsg("fixture-ready");
		await until(() => rcpt(normal.message.id)?.state === "delivered");
		await waitOut("Fixture ready");
		const usage = () => d.service.agentUsage(aid, { kind: "terminal" });
		await until(
			async () =>
				(await usage()).context?.used === 120 &&
				(await cur())?.capabilities?.skills === true,
		);
		expect((await cur())?.capabilities).toMatchObject({
			surface: "managed-acp",
			skills: true,
			questions: true,
			attachments: true,
			steer: true,
		});
		await until(async () => (await ctrl().modes(aid)).canSwitch);
		expect(
			await d.service.acting.run(
				USER,
				"agents.mode",
				{ agent: aid },
				{ mode: "plan-v2" },
			),
		).toMatchObject({ result: "ok", via: "acp", mode: "plan-v2" });
		const runCmd = (line: string) =>
			d.service.acting.run(USER, "agents.command", { agent: aid }, { line });
		expect(await runCmd("/model fixture-plan")).toMatchObject({
			result: "ok",
			via: "acp",
		});
		await until(async () => (await cur())?.model === "fixture-plan");
		expect(await runCmd("/fixture-command")).toMatchObject({ result: "ok" });
		await until(
			async () =>
				(await cur())?.status === "idle" &&
				Boolean(bridge?.output().includes("Fixture command called")),
		);

		const imgBytes = Buffer.from(PNG_BASE64, "base64");
		const sha256 = createHash("sha256").update(imgBytes).digest("hex");
		const up = (await d.service.acting.run(
			USER,
			"attachments.upload",
			{ agent: aid },
			{
				nonce: "fixture-image-0001",
				files: [
					{
						name: "pixel.png",
						type: "image/png",
						size: imgBytes.length,
						sha256,
					},
				],
			},
		)) as AttachmentUpload;
		const savedImg = (
			await d.service.attachments.write(
				USER.login,
				aid,
				up.upload,
				0,
				0,
				imgBytes,
			)
		).file!;
		const sendImg = () =>
			d.service.app.send(USER, {
				ids: [aid],
				body: "fixture-image-content",
				imageRefs: [savedImg.imageRef!],
			});
		await sendImg();
		await waitOut(
			JSON.stringify([["image", "image/png", imgBytes.toString("hex")]]),
		);
		expect(
			(
				await d.service.transcripts.image(
					aid,
					(
						await imageMsg("fixture-image-content")
					).images![0]!.id,
					USER,
				)
			).data,
		).toEqual(imgBytes);
		await sendMsg("fixture-return-preview");
		await until(
			() =>
				bridge?.output().includes("Photo from ACP") === true &&
				d.service.registry.get(aid)?.status === "idle",
		);
		expect(
			(await imageMsg("Photo from ACP")).images?.map((i) => i.mediaType),
		).toEqual(["image/png", "image/jpeg"]);
		expect(
			await readFile(acpTranscriptPath("antigravity", sid), "utf8"),
		).not.toContain(PNG_BASE64);

		answerable = true;
		const rp = { rpId: "localhost", origins: ["http://localhost:4100"] };
		const auth = new SoftAuthenticator({
			origin: "http://localhost:4100",
			rpId: rp.rpId,
		});
		const ap = d.service.approvals;
		await ap.passkeys.verifyRegistration(
			USER.login,
			rp,
			auth.register(
				await ap.passkeys.registrationOptions(USER.login, rp, {
					label: "Fixture",
				}),
			),
		);
		const pending = () => ap.pendingFor(aid)[0];
		const decide = async (
			requestId: string,
			decision: "deny" | "allow-once" | "allow-session" | "answer",
			answer?: InteractionAnswer,
		) => {
			const o = (await ap.options(
				USER,
				rp,
				requestId,
				decision,
				answer ? { answer } : undefined,
			)) as { options: { challenge: string } };
			return ap.decide(USER, rp, requestId, {
				decision,
				...(answer && { answer }),
				assertion: auth.assert(o.options),
			});
		};
		const answerQ = async (answer: InteractionAnswer) => {
			await until(() => pending()?.kind === "question");
			expect((await decide(pending()!.requestId, "answer", answer)).won).toBe(
				true,
			);
		};

		answerable = false;
		await sendMsg("fixture-permission");
		await waitOut("Permission cancelled");
		answerable = true;

		ap.setYolo(aid, true, USER);
		await sendMsg("fixture-permission-always four-options");
		await waitOut("Permission single");
		await sendMsg("fixture-permission-persistent");
		await until(() => pending()?.kind === "select");
		expect(pending()!.prompt).toMatchObject({
			options: [
				{ label: "1. Always allow — Remember for this project" },
				{ label: "2. Deny once — Deny" },
			],
		});
		const denied = await decide(pending()!.requestId, "answer", {
			kind: "select",
			value: "2. Deny once — Deny",
		});
		expect(denied.approval.state).toBe("denied");
		await waitOut("Permission decline");
		await sendMsg("fixture-permission-incomplete");
		await until(() => pending()?.kind === "select");
		await decide(pending()!.requestId, "answer", {
			kind: "select",
			value: "1. Allow once — Continue",
		});
		await waitOut("Permission once");
		ap.setYolo(aid, false, USER);

		await sendMsg("fixture-permission-always");
		await until(() => pending()?.kind === "permission");
		expect([
			pending()!.sessionRules,
			(await decide(pending()!.requestId, "allow-session")).won,
		]).toEqual([["Always allow in session"], true]);
		await waitOut("Permission allow-session");

		for (const confirmed of [true, false]) {
			await sendMsg("fixture-url");
			await until(() => pending()?.kind === "confirm");
			expect(pending()!.input.url).toBe("https://login.example.org/auth");
			const requestId = pending()!.requestId;
			expect(
				(
					await decide(pending()!.requestId, "answer", {
						kind: "confirm",
						confirmed,
					})
				).won,
			).toBe(true);
			await waitOut(confirmed ? "URL accept" : "URL decline");
			expect(ap.get(requestId)?.input.url).toBeUndefined();
		}
		await sendMsg("fixture-form-question");
		await answerQ({
			kind: "question",
			answers: {
				env: ["Production"],
				repeats: ["2"],
				confirm: ["Yes"],
				flags: ["trace", "profile"],
			},
		});
		await waitOut(
			'Form selected {"env":"prod","repeats":2,"confirm":true,"flags":["trace","profile"]}',
		);

		await sendMsg("fixture-detached");
		await until(
			async () =>
				pending()?.kind === "question" && (await cur())?.status === "busy",
		);
		expect(await ctrl().modes(aid)).toMatchObject({ canSwitch: false });
		const behindDetached = await sendMsg("fixture-normal-while-busy-detached");
		expect(rcpt(behindDetached.message.id)?.state).toBe("queued");
		await answerQ({ kind: "question", answers: { choice: ["Yes"] } });
		await until(
			async () =>
				(await cur())?.status === "idle" &&
				Boolean(bridge?.output().includes("Detached says hello.")),
		);
		await until(() => rcpt(behindDetached.message.id)?.state === "delivered");
		expect((await readTx(aid)).events).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					kind: "tool_result",
					text: "Buffered background result",
				}),
				expect.objectContaining({
					role: "assistant",
					text: "Detached says hello.",
				}),
			]),
		);

		await sendMsg("fixture-child");
		await waitOut("Parent is still working");
		// The announcement, title and model arrive in separate ACP frames.
		await until(async () => {
			const { total, items } = await d.service.subagents.list(aid);
			return total === 1 && !!items[0]?.conversationTitle && !!items[0]?.model;
		});
		const childAgent = (await d.service.subagents.list(aid)).items[0]!;
		await until(
			async () =>
				(await cur())?.conversationTitle === "Updated conversation title",
		);
		expect([
			childAgent.conversationTitle,
			childAgent.model,
			childAgent.canStop,
			(await readTx(aid)).events.filter((e) => e.subtype === "compacted")
				.length,
		]).toEqual(["Child subject", "fixture-plan", true, 1]);
		await until(async () =>
			(await readTx(childAgent.id)).events.some(
				(e) => e.text === "Exact child reply",
			),
		);
		const childPage = await readTx(childAgent.id);
		const drawing = childPage.events.find(
			(e) => e.role === "assistant" && e.images?.length,
		)?.images?.[0];
		expect([
			(
				await d.service.transcripts.image(childAgent.id, drawing!.id)
			).data.toString("base64"),
			childPage.events.filter((e) => e.checklist).map((e) => e.checklist),
		]).toEqual([
			PNG_BASE64,
			[[{ text: "Child step", priority: "high", status: "done" }]],
		]);
		expect(childPage.events).toContainEqual(
			expect.objectContaining({
				text: "Work for child",
				from: "Parent session",
			}),
		);

		const childApproval = (tool: string) =>
			ap.pendingFor(childAgent.id).find((c) => c.tool === tool);
		await until(
			() =>
				Boolean(childApproval("Fixture child permission")) &&
				Boolean(childApproval("Fixture child cancellable permission")),
		);
		expect(
			await decide(
				childApproval("Fixture child permission")!.requestId,
				"allow-once",
			),
		).toMatchObject({ won: true, approval: { agentId: childAgent.id } });
		await until(() =>
			[
				"Fixture permission 991 child-allow",
				"Fixture permission 994 cancelled",
			].every((m) => bridge?.output().includes(m)),
		);

		const childWait = op.call("wait", {
			for: `idle:agent:${childAgent.id}`,
			timeoutSeconds: 8,
		});
		await until(() => d.service.waiters.size > 0);
		expect(
			await op.call("stop", { agent: `agent:${childAgent.id}` }),
		).toMatchObject({
			result: "interrupted",
		});
		expect(await childWait).toMatchObject({
			event: "idle",
			agent: { id: childAgent.id },
		});
		expect(await op.call("stop", { agent: `agent:${aid}` })).toMatchObject({
			result: "interrupted",
		});
		await until(async () => (await cur())?.status === "idle");

		answerable = false;
		await sendMsg("fixture-hold", { expectReply: true });
		await until(
			async () =>
				(await cur())?.status === "busy" &&
				Boolean(bridge?.output().includes("Holding")),
		);
		const steered = await d.service.app.send(USER, {
			ids: [aid],
			body: "fixture-steer",
			priority: "urgent",
			imageRefs: [savedImg.imageRef!],
		});
		if (steered.dryRun) throw new Error("Expected steer delivery");
		await until(
			() =>
				d.store.receipt(steered.message.id, aid)?.state === "delivered" &&
				Boolean(bridge?.output().includes("Steered inside holding turn")),
		);
		expect((await imageMsg("fixture-steer")).images?.[0]?.mediaType).toBe(
			"image/png",
		);
		await op.call("stop", { agent: `agent:${aid}` });
		await until(async () => (await cur())?.status === "idle");

		const readyBefore = bridge.output().match(/Fixture ready/g)?.length ?? 0;
		bridge.child.stdin?.write(
			`${"x".repeat(257 * 1024)}\nlocal terminal prompt\n`,
		);
		await until(
			() =>
				(bridge?.output().match(/Fixture ready/g)?.length ?? 0) > readyBefore &&
				Boolean(bridge?.output().includes("ACP prompt exceeds the size limit")),
		);
		expect((await readTx(aid)).events.map((e) => e.text)).toContain(
			"local terminal prompt",
		);
		await killAndWait();

		await expectExit1(undefined, "Pulsar has already recorded", { cwd: ws });
		bridge = launch(sid, "load");
		await waitOut(`ACP session ${sid}`, 4000);
		expect((await cur())?.capabilities?.steer).toBe(false);
		await waitOut("Holding");
		await op.call("stop", { agent: `agent:${aid}` });
		await until(async () => (await cur())?.status === "idle");
		await sendImg();
		await waitOut("Fixture image blocks []");
		await until(async () => (await usage()).context?.used === 511);
		expect(
			(await readTx(aid)).events
				.filter((e) => e.text.startsWith("Loaded plan revision"))
				.map((e) => e.text),
		).toEqual(["Loaded plan revision 2"]);
		await killAndWait();

		for (const [mode, needle] of [
			["wrong-resume", "returned a different session ID"],
			["unsupported", "does not advertise ACP session resume or load"],
		] as const)
			await expectExit1(mode, needle, { resume: sid });

		const imported = "fixture/provider-archive";
		const importedAgent = "antigravity:fixture%2Fprovider-archive";
		bridge = launch(imported, "provider-archive-load");
		await waitOut(`ACP session ${imported}`);
		const savedChild = `${importedAgent}/sub:${createHash("sha256").update("image-child").digest("hex")}`;
		await until(
			async () =>
				(await d.service.subagents.list(importedAgent)).items.some(
					(r) => r.id === savedChild,
				),
			5000,
		);
		await until(
			async () =>
				(await d.service.transcripts.page(savedChild)).events.some((e) =>
					e.text.includes("Provider history is partial"),
				),
			5000,
		);
		const doc = (await d.service.transcripts.page(savedChild)).events.flatMap(
			(e) => e.documents ?? [],
		)[0]!;
		const served = await d.service.transcripts.image(savedChild, doc.id, USER);
		expect([
			doc.name,
			served.mediaType,
			served.data.equals(Buffer.from(SAMPLE_PDF)),
		]).toEqual(["field-guide.pdf", "application/pdf", true]);
		const savedHistory = await readFile(
			acpTranscriptPath("antigravity", imported),
			"utf8",
		);
		expect(
			dedupe(acpTranscript.parse(savedHistory, newParseState())),
		).toHaveLength(461);
		for (const absent of [
			JPEG_BASE64,
			"cHJpdmF0ZQ==",
			"Oversized history chunk",
		])
			expect(savedHistory).not.toContain(absent);
		await killAndWait();

		bridge = launch(undefined, "launch-settings", [
			"--model",
			"fixture-plan",
			"--effort",
			"high",
		]);
		await waitOut("ACP session fixture/configured");
		await sendMsg("fixture-first-settings", {
			to: "agent:antigravity:fixture%2Fconfigured",
		});
		await waitOut("First prompt used fixture-plan with high reasoning");
		await killAndWait();
	} catch (error) {
		throw new Error(bridge?.output(), { cause: error });
	} finally {
		for (const entry of bridges) entry.child.kill("SIGTERM");
		await Promise.all([...bridges].map((entry) => entry.exit));
		op.close();
		await d.stop();
		env.cleanup();
	}
}, 60_000);

test(
	"managed Vibe records unsolicited turns and permissions without treating load replay as live activity",
	() =>
		withDaemon(
			{ approvals: { answerable: () => true } },
			async ({ daemon, home }) => {
				const op = await operator();
				const ws = join(home, "vibe-workspace");
				const id = "mistral-vibe:fixture%2Facp";
				mkdirSync(ws);
				installBin(home, "vibe-acp");
				const launch = (resume?: string) =>
					spawnAcp(home, "mistral-vibe", {
						resume,
						cwd: ws,
						mode: "vibe-detached",
					});
				const cur = () => daemon.service.registry.find(id);
				const tx = () =>
					op.call<TranscriptPageResult>("transcript.read", { agent: id });
				const pend = () => daemon.service.approvals.pendingFor(id);
				let b = launch();
				try {
					await until(() => cur()?.status === "idle");
					await op.call("send", {
						to: `agent:${id}`,
						body: "fixture-vibe-schedule",
					});
					await until(() => cur()?.status === "busy" && pend().length === 1);
					const page = await tx();
					expect(page.events.map((e) => e.text)).toEqual(
						expect.arrayContaining([
							"Scheduled fixture prompt",
							"Scheduled fixture reply",
						]),
					);
					expect(await op.call("stop", { agent: `agent:${id}` })).toMatchObject(
						{ result: "pending" },
					);
					await until(() => !pend().length);
					const pid = cur()?.pid;
					b.child.kill("SIGTERM");
					await b.exit;
					b = launch("fixture/acp");
					await until(() => cur()?.status === "idle" && cur()?.pid !== pid);
					expect([
						pend().length,
						(await tx()).events.map((e) => e.text),
					]).toEqual([0, page.events.map((e) => e.text)]);
				} finally {
					b.child.kill("SIGTERM");
					await b.exit;
					op.close();
				}
			},
		),
	15_000,
);

test(
	"managed Antigravity overlaps urgent prompts and waits before delivering the next turn",
	() =>
		withDaemon(async ({ daemon, home }) => {
			const op = await operator();
			const release = Promise.withResolvers<void>();
			installBin(home, "agy");
			const gate = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				async fetch() {
					await release.promise;
					return new Response(null, { status: 204 });
				},
			});
			const b = spawnAcp(home, "antigravity", {
				mode: "antigravity-overlap",
				env: { ACP_FIXTURE_STEER_GATE: gate.url.href },
			});
			const id = "antigravity:fixture%2Facp";
			const cur = () => daemon.service.registry.get(id);
			const rcpt = (m: string) => daemon.store.receipt(m, id);
			const events = () => daemon.service.transcripts.page(id);
			const send = (body: string, priority = "normal") =>
				op.call<{ message: { id: string } }>("send", {
					to: `agent:${id}`,
					body,
					priority,
				});
			try {
				await until(() => cur()?.status === "idle");
				await send("fixture-initial");
				await until(async () =>
					(await events()).events.some((e) =>
						e.text.includes("Original model request active"),
					),
				);
				const normal = await send("fixture-next");
				const fyi = await send("fixture-fyi", "fyi");
				const urgent = await send("fixture-urgent", "urgent");
				await until(async () =>
					(await events()).events.some((e) =>
						e.text.includes("Original response settled"),
					),
				);
				expect(rcpt(normal.message.id)).toMatchObject({
					state: "queued",
					via: "pulsar-next-turn",
				});
				release.resolve();
				await until(
					() =>
						cur()?.status === "idle" &&
						rcpt(normal.message.id)?.state === "delivered",
				);
				expect(rcpt(urgent.message.id)).toMatchObject({
					state: "delivered",
					via: "acp-steer",
				});
				expect([
					rcpt(fyi.message.id)?.state,
					(await events()).events.some((e) =>
						e.text.includes("Urgent reply complete"),
					),
				]).toEqual(["queued", true]);
			} finally {
				gate.stop(true);
				b.child.kill("SIGTERM");
				await b.exit;
				op.close();
			}
		}),
	15_000,
);

test(
	"Stop reaches an urgent Antigravity prompt that outlives the first prompt",
	() =>
		withDaemon(async ({ daemon, home }) => {
			const op = await operator();
			installBin(home, "agy");
			const gate = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				fetch: () => new Promise<Response>(() => {}),
			});
			const b = spawnAcp(home, "antigravity", {
				mode: "antigravity-overlap",
				env: { ACP_FIXTURE_STEER_GATE: gate.url.href },
			});
			const id = "antigravity:fixture%2Facp";
			const cur = () => daemon.service.registry.get(id);
			const shows = (text: string) =>
				until(async () =>
					(await daemon.service.transcripts.page(id)).events.some((e) =>
						e.text.includes(text),
					),
				);
			const send = (body: string, priority = "normal") =>
				op.call("send", { to: `agent:${id}`, body, priority });
			try {
				await until(() => cur()?.status === "idle");
				await send("fixture-initial");
				await shows("Original model request active");
				await send("fixture-urgent", "urgent");
				await shows("Original response settled");
				expect(cur()?.status).toBe("busy");
				expect(await op.call("stop", { agent: `agent:${id}` })).toMatchObject({
					result: "interrupted",
				});
				await until(() => cur()?.status === "idle");
			} finally {
				gate.stop(true);
				b.child.kill("SIGTERM");
				await b.exit;
				op.close();
			}
		}),
	15_000,
);

test(
	"managed OpenCode opens steering only on a compatible advertised release",
	() =>
		withDaemon(async ({ daemon, home }) => {
			installBin(home, "opencode");
			for (const [ver, supported] of [
				["2.2.5", false],
				["2.3.0", true],
			] as const) {
				const b = spawnAcp(home, "opencode", {
					mode: `opencode-steering-${ver}`,
				});
				const id = `opencode:fixture%2Fopencode-${ver}`;
				try {
					await until(() => daemon.service.registry.get(id)?.status === "idle");
					expect(
						daemon.service.registry.view(daemon.service.registry.get(id)!)
							.capabilities?.steer,
					).toBe(supported);
				} finally {
					b.child.kill("SIGTERM");
					await b.exit;
				}
			}
		}),
	15_000,
);

test.each(["omp", "goose"] as const)(
	"managed %s retries as a new prompt only after an explicit idle steering refusal",
	(harness) =>
		withDaemon(async ({ daemon, home }) => {
			const op = await operator();
			installBin(home, harness);
			const b = spawnAcp(home, harness, { mode: `${harness}-steer-fallback` });
			const id = `${harness}:fixture%2Facp`;
			const cur = () => daemon.service.registry.get(id);
			try {
				await until(() => cur()?.status === "idle");
				await op.call("send", { to: `agent:${id}`, body: "fallback-initial" });
				await until(() => cur()?.status === "busy");
				const urgent = await op.call<{ message: { id: string } }>("send", {
					to: `agent:${id}`,
					body: "fallback-urgent",
					priority: "urgent",
				});
				await until(
					() =>
						daemon.store.receipt(urgent.message.id, id)?.state === "delivered",
				);
				expect([
					daemon.store.receipt(urgent.message.id, id)?.via,
					(await daemon.service.transcripts.page(id)).events.filter(
						(e) => e.role === "peer" && e.text.includes("fallback-urgent"),
					).length,
				]).toEqual(["acp", 1]);
			} finally {
				b.child.kill("SIGTERM");
				await b.exit;
				op.close();
			}
		}),
	15_000,
);
