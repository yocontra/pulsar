import { expect, setDefaultTimeout, test } from "bun:test";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { readFile, rename } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Daemon } from "../src/daemon.ts";
import { readAcpChildren } from "../src/harnesses/acp-child-index.ts";
import { AcpChildren } from "../src/harnesses/acp-children.ts";
import {
	acpTranscript,
	acpTranscriptPath,
} from "../src/harnesses/acp-transcript.ts";
import type { AttachmentUpload, InteractionAnswer } from "../src/http/wire.ts";
import { socketPathFor } from "../src/paths.ts";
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

function installAcpFixtureBin(dir: string, name: string) {
	const bin = join(dir, name);
	writeFileSync(
		bin,
		`#!/bin/sh\nexec "${process.execPath}" "${FIXTURE}" "$@"\n`,
	);
	chmodSync(bin, 0o700);
	return bin;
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
	let output = "";
	if (opts.capture)
		for (const s of [child.stdout, child.stderr])
			s?.on("data", (c) => (output += String(c)));
	const exit = new Promise<number | null>((done) => child.once("close", done));
	return { child, exit, output: () => output };
}

test("ACP child attention survives metadata updates, clears on recovery & Stop tracks run", () =>
	withTempDir("acp-child-unit-", (dir) =>
		withEnv({ PULSAR_HOME: dir }, async () => {
			mkdirSync(dirname(acpTranscriptPath("antigravity", "att-root")), {
				recursive: true,
			});
			const children = new AcpChildren("antigravity", "att-root", () => {});
			const read = () => readAcpChildren("antigravity", "att-root");
			const ann = (u: { state?: { state: string }; title?: string }) =>
				children.update(
					"att-root",
					{ sessionUpdate: "subagent_update", sessionId: "child", ...u },
					() => {},
				);
			ann({ state: { state: "requires_action" } });
			ann({ title: "New title" });
			await children.flush();
			expect((await read())[0]).toMatchObject({
				state: "running",
				requiresAction: true,
			});
			ann({ state: { state: "running" } });
			await children.flush();
			expect((await read())[0]?.requiresAction).toBe(false);
			ann({ state: { state: "requires_action" } });
			await children.flush();
			const recovered = new AcpChildren(
				"antigravity",
				"att-root",
				() => {},
				await read(),
			);
			recovered.persist();
			await recovered.flush();
			expect((await read())[0]).toMatchObject({
				state: "unknown",
				requiresAction: false,
			});

			mkdirSync(dirname(acpTranscriptPath("opencode", "stop-root")), {
				recursive: true,
			});
			const oc = new AcpChildren("opencode", "stop-root", () => {});
			const st = (p: string, id: string, s: string, stopReason?: string) =>
				oc.update(
					p,
					{
						sessionUpdate: "subagent_update",
						sessionId: id,
						state: { state: s, stopReason },
						capabilities: { cancel: {} },
					},
					() => {},
				);
			st("stop-root", "child", "running");
			st("stop-root", "sibling", "running");
			const stop = oc.cancel("child", async () => {});
			st("stop-root", "sibling", "idle", "cancelled");
			st("sibling", "child", "idle", "cancelled");
			st("stop-root", "child", "idle");
			st("stop-root", "child", "running");
			const later = oc.cancel("child", async () => {});
			st("stop-root", "child", "idle", "cancelled");
			expect([await stop, await later]).toEqual(["pending", "interrupted"]);
			await oc.flush();
		}),
	));

test("managed ACP lifecycle, controls, media, permissions, subagents, steering, resume & archive", async () => {
	let answerable = false;
	const env = await startDaemon({
		approvals: { answerable: () => answerable },
	});
	let daemon = env.daemon;
	let op = await operator();
	installAcpFixtureBin(env.home, "agy");
	const workspace = join(env.home, "project");
	for (const name of [
		"fixture-local-skill",
		"fixture-command",
		"fixture-native-skill",
	]) {
		const skill = join(workspace, ".agents/skills", name);
		mkdirSync(skill, { recursive: true });
		writeFileSync(
			join(skill, "SKILL.md"),
			`---\nname: ${name}\ndescription: A fixture skill\n---\nFixture skill instructions.\n`,
		);
	}
	let bridge: ReturnType<typeof spawnAcp> | undefined;
	const bridges = new Set<ReturnType<typeof spawnAcp>>();
	const launch = (
		resume?: string,
		mode?: string,
		settings: string[] = [],
		cwd = workspace,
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

	const sessionId = "fixture/acp";
	const agentId = "antigravity:fixture%2Facp";
	const cur = async () =>
		(await op.call<PublicAgent[]>("list")).find((a) => a.id === agentId);
	const waitOut = (needle: string, ms = 10_000) =>
		until(() => Boolean(bridge?.output().includes(needle)), ms);
	const waitSession = async () => {
		await waitOut(`ACP session ${sessionId}`, 4000);
		expect(await cur()).toMatchObject({
			reach: "push",
			model: "fixture-base",
		});
	};
	const sendMsg = (
		body: string,
		opts: {
			to?: string;
			priority?: "normal" | "urgent" | "fyi";
			expectReply?: boolean;
		} = {},
	) =>
		op.call<{
			message: { id: string };
			receipts: { state: string; via: string | null }[];
		}>("send", {
			to: opts.to ?? `agent:${agentId}`,
			body,
			...(opts.priority && { priority: opts.priority }),
			...(opts.expectReply && { expectReply: true }),
		});
	const changeMode = (mode: string) =>
		daemon.service.acting.run(
			USER,
			"agents.mode",
			{ agent: agentId },
			{ mode },
		);
	const runCmd = (line: string) =>
		daemon.service.acting.run(
			USER,
			"agents.command",
			{ agent: agentId },
			{ line },
		);
	const control = () => daemon.service.controls;
	const receipt = (m: string) => daemon.store.receipt(m, agentId);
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
		return b;
	};

	async function imageMessage(agent: string, text: string) {
		let cursor: string | null = null;
		do {
			const page: TranscriptPageResult = await op.call("transcript.read", {
				agent,
				...(cursor ? { cursor } : {}),
			});
			const found = page.events.find(
				(e) => e.text.includes(text) && e.images?.length,
			);
			if (found) return found;
			cursor = page.cursor;
		} while (cursor);
		throw new Error(`No image in ${text}`);
	}

	async function expectPdf(
		agent: string,
		doc?: { id: string; name?: string; url: string },
	) {
		expect(doc?.name).toBe("field-guide.pdf");
		expect(doc?.url).toContain("/transcript/images/");
		const served = await daemon.service.transcripts.image(agent, doc!.id, USER);
		expect(served.mediaType).toBe("application/pdf");
		expect(served.data.equals(Buffer.from(SAMPLE_PDF))).toBe(true);
	}

	async function selectPlan() {
		await until(async () => (await control().modes(agentId)).canSwitch);
		expect(await changeMode("unknown")).toMatchObject({
			result: "unsupported",
			via: "acp",
		});
		expect(await changeMode("plan-v2")).toMatchObject({
			result: "ok",
			via: "acp",
			mode: "plan-v2",
		});
		expect((await control().modes(agentId)).current).toBe("plan-v2");
	}

	async function uploadFile(
		name: string,
		type: string,
		bytes: Buffer,
		nonce: string,
	) {
		const sha256 = createHash("sha256").update(bytes).digest("hex");
		const up = (await daemon.service.acting.run(
			USER,
			"attachments.upload",
			{ agent: agentId },
			{ nonce, files: [{ name, type, size: bytes.length, sha256 }] },
		)) as AttachmentUpload;
		return (
			await daemon.service.attachments.write(
				USER.login,
				agentId,
				up.upload,
				0,
				0,
				bytes,
			)
		).file!;
	}

	try {
		await expectExit1("invalid-id", "ACP returned an invalid session ID");

		const queryAtJoin = () => {
			const a = daemon.service.registry.get(agentId)!;
			return Promise.all([
				control().modes(agentId),
				control().commands(agentId),
				control().setMode(a, "plan-v2"),
				control().askExtension(a, {
					kind: "command",
					line: "/fixture-command",
				}),
			]);
		};
		let earlyControls: ReturnType<typeof queryAtJoin> | undefined;
		const unsub = daemon.service.events.on("agent", ({ action, agent }) => {
			if (
				action === "join" &&
				agent.id === agentId &&
				daemon.service.sessions.extensionFor(agentId)
			)
				earlyControls ??= queryAtJoin();
		});
		const starts = [launch(undefined, "steer"), launch(undefined, "steer")];
		await until(() => starts.some((s) => s.child.exitCode !== null), 5000);
		const rejected = starts.find((s) => s.child.exitCode !== null)!;
		expect(await rejected.exit).toBe(1);
		expect(rejected.output()).toMatch(
			/already recorded|live in another process/,
		);
		bridge = starts.find((e) => e !== rejected)!;
		await waitSession();
		unsub();
		expect(await earlyControls).toMatchObject([
			{ current: "ask", canSwitch: true, live: true },
			{
				runnable: true,
				commands: expect.arrayContaining([
					expect.objectContaining({ name: "fixture-command" }),
				]),
			},
			{ result: "busy" },
			{ result: "busy" },
		]);

		await expectExit1("collision-watch", "is live in another process", {
			not: "Fixture received session/close",
		});
		await until(async () => (await cur())?.status === "idle");

		const fyi = await sendMsg("fixture-fyi-idle", { priority: "fyi" });
		expect(fyi.receipts).toMatchObject([{ state: "queued", via: null }]);
		daemon.service.sessions.extensionFor(agentId)?.emit("push", {
			message: { id: fyi.message.id, priority: "fyi" },
			text: "fixture-fyi-idle",
		});
		const normal = await sendMsg("fixture-idle-wake");
		await until(() => receipt(normal.message.id)?.state === "delivered");
		const idleTx = await daemon.service.transcripts.page(agentId, null);
		expect(
			idleTx.events.some((e) => e.text.includes("fixture-idle-wake")),
		).toBe(true);
		expect(idleTx.events.some((e) => e.text.includes("fixture-fyi-idle"))).toBe(
			false,
		);

		await until(async () => (await cur())?.capabilities?.skills === true);
		expect((await cur())?.capabilities).toMatchObject({
			surface: "managed-acp",
			modes: true,
			commands: true,
			resume: true,
			approvals: true,
			skills: true,
			questions: true,
			attachments: true,
			steer: true,
		});
		const prevRev = (await cur())?.capabilities?.controlsRevision;
		expect(prevRev).toMatch(/^[a-f0-9]{16}$/);
		await selectPlan();
		await until(async () => {
			const next = (await cur())?.capabilities?.controlsRevision;
			return !!next && next !== prevRev;
		});

		const findCmd = async (n: string) =>
			(await control().commands(agentId)).commands.find((c) => c.name === n);
		expect(await findCmd("model")).toMatchObject({
			source: "agent",
			args: "<model>",
			argumentChoices: [
				{ value: "fixture-base", label: "Base" },
				{ value: "fixture-plan", label: "Planner" },
			],
		});
		expect(await runCmd("/model fixture-plan")).toMatchObject({
			result: "ok",
			via: "acp",
		});
		await until(async () => (await cur())?.model === "fixture-plan");
		expect(await runCmd("/effort high")).toMatchObject({
			result: "ok",
			via: "acp",
		});
		expect((await findCmd("effort"))?.description).toContain("Current: High");
		expect(await runCmd("/collaboration missing")).toMatchObject({
			result: "unsupported",
		});
		expect(await runCmd("/collaboration plan")).toMatchObject({
			result: "ok",
			via: "acp",
		});
		expect(await findCmd("collaboration")).toMatchObject({
			currentArgument: "plan",
		});

		for (const [cmd, marker] of [
			["/effort status", "Fixture native effort command called: high"],
			["/model", "Fixture native model command called"],
			["/fixture-command", "Fixture command called"],
			["/fixture-local-skill on test", "Fixture read installed skill: on test"],
			["/skill:fixture-native-skill", "Fixture received native skill syntax"],
		] as const) {
			expect(await runCmd(cmd)).toMatchObject({ result: "ok" });
			await until(
				async () =>
					(await cur())?.status === "idle" &&
					Boolean(bridge?.output().includes(marker)),
			);
		}
		await sendMsg("/model fixture-base");
		await waitOut("Fixture received model syntax as prompt text");
		expect(await runCmd("/model wrong-model")).toMatchObject({
			result: "unsupported",
			detail: expect.stringContaining("fixture-base, fixture-plan"),
		});
		expect(await runCmd("/unknown")).toMatchObject({
			result: "unsupported",
			via: "acp",
		});

		writeFileSync(
			join(workspace, ".agents/skills.json"),
			JSON.stringify({
				exclude: ["fixture-local-skill", "fixture-native-skill"],
			}),
		);
		expect(await runCmd("/fixture-local-skill now disabled")).toMatchObject({
			result: "unsupported",
			via: "acp",
		});
		expect(await findCmd("fixture-local-skill")).toBeUndefined();

		const uploaded = "Fixture attachment contents";
		const textFile = await uploadFile(
			"fixture.txt",
			"text/plain",
			Buffer.from(uploaded),
			"fixture-attachment-001",
		);
		await sendMsg(
			`Read\nAttached: ${textFile.path} (text/plain, ${uploaded.length} B)`,
		);
		await waitOut(uploaded);

		const imageBytes = Buffer.from(PNG_BASE64, "base64");
		const savedImage = await uploadFile(
			"pixel.png",
			"image/png",
			imageBytes,
			"fixture-image-0001",
		);
		const sendImage = () =>
			daemon.service.app.send(USER, {
				ids: [agentId],
				body: "fixture-image-content",
				imageRefs: [savedImage.imageRef!],
			});
		await sendImage();
		await waitOut(
			JSON.stringify([["image", "image/png", imageBytes.toString("hex")]]),
		);
		const sentPhoto = await imageMessage(agentId, "fixture-image-content");
		expect(
			(
				await daemon.service.transcripts.image(
					agentId,
					sentPhoto.images![0]!.id,
					USER,
				)
			).data,
		).toEqual(imageBytes);

		await sendMsg("fixture-return-preview");
		await until(
			() =>
				bridge?.output().includes("Photo from ACP") === true &&
				daemon.service.registry.get(agentId)?.status === "idle",
		);
		const preview = await imageMessage(agentId, "Photo from ACP");
		expect(preview.images?.map((i) => i.mediaType)).toEqual([
			"image/png",
			"image/jpeg",
		]);
		await expectPdf(agentId, preview.documents?.[0]);
		expect(preview).not.toHaveProperty("acpImages");
		expect(
			await readFile(acpTranscriptPath("antigravity", sessionId), "utf8"),
		).not.toContain(PNG_BASE64);

		await sendMsg("fixture-ready");
		await waitOut("Fixture ready");
		const usage = () =>
			daemon.service.agentUsage(agentId, { kind: "terminal" });
		await until(async () => (await usage()).context?.used === 120);
		expect(await usage()).toMatchObject({
			context: { used: 120, window: 4096 },
			cost: 0.003,
		});

		const cancelled = await sendMsg("fixture-unobserved-cancel");
		await until(() => receipt(cancelled.message.id)?.state === "unknown");
		expect(
			(await readTx(agentId)).events.some(
				(e) => e.text === "fixture-unobserved-cancel",
			),
		).toBe(false);

		await sendMsg("fixture-tools");
		await waitOut(agentId);
		await sendMsg("fixture-permission");
		await waitOut("Permission deny");

		answerable = true;
		const origin = "http://localhost:4100";
		const rp = { rpId: "localhost", origins: [origin] };
		const auth = new SoftAuthenticator({ origin, rpId: rp.rpId });
		const approvals = daemon.service.approvals;
		await approvals.passkeys.verifyRegistration(
			USER.login,
			rp,
			auth.register(
				await approvals.passkeys.registrationOptions(USER.login, rp, {
					label: "Fixture",
				}),
			),
		);
		const pending = () => approvals.pendingFor(agentId)[0];
		const decide = async (
			requestId: string,
			decision: "deny" | "allow-once" | "allow-session" | "answer",
			answer?: InteractionAnswer,
		) => {
			const opts = (await approvals.options(
				USER,
				rp,
				requestId,
				decision,
				answer ? { answer } : undefined,
			)) as { options: { challenge: string } };
			return approvals.decide(USER, rp, requestId, {
				decision,
				...(answer && { answer }),
				assertion: auth.assert(opts.options),
			});
		};
		const answerQuestion = async (answer: InteractionAnswer) => {
			await until(() => pending()?.kind === "question");
			expect((await decide(pending()!.requestId, "answer", answer)).won).toBe(
				true,
			);
		};

		await sendMsg("fixture-permission-diff");
		await until(() => pending()?.kind === "permission");
		expect(pending()!.input).toMatchObject({
			arguments: {
				changes: [
					{ path: "fixture.txt", oldText: null, newText: "approved content" },
				],
			},
		});
		expect((await decide(pending()!.requestId, "allow-once")).won).toBe(true);
		await waitOut("Permission allow");

		await sendMsg("fixture-permission-always");
		await until(() => pending()?.kind === "permission");
		expect(pending()!.sessionRules).toEqual(["Always allow in session"]);
		expect((await decide(pending()!.requestId, "allow-session")).won).toBe(
			true,
		);
		await waitOut("Permission allow-session");

		await sendMsg("fixture-legacy-question");
		await answerQuestion({
			kind: "question",
			answers: { choice: ["Preview"] },
		});
		await waitOut("Question selected b");

		await sendMsg("fixture-form-question");
		await answerQuestion({
			kind: "question",
			answers: {
				env: ["Production"],
				reason: ["Test run"],
				repeats: ["2"],
				confirm: ["Yes"],
				extra: ["Skip this field"],
				flags: ["trace", "profile"],
			},
		});
		await waitOut(
			'Form selected {"env":"prod","reason":"Test run","repeats":2,"confirm":true,"flags":["trace","profile"]}',
		);

		await sendMsg("fixture-form-question");
		await until(() => pending()?.kind === "question");
		expect(await op.call("stop", { agent: `agent:${agentId}` })).toMatchObject({
			result: "interrupted",
		});
		await until(
			() =>
				!pending() && Boolean(bridge?.output().includes("elicitation cancel")),
		);

		for (const [behavior, expected] of [
			["ignored", "pending"],
			["natural", "not-running"],
			["delayed", "interrupted"],
		]) {
			await sendMsg(`fixture-stop-behavior-${behavior}`);
			await waitOut(`Prepared Stop test ${behavior}`);
			const results = await Promise.all([
				op.call("stop", { agent: `agent:${agentId}` }),
				op.call("stop", { agent: `agent:${agentId}` }),
			]);
			for (const r of results) expect(r).toMatchObject({ result: expected });
			expect(
				bridge?.output().split(`Fixture cancel received ${behavior}`),
			).toHaveLength(2);
			await until(async () => (await cur())?.status === "idle");
		}

		await sendMsg("fixture-detached");
		await until(
			async () =>
				pending()?.kind === "question" && (await cur())?.status === "busy",
		);
		expect(await control().modes(agentId)).toMatchObject({ canSwitch: false });
		const behindDetached = await sendMsg("fixture-normal-while-busy-detached");
		expect(receipt(behindDetached.message.id)?.state).toBe("queued");
		await answerQuestion({ kind: "question", answers: { choice: ["Yes"] } });
		await until(
			async () =>
				(await cur())?.status === "idle" &&
				Boolean(bridge?.output().includes("Detached says hello.")),
		);
		await until(
			() => receipt(behindDetached.message.id)?.state === "delivered",
		);
		const detached = await readTx(agentId);
		expect(detached.events).toEqual(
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
		expect(
			detached.events.some((e) => e.text.includes("Foreign detached content")),
		).toBe(false);

		await sendMsg("fixture-detached-request-only");
		await until(
			async () =>
				pending()?.kind === "question" && (await cur())?.status === "busy",
		);
		expect(await op.call("stop", { agent: `agent:${agentId}` })).toMatchObject({
			result: "pending",
		});
		await until(
			async () =>
				!pending() &&
				(await cur())?.status === "idle" &&
				Boolean(bridge?.output().includes("Detached question cancelled")),
		);

		daemon.service.registry.setIdentity(
			daemon.service.registry.find(agentId)!,
			{ name: "my-agent" },
		);
		const notices: string[] = [];
		const stopNotices = daemon.service.events.on("sessionNotice", (n) =>
			notices.push(n.title),
		);
		await sendMsg("fixture-child");
		const children = () => daemon.service.subagents.list(agentId);
		await waitOut("Parent is still working");
		await until(async () => (await children()).total === 2);
		const listed = (await children()).items;
		const childAgent = listed.find(({ name }) => name === "Fixture child")!;
		const grandchild = listed.find(
			({ name }) => name === "Fixture grandchild",
		)!;
		await until(
			async () =>
				(await cur())?.conversationTitle === "Updated conversation title" &&
				notices.includes("Temporary provider warning"),
		);
		stopNotices();
		expect([
			childAgent.conversationTitle,
			childAgent.model,
			grandchild.parentSubId,
			childAgent.canStop,
			grandchild.canStop,
		]).toEqual(["Child subject", "fixture-plan", childAgent.id, true, false]);

		const lifecycle = await readTx(agentId);
		expect(
			lifecycle.events.filter((e) => e.subtype === "compacted"),
		).toHaveLength(1);
		await until(async () =>
			(await readTx(childAgent.id)).events.some(
				(e) => e.text === "Exact child reply",
			),
		);
		const childPage = await readTx(childAgent.id);
		const drawing = childPage.events.find(
			(e) => e.role === "assistant" && e.images?.length,
		)?.images?.[0];
		expect(
			(
				await daemon.service.transcripts.image(childAgent.id, drawing!.id)
			).data.toString("base64"),
		).toBe(PNG_BASE64);
		await expect(
			daemon.service.transcripts.image(grandchild.id, drawing!.id),
		).rejects.toMatchObject({ code: "not_found" });
		expect(
			childPage.events.filter((e) => e.checklist).map((e) => e.checklist),
		).toEqual([[{ text: "Child step", priority: "high", status: "done" }]]);
		expect(childPage.events).toContainEqual(
			expect.objectContaining({
				text: "Work for child",
				from: "Parent session",
			}),
		);

		const childApproval = (tool: string) =>
			approvals.pendingFor(childAgent.id).find((c) => c.tool === tool);
		await until(
			() =>
				Boolean(childApproval("Fixture child permission")) &&
				Boolean(childApproval("Fixture child cancellable permission")) &&
				approvals.pendingFor(grandchild.id)[0]?.kind === "question",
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
				"Fixture permission 995 child-deny",
			].every((m) => bridge?.output().includes(m)),
		);
		expect(
			await op.call("stop", { agent: `agent:${grandchild.id}` }),
		).toMatchObject({ result: "unsupported" });

		const childWait = op.call("wait", {
			for: `idle:agent:${childAgent.id}`,
			timeoutSeconds: 8,
		});
		await until(() => daemon.service.waiters.size > 0);
		expect(
			await op.call("stop", { agent: `agent:${childAgent.id}` }),
		).toMatchObject({ result: "interrupted" });
		expect(await childWait).toMatchObject({
			event: "idle",
			agent: { id: childAgent.id },
		});
		await decide(approvals.pendingFor(grandchild.id)[0]!.requestId, "answer", {
			kind: "question",
			answers: { value: ["Grandchild answer"] },
		});
		await waitOut("Fixture grandchild got Grandchild answer");
		expect(await op.call("stop", { agent: `agent:${agentId}` })).toMatchObject({
			result: "interrupted",
		});
		await until(async () => (await cur())?.status === "idle");

		answerable = false;
		const held = await sendMsg("fixture-hold", { expectReply: true });
		await until(
			async () =>
				(await cur())?.status === "busy" &&
				Boolean(bridge?.output().includes("Holding")),
		);
		const steered = await daemon.service.app.send(USER, {
			ids: [agentId],
			body: "fixture-steer",
			priority: "urgent",
			imageRefs: [savedImage.imageRef!],
		});
		if (steered.dryRun) throw new Error("Expected steer delivery");
		await until(
			() =>
				daemon.store.receipt(steered.message.id, agentId)?.state ===
					"delivered" &&
				Boolean(bridge?.output().includes("Steered inside holding turn")),
		);
		expect(
			(await imageMessage(agentId, "fixture-steer")).images?.[0]?.mediaType,
		).toBe("image/png");

		const unconfirmed = await sendMsg("fixture-unconfirmed", {
			priority: "urgent",
		});
		await until(() => receipt(unconfirmed.message.id)?.state === "unknown");
		expect(await changeMode("ask")).toMatchObject({ result: "busy" });
		expect(await runCmd("/model fixture-base")).toMatchObject({
			result: "busy",
		});

		daemon.store.setReceipt({ ...receipt(held.message.id)!, state: "queued" });
		const heldReconnect = await sendMsg("fixture-normal-while-busy-restart");
		op.close();
		await daemon.stop();
		daemon = new Daemon({
			socket: socketPathFor(env.home),
			db: join(env.home, "pulsar.db"),
			scan: false,
			remote: { mode: "off" },
		});
		expect(await daemon.start()).toBe(true);
		daemon.service.registry.idleSettleMs = 25;
		op = await operator();
		await until(
			async () =>
				(await cur())?.status === "busy" && (await cur())?.reach === "push",
			4000,
		);
		expect(receipt(heldReconnect.message.id)).toMatchObject({
			state: "queued",
			via: "pulsar-next-turn",
		});
		await op.call("stop", { agent: `agent:${agentId}` });
		await until(
			() =>
				receipt(held.message.id)?.state === "delivered" &&
				receipt(heldReconnect.message.id)?.state === "delivered",
		);

		await sendMsg("fixture-hold");
		await until(() => (bridge?.output().match(/Holding/g)?.length ?? 0) === 2);
		const normalBehind = await sendMsg("fixture-normal-while-busy");
		const fallback = await sendMsg("fixture-next-turn", { priority: "urgent" });
		await until(
			() =>
				receipt(fallback.message.id)?.state === "delivered" &&
				Boolean(bridge?.output().includes("Queued turn ran")),
		);
		await until(() => receipt(normalBehind.message.id)?.state === "delivered");

		const uncertain = await sendMsg("fixture-uncertain-prompt", {
			expectReply: true,
		});
		await until(() => receipt(uncertain.message.id)?.state === "unknown");
		await sendMsg("fixture-rejected");
		await waitOut("Fixture prompt rejected");
		bridge.child.stdin?.write(
			`${"x".repeat(257 * 1024)}\nlocal terminal prompt\n`,
		);
		await until(
			() => (bridge?.output().match(/Fixture ready/g)?.length ?? 0) === 2,
		);
		expect(bridge.output()).toContain("ACP prompt exceeds the size limit");
		expect((await readTx(agentId)).events.map((e) => e.text)).toContain(
			"local terminal prompt",
		);

		await sendMsg("fixture-long-result");
		await until(
			async () =>
				(await cur())?.status === "idle" &&
				bridge!.output().includes("end-of-reply"),
		);
		const extended = await readTx(agentId);
		const blocks = new Map(
			extended.events
				.filter(
					(e) =>
						e.role === "assistant" && /(?:AAAA|BBBB|end-of-reply)/.test(e.text),
				)
				.map((e) => [e.id, e.text]),
		);
		expect([...blocks.values()].join("")).toBe(
			`${"A".repeat(32 * 1024 - 1)}🚀${"B".repeat(40 * 1024)}end-of-reply`,
		);
		expect(
			extended.events.filter(
				(e) =>
					e.kind === "tool_result" &&
					["read", "write"].includes(e.tool?.callId ?? ""),
			),
		).toMatchObject([
			{ text: "file contents", tool: { name: "Read file", callId: "read" } },
			{
				text: "file.ts\n---\nold\n+++\nnew",
				tool: { name: "Edit file", callId: "write" },
			},
		]);
		const toolPhoto = extended.events.find(
			(e) => e.kind === "tool_result" && e.tool?.callId === "root-image-tool",
		);
		await expectPdf(agentId, toolPhoto?.documents?.[0]);
		await killAndWait();

		await expectExit1(undefined, "Pulsar has already recorded", {
			cwd: workspace,
		});
		const rootTranscript = acpTranscriptPath("antigravity", sessionId);
		const backup = join(env.home, "saved-transcript");
		await rename(rootTranscript, backup);
		try {
			await expectExit1(undefined, "Pulsar has already recorded");
		} finally {
			await rename(backup, rootTranscript);
		}

		for (const mode of ["resume", "load"]) {
			bridge = launch(sessionId, mode);
			await waitSession();
			expect((await cur())?.capabilities?.steer).toBe(false);
			await waitOut("Holding");
			await op.call("stop", { agent: `agent:${agentId}` });
			await until(async () => (await cur())?.status === "idle");
			if (mode === "load") {
				await sendImage();
				await waitOut("Fixture image blocks []");
				await until(async () => (await usage()).context?.used === 511);
				expect(
					(await readTx(agentId)).events
						.filter((e) => e.text.startsWith("Loaded plan revision"))
						.map((e) => e.text),
				).toEqual(["Loaded plan revision 200"]);
			} else {
				await selectPlan();
				await until(async () => (await cur())?.model === "fixture-plan");
			}
			await killAndWait();
		}

		for (const [mode, needle] of [
			["wrong-resume", "returned a different session ID"],
			["process-local-load", "cannot reopen them after restart"],
			["unsupported", "does not advertise ACP session resume or load"],
		] as const)
			await expectExit1(mode, needle, { resume: sessionId });

		const imported = "fixture/provider-archive";
		const importedAgent = "antigravity:fixture%2Fprovider-archive";
		const importedPath = acpTranscriptPath("antigravity", imported);
		await expectExit1(
			"provider-archive-mismatch",
			"returned a different session ID",
			{ resume: imported },
		);
		await expect(readFile(importedPath)).rejects.toMatchObject({
			code: "ENOENT",
		});

		bridge = launch(imported, "provider-archive-load");
		await waitOut(`ACP session ${imported}`);
		const savedChild = `${importedAgent}/sub:${createHash("sha256").update("image-child").digest("hex")}`;
		await until(
			async () =>
				(await daemon.service.subagents.list(importedAgent)).items.some(
					(r) => r.id === savedChild,
				),
			5000,
		);
		await until(
			async () =>
				(await daemon.service.transcripts.page(savedChild)).events.some((e) =>
					e.text.includes("Provider history is partial"),
				),
			5000,
		);
		const recChild = await daemon.service.transcripts.page(savedChild);
		await expectPdf(
			savedChild,
			recChild.events.flatMap((e) => e.documents ?? [])[0],
		);
		const savedHistory = await readFile(importedPath, "utf8");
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

		bridge = launch(imported, "provider-archive-resume");
		await waitOut(`ACP session ${imported}`);
		expect(await readFile(importedPath, "utf8")).toBe(savedHistory);
		await killAndWait();

		const capped = "fixture/provider-archive-cap";
		bridge = launch(capped, "provider-archive-cap");
		await waitOut(`ACP session ${capped}`);
		const cappedHistory = await readFile(
			acpTranscriptPath("antigravity", capped),
			"utf8",
		);
		expect(Buffer.byteLength(cappedHistory)).toBeGreaterThan(15 * 1024 * 1024);
		expect(Buffer.byteLength(cappedHistory)).toBeLessThanOrEqual(
			16 * 1024 * 1024,
		);
		await killAndWait();

		const configuredId = "antigravity:fixture%2Fconfigured";
		const settings = ["--model", "fixture-plan", "--effort", "high"];
		for (const [mode, args, needle] of [
			[
				"launch-settings-conflict",
				settings,
				"did not retain the requested launch model",
			],
			["launch-settings", ["--model", "unadvertised"], "Could not confirm"],
		] as const) {
			await expectExit1(mode, needle, { settings: [...args] });
			expect(
				daemon.service.sessions.extensionFor(configuredId),
			).toBeUndefined();
		}

		bridge = launch(undefined, "launch-settings-drift", settings);
		const driftId = "antigravity:fixture%2Fdrift";
		await waitOut("ACP session fixture/drift");
		const providerPid = daemon.service.registry.get(driftId)!.pid!;
		const triggerDrift = (file: string, sig: NodeJS.Signals) =>
			WIN
				? writeFileSync(join(workspace, file), "")
				: process.kill(providerPid, sig);
		triggerDrift(".acp-drift-clear", "SIGUSR2");
		await until(() => daemon.service.registry.get(driftId)?.model === null);
		triggerDrift(".acp-drift-base", "SIGUSR1");
		await until(
			() => daemon.service.registry.get(driftId)?.model === "fixture-base",
		);
		const refused = await sendMsg("fixture-first-settings", {
			to: `agent:${driftId}`,
		});
		await until(
			() =>
				daemon.store.receipt(refused.message.id, driftId)?.state === "nacked",
		);
		await killAndWait();

		bridge = launch(undefined, "launch-settings", settings);
		await waitOut("ACP session fixture/configured");
		await sendMsg("fixture-first-settings", { to: `agent:${configuredId}` });
		await waitOut("First prompt used fixture-plan with high reasoning");
		await killAndWait();
	} catch (error) {
		throw new Error(bridge?.output(), { cause: error });
	} finally {
		for (const entry of bridges) entry.child.kill("SIGTERM");
		await Promise.all([...bridges].map((entry) => entry.exit));
		op.close();
		await daemon.stop();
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
				const workspace = join(home, "vibe-workspace");
				mkdirSync(workspace);
				installAcpFixtureBin(home, "vibe-acp");
				const launch = (resume?: string) =>
					spawnAcp(home, "mistral-vibe", {
						resume,
						cwd: workspace,
						mode: "vibe-detached",
					});
				const id = "mistral-vibe:fixture%2Facp";
				const current = () => daemon.service.registry.find(id);
				const transcript = () =>
					op.call<TranscriptPageResult>("transcript.read", { agent: id });
				const pending = () => daemon.service.approvals.pendingFor(id);
				let b = launch();
				try {
					await until(() => current()?.status === "idle");
					await op.call("send", {
						to: `agent:${id}`,
						body: "fixture-vibe-schedule",
					});
					await until(
						() => current()?.status === "busy" && pending().length === 1,
					);
					const page = await transcript();
					expect(page.events.map((e) => e.text)).toEqual(
						expect.arrayContaining([
							"Scheduled fixture prompt",
							"Scheduled fixture reply",
						]),
					);
					expect(await op.call("stop", { agent: `agent:${id}` })).toMatchObject(
						{
							result: "pending",
						},
					);
					await until(() => !pending().length);
					const pid = current()?.pid;
					b.child.kill("SIGTERM");
					await b.exit;
					b = launch("fixture/acp");
					await until(
						() => current()?.status === "idle" && current()?.pid !== pid,
					);
					expect(pending()).toHaveLength(0);
					expect((await transcript()).events.map((e) => e.text)).toEqual(
						page.events.map((e) => e.text),
					);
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
			installAcpFixtureBin(home, "agy");
			const release = Promise.withResolvers<void>();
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
			const current = () => daemon.service.registry.get(id);
			const receipt = (m: string) => daemon.store.receipt(m, id);
			const send = (body: string, priority = "normal") =>
				op.call<{ message: { id: string } }>("send", {
					to: `agent:${id}`,
					body,
					priority,
				});
			const events = () => daemon.service.transcripts.page(id);
			try {
				await until(() => current()?.status === "idle");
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
				expect(receipt(normal.message.id)).toMatchObject({
					state: "queued",
					via: "pulsar-next-turn",
				});
				release.resolve();
				await until(
					() =>
						current()?.status === "idle" &&
						receipt(normal.message.id)?.state === "delivered",
				);
				expect(receipt(urgent.message.id)).toMatchObject({
					state: "delivered",
					via: "acp-steer",
				});
				expect(receipt(fyi.message.id)?.state).toBe("queued");
				expect(
					(await events()).events.some((e) =>
						e.text.includes("Urgent reply complete"),
					),
				).toBe(true);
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
			installAcpFixtureBin(home, "opencode");
			for (const [version, supported] of [
				["2.2.5", false],
				["2.3.0", true],
			] as const) {
				const b = spawnAcp(home, "opencode", {
					mode: `opencode-steering-${version}`,
				});
				try {
					const id = `opencode:fixture%2Fopencode-${version}`;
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

test.each(["omp", "goose", "mistral-vibe"] as const)(
	"managed %s retries as a new prompt only after an explicit idle steering refusal",
	(harness) =>
		withDaemon(async ({ daemon, home }) => {
			const op = await operator();
			installAcpFixtureBin(
				home,
				harness === "mistral-vibe" ? "vibe-acp" : harness,
			);
			const b = spawnAcp(home, harness, { mode: `${harness}-steer-fallback` });
			const id = `${harness}:fixture%2Facp`;
			const current = () => daemon.service.registry.get(id);
			try {
				await until(() => current()?.status === "idle");
				await op.call("send", { to: `agent:${id}`, body: "fallback-initial" });
				await until(() => current()?.status === "busy");
				const urgent = await op.call<{ message: { id: string } }>("send", {
					to: `agent:${id}`,
					body: "fallback-urgent",
					priority: "urgent",
				});
				await until(
					() =>
						daemon.store.receipt(urgent.message.id, id)?.state === "delivered",
				);
				expect(daemon.store.receipt(urgent.message.id, id)?.via).toBe("acp");
				expect(
					(await daemon.service.transcripts.page(id)).events.filter(
						(e) => e.role === "peer" && e.text.includes("fallback-urgent"),
					),
				).toHaveLength(1);
			} finally {
				b.child.kill("SIGTERM");
				await b.exit;
				op.close();
			}
		}),
	15_000,
);
