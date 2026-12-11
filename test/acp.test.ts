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
	if (opts.capture) {
		for (const s of [child.stdout, child.stderr])
			s?.on("data", (c) => (output += String(c)));
	}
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
			const announce = (u: { state?: { state: string }; title?: string }) =>
				children.update(
					"att-root",
					{ sessionUpdate: "subagent_update", sessionId: "child", ...u },
					() => {},
				);
			announce({ state: { state: "requires_action" } });
			announce({ title: "New title" });
			await children.flush();
			expect((await read())[0]).toMatchObject({
				state: "running",
				requiresAction: true,
			});
			announce({ state: { state: "running" } });
			await children.flush();
			expect((await read())[0]?.requiresAction).toBe(false);
			announce({ state: { state: "requires_action" } });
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
			const st = (parent: string, id: string, s: string, stopReason?: string) =>
				oc.update(
					parent,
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
			expect(await stop).toBe("pending");
			expect(await later).toBe("interrupted");
			await oc.flush();
		}),
	));

test("managed ACP sends prompts, renders transcript, binds MCP tools, denies permission, stops, and resumes", async () => {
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
		const skill = join(workspace, ".agents", "skills", name);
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
		const entry = spawnAcp(env.home, "antigravity", {
			resume,
			mode,
			settings,
			cwd,
			capture: true,
		});
		bridges.add(entry);
		void entry.exit.then(() => bridges.delete(entry));
		return entry;
	};

	const sessionId = "fixture/acp";
	const agentId = "antigravity:fixture%2Facp";
	const current = async () =>
		(await op.call<PublicAgent[]>("list")).find((a) => a.id === agentId);
	const session = async () => {
		await until(
			() => Boolean(bridge?.output().includes(`ACP session ${sessionId}`)),
			4000,
		);
		expect((await current())?.reach).toBe("push");
		expect((await current())?.model).toBe("fixture-base");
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
	const receipt = (msgId: string) => daemon.store.receipt(msgId, agentId);
	const readTx = (id: string) =>
		op.call<TranscriptPageResult>("transcript.read", { agent: id });
	const killAndWait = async () => {
		bridge!.child.kill("SIGTERM");
		expect(await bridge!.exit).toBe(WIN ? null : 0);
	};

	async function imageMessage(agent: string, text: string) {
		let cursor: string | null = null;
		do {
			const page = await readTx(agent);
			if (!cursor) {
				const found = page.events.find(
					(e) => e.text.includes(text) && e.images?.length,
				);
				if (found) return found;
			}
			const next: TranscriptPageResult = await op.call("transcript.read", {
				agent,
				cursor,
			});
			const found = next.events.find(
				(e) => e.text.includes(text) && e.images?.length,
			);
			if (found) return found;
			cursor = next.cursor;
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
		await until(
			async () => (await control().modes(agentId)).canSwitch === true,
		);
		expect(await control().modes(agentId)).toMatchObject({
			current: "ask",
			live: true,
			canSwitch: true,
			modes: [
				{ id: "ask", label: "Ask" },
				{ id: "plan-v2", label: "Plan" },
			],
		});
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
		bridge = launch(undefined, "invalid-id");
		expect(await bridge.exit).toBe(1);
		expect(bridge.output()).toContain("ACP returned an invalid session ID");

		const queryAtJoin = () => {
			const agent = daemon.service.registry.get(agentId)!;
			return Promise.all([
				control().modes(agentId),
				control().commands(agentId),
				control().setMode(agent, "plan-v2"),
				control().askExtension(agent, {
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
		await until(
			() => starts.some(({ child }) => child.exitCode !== null),
			5000,
		);
		const rejected = starts.find(({ child }) => child.exitCode !== null)!;
		expect(await rejected.exit).toBe(1);
		expect(rejected.output()).toMatch(
			/already recorded|live in another process/,
		);
		bridge = starts.find((e) => e !== rejected)!;
		await session();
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

		const dup = launch(undefined, "collision-watch");
		expect(await dup.exit).toBe(1);
		expect(dup.output()).toContain("is live in another process");
		expect(dup.output()).not.toContain("Fixture received session/close");
		expect((await current())?.capabilities?.steer).toBe(true);
		await until(async () => (await current())?.status === "idle");

		const fyi = await sendMsg("fixture-fyi-idle", { priority: "fyi" });
		expect(fyi.receipts).toMatchObject([{ state: "queued", via: null }]);
		daemon.service.sessions.extensionFor(agentId)?.emit("push", {
			message: { id: fyi.message.id, priority: "fyi" },
			text: "fixture-fyi-idle",
		});
		const normal = await sendMsg("fixture-idle-wake", { priority: "normal" });
		expect(normal.receipts).toMatchObject([
			{ state: "sent", via: "extension" },
		]);
		await until(() => receipt(normal.message.id)?.state === "delivered");
		const idleTx = await daemon.service.transcripts.page(agentId, null);
		expect(
			idleTx.events.some((e) => e.text.includes("fixture-idle-wake")),
		).toBe(true);
		expect(idleTx.events.some((e) => e.text.includes("fixture-fyi-idle"))).toBe(
			false,
		);
		expect(receipt(fyi.message.id)?.state).toBe("queued");

		await until(
			async () =>
				(await current())?.status === "idle" &&
				(await current())?.capabilities?.skills === true,
		);
		expect((await current())?.capabilities).toMatchObject({
			surface: "managed-acp",
			modes: true,
			commands: true,
			resume: true,
			approvals: true,
			skills: true,
			questions: true,
			attachments: true,
			usage: false,
		});

		const prevRev = (await current())?.capabilities?.controlsRevision;
		expect(prevRev).toMatch(/^[a-f0-9]{16}$/);
		await selectPlan();
		await until(async () => {
			const next = (await current())?.capabilities?.controlsRevision;
			return !!next && next !== prevRev;
		});

		const commands = await control().commands(agentId);
		expect(commands.commands.every((e) => !Object.hasOwn(e, "path"))).toBe(
			true,
		);
		expect(commands.commands.filter(({ name }) => name === "model")).toEqual([
			expect.objectContaining({
				source: "agent",
				args: "<model>",
				argumentChoices: [
					{ value: "fixture-base", label: "Base" },
					{ value: "fixture-plan", label: "Planner" },
				],
			}),
		]);
		expect(commands).toMatchObject({
			runnable: true,
			commands: expect.arrayContaining([
				expect.objectContaining({ name: "fixture-command", source: "agent" }),
				expect.objectContaining({
					name: "fixture-local-skill",
					source: "project",
					skill: true,
				}),
				expect.objectContaining({
					name: "skill:fixture-native-skill",
					source: "project",
					skill: true,
				}),
			]),
		});

		const findCmd = async (n: string) =>
			(await control().commands(agentId)).commands.find((c) => c.name === n);
		expect(await runCmd("/model fixture-plan")).toMatchObject({
			result: "ok",
			via: "acp",
		});
		await until(async () => (await current())?.model === "fixture-plan");
		expect(await findCmd("effort")).toMatchObject({
			argumentChoices: [
				{ value: "low", label: "Low" },
				{ value: "high", label: "High" },
			],
			currentArgument: "low",
			description: expect.stringContaining("Current: Low"),
		});
		expect(await runCmd("/effort high")).toMatchObject({
			result: "ok",
			via: "acp",
		});
		expect(await findCmd("effort")).toMatchObject({
			description: expect.stringContaining("Current: High"),
		});

		for (const [cmd, want, arg] of [
			["/collaboration missing", { result: "unsupported" }, "default"],
			["/collaboration plan", { result: "ok", via: "acp" }, "plan"],
			["/collaboration default", { result: "ok" }, "default"],
		] as const) {
			expect(await runCmd(cmd)).toMatchObject(want);
			expect(await findCmd("collaboration")).toMatchObject({
				currentArgument: arg,
			});
		}
		expect((await control().modes(agentId)).current).toBe("plan-v2");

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
					(await current())?.status === "idle" &&
					Boolean(bridge?.output().includes(marker)),
			);
		}
		expect(await runCmd("/effort low")).toMatchObject({ result: "ok" });
		await sendMsg("/model fixture-base");
		await until(() =>
			Boolean(
				bridge
					?.output()
					.includes("Fixture received model syntax as prompt text"),
			),
		);
		expect(await runCmd("/model wrong-model")).toMatchObject({
			result: "unsupported",
			detail: expect.stringContaining("fixture-base, fixture-plan"),
		});
		expect(await runCmd("/unknown")).toMatchObject({
			result: "unsupported",
			via: "acp",
		});
		expect((await current())?.model).toBe("fixture-plan");

		await until(async () => (await current())?.status === "idle");
		writeFileSync(
			join(workspace, ".agents", "skills.json"),
			JSON.stringify({
				exclude: ["fixture-local-skill", "fixture-native-skill"],
			}),
		);
		expect(await runCmd("/fixture-local-skill now disabled")).toMatchObject({
			result: "unsupported",
			via: "acp",
		});
		expect(await findCmd("fixture-local-skill")).toBeUndefined();
		expect(
			await runCmd("/skill:fixture-native-skill now disabled"),
		).toMatchObject({ result: "unsupported", via: "acp" });

		const uploaded = "Fixture attachment contents";
		const textFile = await uploadFile(
			"fixture.txt",
			"text/plain",
			Buffer.from(uploaded),
			"fixture-attachment-001",
		);
		await sendMsg(
			`Read the uploaded file\nAttached: ${textFile.path} (text/plain, ${uploaded.length} B)`,
		);
		await until(() => Boolean(bridge?.output().includes(uploaded)));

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
		await until(() =>
			Boolean(
				bridge
					?.output()
					.includes(
						JSON.stringify([
							["image", "image/png", imageBytes.toString("hex")],
						]),
					),
			),
		);
		const sentPhoto = await imageMessage(agentId, "fixture-image-content");
		expect(sentPhoto.role).toBe("user");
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
		for (const [i, expected] of [PNG_BASE64, JPEG_BASE64].entries()) {
			const item = preview.images![i]!;
			expect(item.url).toContain("/transcript/images/");
			expect(
				(
					await daemon.service.transcripts.image(agentId, item.id, USER)
				).data.toString("base64"),
			).toBe(expected);
		}
		expect(
			await readFile(acpTranscriptPath("antigravity", sessionId), "utf8"),
		).not.toContain(PNG_BASE64);

		await sendMsg("fixture-ready");
		await until(() => Boolean(bridge?.output().includes("Fixture ready")));
		const usage = () =>
			daemon.service.agentUsage(agentId, { kind: "terminal" });
		await until(async () => (await usage()).context?.used === 120);
		expect(await usage()).toMatchObject({
			context: { used: 120, window: 4096 },
			cost: 0.003,
		});
		await until(async () => (await current())?.capabilities?.usage === true);

		const cancelled = await sendMsg("fixture-unobserved-cancel");
		await until(() => receipt(cancelled.message.id)?.state === "unknown");
		expect(receipt(cancelled.message.id)?.detail).toContain(
			"before confirming delivery",
		);
		expect(
			(await daemon.service.transcripts.page(agentId)).events.some(
				(e) => e.text === "fixture-unobserved-cancel",
			),
		).toBe(false);

		await sendMsg("fixture-tools");
		await until(() => Boolean(bridge?.output().includes(agentId)));
		await sendMsg("fixture-permission");
		await until(() => Boolean(bridge?.output().includes("Permission deny")));
		expect((await current())?.capabilities?.questions).toBe(true);

		answerable = true;
		const origin = "http://localhost:4100",
			rp = { rpId: "localhost", origins: [origin] },
			auth = new SoftAuthenticator({ origin, rpId: rp.rpId }),
			approvals = daemon.service.approvals;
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

		await sendMsg("fixture-permission-id");
		await until(() => pending()?.kind === "permission");
		expect(pending()?.input).toMatchObject({
			arguments: { command: "fixture-only" },
		});
		await decide(pending()!.requestId, "deny");
		await until(() => !pending());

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
		await until(() => Boolean(bridge?.output().includes("Permission allow")));

		await sendMsg("fixture-permission-always");
		await until(() => pending()?.kind === "permission");
		expect(pending()!.sessionRules).toEqual(["Always allow in session"]);
		expect((await decide(pending()!.requestId, "allow-session")).won).toBe(
			true,
		);
		await until(() =>
			Boolean(bridge?.output().includes("Permission allow-session")),
		);

		await sendMsg("fixture-legacy-question");
		await answerQuestion({
			kind: "question",
			answers: { choice: ["Preview"] },
		});
		await until(() =>
			Boolean(bridge?.output().includes("Question selected b")),
		);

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
		await until(() =>
			Boolean(
				bridge
					?.output()
					.includes(
						'Form selected {"env":"prod","reason":"Test run","repeats":2,"confirm":true,"flags":["trace","profile"]}',
					),
			),
		);

		await sendMsg("fixture-form-question");
		await until(() => pending()?.kind === "question");
		expect(await op.call("stop", { agent: `agent:${agentId}` })).toMatchObject({
			result: "interrupted",
		});
		await until(
			() =>
				!pending() &&
				Boolean(bridge?.output().includes("Fixture elicitation cancel")),
		);

		for (const [behavior, expected] of [
			["ignored", "pending"],
			["natural", "not-running"],
			["delayed", "interrupted"],
		]) {
			await sendMsg(`fixture-stop-behavior-${behavior}`);
			await until(() =>
				Boolean(bridge?.output().includes(`Prepared Stop test ${behavior}`)),
			);
			const results = await Promise.all([
				op.call("stop", { agent: `agent:${agentId}` }),
				op.call("stop", { agent: `agent:${agentId}` }),
			]);
			for (const r of results) expect(r).toMatchObject({ result: expected });
			expect(
				bridge?.output().split(`Fixture cancel received ${behavior}`),
			).toHaveLength(2);
			if (expected === "pending")
				expect((await current())?.status).toBe("busy");
			await until(async () => (await current())?.status === "idle");
		}

		await sendMsg("fixture-detached");
		await until(
			async () =>
				pending()?.kind === "question" && (await current())?.status === "busy",
		);
		expect(await control().modes(agentId)).toMatchObject({ canSwitch: false });
		const behindDetached = await sendMsg("fixture-normal-while-busy-detached", {
			priority: "normal",
		});
		expect(receipt(behindDetached.message.id)?.state).toBe("queued");
		await answerQuestion({ kind: "question", answers: { choice: ["Yes"] } });
		await until(
			async () =>
				(await current())?.status === "idle" &&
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
					tool: expect.objectContaining({ name: "Background watcher" }),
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
				pending()?.kind === "question" && (await current())?.status === "busy",
		);
		expect(await op.call("stop", { agent: `agent:${agentId}` })).toMatchObject({
			result: "pending",
		});
		await until(
			async () =>
				!pending() &&
				(await current())?.status === "idle" &&
				Boolean(bridge?.output().includes("Detached question cancelled")),
		);
		expect((await current())?.conversationTitle).toBe(
			"Early conversation title",
		);

		daemon.service.registry.setIdentity(
			daemon.service.registry.find(agentId)!,
			{
				name: "my-agent",
			},
		);
		const notices: string[] = [];
		const stopNotices = daemon.service.events.on("sessionNotice", (n) =>
			notices.push(n.title),
		);
		await sendMsg("fixture-child");
		const children = () => daemon.service.subagents.list(agentId);
		await until(() =>
			Boolean(bridge?.output().includes("Parent is still working")),
		);
		await until(async () => (await children()).total === 2);
		const listed = (await children()).items;
		const childAgent = listed.find(({ name }) => name === "Fixture child")!;
		const grandchild = listed.find(
			({ name }) => name === "Fixture grandchild",
		)!;
		await until(
			async () =>
				(await current())?.conversationTitle === "Updated conversation title" &&
				notices.includes("Temporary provider warning"),
		);
		stopNotices();
		expect((await current())?.name).toBe("my-agent");
		expect([
			childAgent.conversationTitle,
			childAgent.model,
			grandchild.model,
			grandchild.parentSubId,
			grandchild.cwd,
			childAgent.messaging.mode,
			childAgent.canStop,
			grandchild.canStop,
		]).toEqual([
			"Child subject",
			"fixture-plan",
			undefined,
			childAgent.id,
			childAgent.cwd,
			"parent",
			true,
			false,
		]);
		expect(childAgent).toMatchObject({ state: "running", needsYou: true });
		expect(childAgent.cwd?.endsWith("/child-worktree")).toBe(true);

		const lifecycle = await readTx(agentId);
		expect(
			lifecycle.events.filter((e) => e.subtype === "compacted"),
		).toHaveLength(1);
		expect(lifecycle.events.map((e) => e.text)).not.toContain(
			"Temporary provider warning",
		);
		await until(async () =>
			(await readTx(grandchild.id)).events.some(
				(e) => e.text === "Unannounced task" || e.text === "Unlinked task",
			),
		);
		expect(
			(await readTx(grandchild.id)).events.map(({ text }) => text),
		).not.toContain("Wrong transcript");
		expect((await current())?.capabilities?.subagents).toBe(true);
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
		const rootPlans = lifecycle.events.filter((e) => e.checklist);
		const childPlans = childPage.events.filter((e) => e.checklist);
		expect(rootPlans.map((e) => e.checklist)).toEqual([
			[{ text: "Root step", priority: "high", status: "done" }],
		]);
		expect(childPlans.map((e) => e.checklist)).toEqual([
			[{ text: "Child step", priority: "high", status: "done" }],
		]);
		expect(rootPlans[0]!.id).not.toBe(childPlans[0]!.id);
		expect(childPage.events).toContainEqual(
			expect.objectContaining({
				text: "Work for child",
				from: "Parent session",
			}),
		);
		expect(
			childPage.events.some(
				({ text }) =>
					text === "Unannounced text" || text === "Status for parent",
			),
		).toBe(false);

		const childApproval = (tool: string) =>
			approvals.pendingFor(childAgent.id).find((c) => c.tool === tool);
		await until(
			() =>
				Boolean(childApproval("Fixture child permission")) &&
				Boolean(childApproval("Fixture child cancellable permission")) &&
				approvals.pendingFor(grandchild.id)[0]?.kind === "question",
		);
		expect(approvals.pendingFor(agentId)).toEqual([]);
		expect(daemon.service.registry.needingYou().map(({ id }) => id)).toContain(
			childAgent.id,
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
		await until(
			async () =>
				(await children()).items.find(({ id }) => id === childAgent.id)
					?.canStop === false &&
				!childApproval("Fixture child cancellable permission") &&
				Boolean(bridge?.output().includes("Fixture permission 992 cancelled")),
		);
		expect(await childWait).toMatchObject({
			event: "idle",
			agent: { id: childAgent.id },
		});

		const nestedRequest = approvals.pendingFor(grandchild.id)[0]!;
		expect(
			await decide(nestedRequest.requestId, "answer", {
				kind: "question",
				answers: { value: ["Grandchild answer"] },
			}),
		).toMatchObject({ won: true });
		await until(() =>
			Boolean(
				bridge?.output().includes("Fixture grandchild got Grandchild answer"),
			),
		);
		expect(await op.call("stop", { agent: `agent:${agentId}` })).toMatchObject({
			result: "interrupted",
		});
		await until(async () => (await current())?.status === "idle");

		answerable = false;
		const held = await sendMsg("fixture-hold", { expectReply: true });
		await until(
			async () =>
				(await current())?.status === "busy" &&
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
		expect(receipt(unconfirmed.message.id)?.detail).toBe(
			"Delivery unknown: ACP did not confirm in-turn delivery",
		);
		expect(await control().modes(agentId)).toMatchObject({
			current: "plan-v2",
			canSwitch: false,
		});
		expect(await changeMode("ask")).toMatchObject({
			result: "busy",
			via: "acp",
		});
		expect(await runCmd("/model fixture-base")).toMatchObject({
			result: "busy",
			via: "acp",
		});
		expect((await current())?.model).toBe("fixture-plan");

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
				(await current())?.status === "busy" &&
				(await current())?.reach === "push",
			4000,
		);
		expect(receipt(heldReconnect.message.id)).toMatchObject({
			state: "queued",
			via: "pulsar-next-turn",
		});
		expect(await op.call("stop", { agent: `agent:${agentId}` })).toMatchObject({
			result: "interrupted",
		});
		await until(
			() =>
				receipt(held.message.id)?.state === "delivered" &&
				receipt(heldReconnect.message.id)?.state === "delivered",
		);
		expect(bridge.output().match(/Holding/g)?.length).toBe(1);

		await sendMsg("fixture-hold");
		await until(() => (bridge?.output().match(/Holding/g)?.length ?? 0) === 2);
		const normalBehind = await sendMsg("fixture-normal-while-busy");
		const secondNormal = await sendMsg("fixture-normal-while-busy-second");
		expect(receipt(normalBehind.message.id)?.state).not.toBe("delivered");
		const fallback = await sendMsg("fixture-next-turn", { priority: "urgent" });
		await until(
			() =>
				receipt(fallback.message.id)?.state === "delivered" &&
				Boolean(bridge?.output().includes("Queued turn ran")),
		);
		expect(bridge.output().match(/Queued turn ran/g)?.length).toBe(1);
		await until(
			() =>
				receipt(normalBehind.message.id)?.state === "delivered" &&
				receipt(secondNormal.message.id)?.state === "delivered",
		);

		await sendMsg("fixture-tools");
		await until(() => (bridge?.output().split(agentId).length ?? 0) >= 3);
		await until(async () => (await current())?.status === "idle");

		const uncertain = await sendMsg("fixture-uncertain-prompt", {
			expectReply: true,
		});
		await until(() => receipt(uncertain.message.id)?.state === "unknown");
		expect(receipt(uncertain.message.id)?.detail).toMatch(
			/^Delivery unknown: .*Fixture lost the result/,
		);
		await sendMsg("fixture-rejected");
		await until(() =>
			Boolean(bridge?.output().includes("Fixture prompt rejected")),
		);
		bridge.child.stdin?.write(
			`${"x".repeat(257 * 1024)}\nlocal terminal prompt\n`,
		);
		await until(
			() => (bridge?.output().match(/Fixture ready/g)?.length ?? 0) === 2,
		);

		const history = await readTx(agentId);
		expect(history.available).toBe(true);
		expect(history.events).toContainEqual(
			expect.objectContaining({
				role: "user",
				subtype: "command",
				text: "/fixture-local-skill on test",
			}),
		);
		for (const body of [
			`fixture-steer\n\nAttached: ${savedImage.path} (image/png, ${imageBytes.length} B)`,
			"fixture-next-turn",
			"fixture-normal-while-busy",
		])
			expect(history.events.filter((e) => e.text === body)).toHaveLength(1);
		for (const absent of ["fixture-unconfirmed", "fixture-rejected"])
			expect(history.events.some((e) => e.text === absent)).toBe(false);
		expect(bridge.output()).toContain("ACP prompt exceeds the size limit");
		expect(history.events.map((e) => e.text)).toEqual(
			expect.arrayContaining(["Fixture ready", "local terminal prompt"]),
		);
		expect(history.events.some((e) => e.subtype === "interrupted")).toBe(true);

		await sendMsg("fixture-long-result");
		await until(
			async () =>
				(await current())?.status === "idle" &&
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
			extended.events
				.filter((e) => e.kind === "tool_call" && e.tool?.callId === "read")
				.at(-1)?.tool?.input,
		).toEqual({ offset: 4, path: "fixture.ts" });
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
		expect(toolPhoto?.images?.map((i) => i.mediaType)).toEqual(["image/png"]);
		await killAndWait();

		const anotherWorkspace = join(env.home, "another-project");
		mkdirSync(anotherWorkspace);
		for (const cwd of [workspace, anotherWorkspace]) {
			bridge = launch(undefined, undefined, [], cwd);
			expect(await bridge.exit).toBe(1);
			expect(bridge.output()).toContain("Pulsar has already recorded");
			expect(bridge.output()).toContain("--resume");
		}
		const rootTranscript = acpTranscriptPath("antigravity", sessionId);
		const backup = join(env.home, "saved-transcript");
		await rename(rootTranscript, backup);
		try {
			bridge = launch();
			expect(await bridge.exit).toBe(1);
			expect(bridge.output()).toContain("Pulsar has already recorded");
		} finally {
			await rename(backup, rootTranscript);
		}

		for (const mode of ["resume", "load"]) {
			bridge = launch(sessionId, mode);
			await session();
			expect((await current())?.capabilities?.steer).toBe(false);
			await until(() => Boolean(bridge?.output().includes("Holding")));
			expect(
				await op.call("stop", { agent: `agent:${agentId}` }),
			).toMatchObject({ result: "interrupted" });
			await until(async () => (await current())?.status === "idle");
			expect(await runCmd("/model")).toMatchObject({
				result: "unsupported",
				detail: expect.stringContaining("fixture-base, fixture-plan"),
			});
			if (mode === "load") {
				await sendImage();
				await until(() =>
					Boolean(bridge?.output().includes("Fixture image blocks []")),
				);
				await until(async () => (await control().modes(agentId)).canSwitch);
			}
			await selectPlan();
			if (mode === "load") {
				await until(async () => (await usage()).context?.used === 511);
				expect(
					(await readTx(agentId)).events
						.filter((e) => e.text.startsWith("Loaded plan revision"))
						.map((e) => e.text),
				).toEqual(["Loaded plan revision 200"]);
			} else {
				await until(async () => (await current())?.model === "fixture-plan");
			}
			await killAndWait();
		}

		for (const [mode, needle] of [
			["wrong-resume", "returned a different session ID"],
			["process-local-load", "cannot reopen them after restart"],
			["unsupported", "does not advertise ACP session resume or load"],
		] as const) {
			bridge = launch(sessionId, mode);
			expect(await bridge.exit).toBe(1);
			expect(bridge.output()).toContain(needle);
		}

		const imported = "fixture/provider-archive";
		const importedAgent = "antigravity:fixture%2Fprovider-archive";
		const importedPath = acpTranscriptPath("antigravity", imported);
		bridge = launch(imported, "provider-archive-mismatch");
		expect(await bridge.exit).toBe(1);
		expect(bridge.output()).toContain("returned a different session ID");
		await expect(readFile(importedPath)).rejects.toMatchObject({
			code: "ENOENT",
		});

		bridge = launch(imported, "provider-archive-load");
		await until(
			() => bridge?.output().includes(`ACP session ${imported}`) === true,
		);
		expect(bridge.output()).not.toContain("Provider archive answer");
		const savedChild = `${importedAgent}/sub:${createHash("sha256").update("image-child").digest("hex")}`;
		await until(async () =>
			(await daemon.service.subagents.list(importedAgent)).items.some(
				(r) => r.id === savedChild,
			),
		);
		await until(async () =>
			(await daemon.service.transcripts.page(savedChild)).events.some((e) =>
				e.text.includes("Provider history is partial"),
			),
		);
		const recChild = await daemon.service.transcripts.page(savedChild);
		await expectPdf(
			savedChild,
			recChild.events.flatMap((e) => e.documents ?? [])[0],
		);
		const savedDiagram = recChild.events.flatMap((e) => e.images ?? [])[0]!;
		expect(
			(
				await daemon.service.transcripts.image(savedChild, savedDiagram.id)
			).data.toString("base64"),
		).toBe(PNG_BASE64);

		const savedHistory = await readFile(importedPath, "utf8");
		const events = dedupe(acpTranscript.parse(savedHistory, newParseState()));
		expect(events).toHaveLength(461);
		expect(events.slice(2, 4)).toEqual([
			expect.objectContaining({ text: "Provider archive answer" }),
			expect.objectContaining({
				subtype: "compacted",
				compactionSummary: "Archive context",
			}),
		]);
		const savedPhoto = await imageMessage(importedAgent, "Saved photo");
		await expectPdf(importedAgent, savedPhoto.documents?.[0]);
		expect(
			(
				await daemon.service.transcripts.image(
					importedAgent,
					savedPhoto.images![0]!.id,
					USER,
				)
			).data.toString("base64"),
		).toBe(JPEG_BASE64);
		for (const absent of [
			JPEG_BASE64,
			"cHJpdmF0ZQ==",
			"QUJDQUJD",
			"Oversized history chunk",
			"Wrong archive data",
		])
			expect(savedHistory).not.toContain(absent);

		const competing = launch(imported, "provider-archive-resume");
		expect(await competing.exit).toBe(1);
		expect(competing.output()).not.toContain("Fixture received session/close");
		await killAndWait();
		bridge = launch(imported, "provider-archive-resume");
		await until(
			() => bridge?.output().includes(`ACP session ${imported}`) === true,
		);
		expect(await readFile(importedPath, "utf8")).toBe(savedHistory);
		await killAndWait();

		const capped = "fixture/provider-archive-cap";
		bridge = launch(capped, "provider-archive-cap");
		await until(
			() => bridge?.output().includes(`ACP session ${capped}`) === true,
		);
		const cappedHistory = await readFile(
			acpTranscriptPath("antigravity", capped),
			"utf8",
		);
		expect(Buffer.byteLength(cappedHistory)).toBeGreaterThan(15 * 1024 * 1024);
		expect(Buffer.byteLength(cappedHistory)).toBeLessThanOrEqual(
			16 * 1024 * 1024,
		);
		expect(
			JSON.parse(cappedHistory.trimEnd().split("\n").at(-1)!),
		).toMatchObject({
			kind: "system",
			text: expect.stringContaining("history is partial"),
		});
		await killAndWait();

		const configuredId = "antigravity:fixture%2Fconfigured";
		const settings = ["--model", "fixture-plan", "--effort", "high"];
		for (const [mode, args, needle] of [
			[
				"launch-settings-conflict",
				settings,
				"did not retain the requested launch model",
			],
			[
				"launch-settings",
				["--model", "unadvertised"],
				"Could not confirm launch model",
			],
		] as const) {
			bridge = launch(undefined, mode, [...args]);
			expect(await bridge.exit).toBe(1);
			expect(bridge.output()).toContain(needle);
			expect(
				daemon.service.sessions.extensionFor(configuredId),
			).toBeUndefined();
		}

		bridge = launch(undefined, "launch-settings-drift", settings);
		const driftId = "antigravity:fixture%2Fdrift";
		await until(
			() => bridge?.output().includes("ACP session fixture/drift") === true,
		);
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
		expect(bridge.output()).toContain(
			"did not retain the requested launch model",
		);
		await killAndWait();

		bridge = launch(undefined, "launch-settings", settings);
		await until(
			() =>
				bridge?.output().includes("ACP session fixture/configured") === true,
		);
		expect(daemon.service.registry.get(configuredId)?.model).toBe(
			"fixture-plan",
		);
		const first = await sendMsg("fixture-first-settings", {
			to: `agent:${configuredId}`,
		});
		await until(() =>
			Boolean(
				bridge
					?.output()
					.includes("First prompt used fixture-plan with high reasoning"),
			),
		);
		await until(
			() =>
				daemon.store.receipt(first.message.id, configuredId)?.state ===
				"delivered",
		);
		await killAndWait();
		await until(() => !daemon.service.sessions.extensionFor(configuredId));
		bridge = launch(undefined, "launch-settings", ["--model", "unadvertised"]);
		expect(await bridge.exit).toBe(1);
		expect(bridge.output()).toContain("Pulsar has already recorded");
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
					expect(pending()[0]).toMatchObject({
						tool: "Check fixture workspace",
						input: { arguments: { path: "fixture.txt" } },
					});
					const page = await transcript();
					expect(page.events).toEqual(
						expect.arrayContaining([
							expect.objectContaining({
								role: "user",
								text: "Scheduled fixture prompt",
							}),
							expect.objectContaining({
								role: "assistant",
								text: "Scheduled fixture reply",
							}),
						]),
					);
					expect(await op.call("stop", { agent: `agent:${id}` })).toMatchObject(
						{ result: "pending" },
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
				expect(
					daemon.service.registry.view(current()!).capabilities?.steer,
				).toBe(true);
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
				expect(current()?.status).toBe("busy");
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
				const page = await events();
				for (const m of ["fixture-initial", "fixture-urgent", "fixture-next"])
					expect(
						page.events.filter((e) => e.role === "peer" && e.text.includes(m)),
					).toHaveLength(1);
				expect(page.events.some((e) => e.text.includes("fixture-fyi"))).toBe(
					false,
				);
				expect(
					page.events.some((e) => e.text.includes("Urgent reply complete")),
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
				expect(
					daemon.service.registry.view(current()!).capabilities?.steer,
				).toBe(true);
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
