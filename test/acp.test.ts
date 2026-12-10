import { expect, setDefaultTimeout, test } from "bun:test";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { readdir, readFile, rename } from "node:fs/promises";
import { basename, delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Daemon } from "../src/daemon.ts";
import { cleanFedAgent } from "../src/federation/state.ts";
import { readAcpChildren } from "../src/harnesses/acp-child-index.ts";
import { AcpChildren } from "../src/harnesses/acp-children.ts";
import {
	acpTranscript,
	acpTranscriptPath,
} from "../src/harnesses/acp-transcript.ts";
import type { AttachmentUpload, InteractionAnswer } from "../src/http/wire.ts";
import { socketPathFor } from "../src/paths.ts";
import { SessionHistory } from "../src/service/session-history.ts";
import type { TranscriptPageResult } from "../src/service/transcripts.ts";
import { dedupe } from "../src/transcripts/tailer.ts";
import { newParseState } from "../src/transcripts/types.ts";
import type { PublicAgent } from "../src/types.ts";
import { JPEG_BASE64, PNG_BASE64 } from "./fixtures/acp-image-samples.ts";
import { SAMPLE_PDF } from "./fixtures/sample-pdf.ts";
import { until as baseUntil, operator, startDaemon } from "./helpers.ts";
import { SoftAuthenticator } from "./webauthn.ts";

setDefaultTimeout(120_000);
// Subprocess ACP bridges and daemon startup regularly exceed 2 s on loaded CI runners.
const until = (check: () => boolean | Promise<boolean>, ms = 10_000) =>
	baseUntil(check, ms);

test("ACP child attention survives metadata updates and clears on session recovery", async () => {
	const { daemon, cleanup } = await startDaemon();
	try {
		const root = "attention-root";
		const harness = "antigravity";
		mkdirSync(dirname(acpTranscriptPath(harness, root)), { recursive: true });
		const children = new AcpChildren(harness, root, () => {});
		const read = () => readAcpChildren(harness, root);
		const announce = (update: { state?: { state: string }; title?: string }) =>
			children.update(
				root,
				{ sessionUpdate: "subagent_update", sessionId: "child", ...update },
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
		const recovered = new AcpChildren(harness, root, () => {}, await read());
		recovered.persist();
		await recovered.flush();
		expect((await read())[0]).toMatchObject({
			state: "unknown",
			requiresAction: false,
		});
	} finally {
		await daemon.stop();
		cleanup();
	}
}, 15_000);

test("ACP child Stop observes only the addressed child's current run", async () => {
	const { daemon, cleanup } = await startDaemon();
	try {
		const root = "stop-root";
		mkdirSync(dirname(acpTranscriptPath("opencode", root)), {
			recursive: true,
		});
		const children = new AcpChildren("opencode", root, () => {});
		const state = (
			parent: string,
			id: string,
			state: string,
			stopReason?: string,
		) =>
			children.update(
				parent,
				{
					sessionUpdate: "subagent_update",
					sessionId: id,
					state: { state, stopReason },
					capabilities: { cancel: {} },
				},
				() => {},
			);
		state(root, "child", "running");
		state(root, "sibling", "running");
		const stop = children.cancel("child", async () => {});
		state(root, "sibling", "idle", "cancelled");
		state("sibling", "child", "idle", "cancelled");
		state(root, "child", "idle");
		state(root, "child", "running");
		const later = children.cancel("child", async () => {});
		state(root, "child", "idle", "cancelled");
		expect(await stop).toBe("pending");
		expect(await later).toBe("interrupted");
		await children.flush();
	} finally {
		await daemon.stop();
		cleanup();
	}
});

test("managed ACP sends prompts, renders transcript, binds MCP tools, denies permission, stops, and resumes", async () => {
	let answerable = false;
	const env = await startDaemon({
		approvals: { answerable: () => answerable },
	});
	let daemon = env.daemon;
	let op = await operator();
	const agy = join(env.home, "agy");
	const workspace = join(env.home, "project");
	const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
	const fixture = fileURLToPath(
		new URL("./fixtures/acp-agent.ts", import.meta.url),
	);
	writeFileSync(
		agy,
		`#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`,
	);
	chmodSync(agy, 0o700);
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
	let bridge: ReturnType<typeof launch> | undefined;
	const bridges = new Set<ReturnType<typeof launch>>();

	function launch(
		resume?: string,
		mode?: string,
		settings: string[] = [],
		cwd = workspace,
	) {
		const child = spawn(
			process.execPath,
			[
				cli,
				"acp",
				"antigravity",
				...(resume ? ["--resume", resume] : []),
				...settings,
			],
			{
				cwd,
				env: {
					...process.env,
					HOME: env.home,
					PATH: `${env.home}${delimiter}${process.env.PATH}`,
					ACP_FIXTURE_MODE: mode,
				},
				stdio: ["pipe", "pipe", "pipe"],
			},
		);
		let output = "";
		child.stdout.on("data", (chunk) => {
			output += String(chunk);
		});
		child.stderr.on("data", (chunk) => {
			output += String(chunk);
		});
		const exit = new Promise<number | null>((done) =>
			child.once("close", done),
		);
		const entry = { child, exit, output: () => output };
		bridges.add(entry);
		void exit.then(() => bridges.delete(entry));
		return entry;
	}

	const sessionId = "fixture/acp";
	const agentId = "antigravity:fixture%2Facp";
	const current = async () => {
		const agents = await op.call<PublicAgent[]>("list");
		return agents.find((agent) => agent.id === agentId);
	};
	const session = async () => {
		await until(
			() => Boolean(bridge?.output().includes(`ACP session ${sessionId}`)),
			4000,
		);
		expect((await current())?.reach).toBe("push");
		expect((await current())?.model).toBe("fixture-base");
	};
	const prompt = (body: string) =>
		op.call("send", { to: `agent:${agentId}`, body });
	const user = {
		kind: "human",
		login: "test@example.com",
		node: "fixture",
		verified: true,
	} as const;
	const changeMode = (mode: string) =>
		daemon.service.acting.run(
			user,
			"agents.mode",
			{ agent: agentId },
			{ mode },
		);
	const runCommand = (line: string) =>
		daemon.service.acting.run(
			user,
			"agents.command",
			{ agent: agentId },
			{ line },
		);
	const control = () => daemon.service.controls;
	async function imageMessage(agent: string, text: string) {
		let cursor: string | null = null;
		do {
			const page: TranscriptPageResult = await op.call("transcript.read", {
				agent,
				cursor,
			});
			const found = page.events.find(
				(event) => event.text.includes(text) && event.images?.length,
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
		const served = await daemon.service.transcripts.image(agent, doc!.id, user);
		expect(served.mediaType).toBe("application/pdf");
		expect(served.data.equals(Buffer.from(SAMPLE_PDF))).toBe(true);
	}

	async function selectPlan() {
		// The transcript can show the last image before its ACP prompt resolves.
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
		expect(await control().modes(agentId)).toMatchObject({
			current: "plan-v2",
		});
	}

	try {
		bridge = launch(undefined, "invalid-id");
		expect(await bridge.exit).toBe(1);
		expect(bridge.output()).toContain("ACP returned an invalid session ID");

		// A join listener sees the registered extension before the bridge receives
		// its hello response. These frames arrive before archive/identity setup ends.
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
		const unsubscribe = daemon.service.events.on(
			"agent",
			({ action, agent }) => {
				if (
					action === "join" &&
					agent.id === agentId &&
					daemon.service.sessions.extensionFor(agentId)
				)
					earlyControls ??= queryAtJoin();
			},
		);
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
		bridge = starts.find((entry) => entry !== rejected)!;
		await session();
		unsubscribe();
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
		const duplicate = launch(undefined, "collision-watch");
		expect(await duplicate.exit).toBe(1);
		expect(duplicate.output()).toContain("is live in another process");
		expect(duplicate.output()).not.toContain("Fixture received session/close");
		expect((await current())?.capabilities?.steer).toBe(true);
		await until(async () => (await current())?.status === "idle");
		const sendIdle = (body: string, priority: "normal" | "fyi") =>
			op.call<{
				message: { id: string };
				receipts: { state: string; via: string | null }[];
			}>("send", { to: `agent:${agentId}`, body, priority });
		const fyi = await sendIdle("fixture-fyi-idle", "fyi");
		expect(fyi.receipts).toMatchObject([{ state: "queued", via: null }]);
		// Even a push dispatched by an older daemon must not turn an FYI into a prompt.
		daemon.service.sessions.extensionFor(agentId)?.emit("push", {
			message: { id: fyi.message.id, priority: "fyi" },
			text: "fixture-fyi-idle",
		});
		const normal = await sendIdle("fixture-idle-wake", "normal");
		expect(normal.receipts).toMatchObject([
			{ state: "sent", via: "extension" },
		]);
		await until(
			() =>
				daemon.store.receipt(normal.message.id, agentId)?.state === "delivered",
		);
		const idleTranscript = await daemon.service.transcripts.page(agentId, null);
		expect(
			idleTranscript.events.some((event) =>
				event.text.includes("fixture-idle-wake"),
			),
		).toBe(true);
		expect(
			idleTranscript.events.some((event) =>
				event.text.includes("fixture-fyi-idle"),
			),
		).toBe(false);
		expect(daemon.store.receipt(fyi.message.id, agentId)?.state).toBe("queued");
		await until(async () => (await current())?.status === "idle");
		await until(async () => (await current())?.capabilities?.skills === true);
		const caps = {
			surface: "managed-acp",
			modes: true,
			commands: true,
			resume: true,
			approvals: true,
			skills: true,
			questions: true,
			attachments: true,
			usage: false,
		};
		expect((await current())?.capabilities).toMatchObject(caps);
		expect(
			cleanFedAgent({
				id: agentId,
				name: "fixture",
				harness: "antigravity",
				capabilities: caps,
			})?.capabilities,
		).toMatchObject(caps);
		expect(
			cleanFedAgent({ id: agentId, name: "fixture", harness: "antigravity" })
				?.capabilities,
		).toBeUndefined();
		const previousRevision = (await current())?.capabilities?.controlsRevision;
		expect(previousRevision).toMatch(/^[a-f0-9]{16}$/);
		await selectPlan();
		await until(async () => {
			const next = (await current())?.capabilities?.controlsRevision;
			return !!next && next !== previousRevision;
		});
		const commands = await control().commands(agentId);
		expect(
			commands.commands.every((entry) => !Object.hasOwn(entry, "path")),
		).toBe(true);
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
				expect.objectContaining({
					name: "fixture-command",
					source: "agent",
					args: "details",
				}),
				expect.objectContaining({
					name: "fixture-local-skill",
					source: "project",
					skill: true,
				}),
				expect.objectContaining({
					name: "skill:fixture-command",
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

		expect(await runCommand("/model fixture-plan")).toMatchObject({
			result: "ok",
			via: "acp",
		});
		await until(async () => (await current())?.model === "fixture-plan");
		const effort = () =>
			control()
				.commands(agentId)
				.then((catalog) =>
					catalog.commands.find(({ name }) => name === "effort"),
				);
		expect(await effort()).toMatchObject({
			argumentChoices: [
				{ value: "low", label: "Low" },
				{ value: "high", label: "High" },
			],
			currentArgument: "low",
			description: expect.stringContaining("Current: Low"),
		});
		expect(await runCommand("/effort high")).toMatchObject({
			result: "ok",
			via: "acp",
		});
		expect(await effort()).toMatchObject({
			description: expect.stringContaining("Current: High"),
		});
		expect((await current())?.model).toBe("fixture-plan");
		expect((await control().modes(agentId)).current).toBe("plan-v2");
		const collaboration = async () =>
			(await control().commands(agentId)).commands.find(
				({ name }) => name === "collaboration",
			);
		expect(await collaboration()).toMatchObject({
			currentArgument: "default",
			argumentChoices: [
				{ value: "default", label: "Default" },
				{ value: "plan", label: "Plan" },
			],
		});
		expect(await runCommand("/collaboration missing")).toMatchObject({
			result: "unsupported",
		});
		expect(await runCommand("/collaboration plan")).toMatchObject({
			result: "ok",
			via: "acp",
		});
		expect(await collaboration()).toMatchObject({ currentArgument: "plan" });
		expect((await control().modes(agentId)).current).toBe("plan-v2");
		expect(await runCommand("/collaboration default")).toMatchObject({
			result: "ok",
		});
		expect(await collaboration()).toMatchObject({ currentArgument: "default" });
		expect(await runCommand("/effort status")).toMatchObject({ result: "ok" });
		await until(
			async () =>
				(await current())?.status === "idle" &&
				Boolean(
					bridge
						?.output()
						.includes("Fixture native effort command called: high"),
				),
		);
		expect(await runCommand("/effort low")).toMatchObject({ result: "ok" });
		await prompt("/model fixture-base");
		await until(
			async () =>
				(await current())?.status === "idle" &&
				Boolean(
					bridge
						?.output()
						.includes("Fixture received model syntax as prompt text"),
				),
		);
		expect((await current())?.model).toBe("fixture-plan");
		expect(await runCommand("/model wrong-model")).toMatchObject({
			result: "unsupported",
			detail: expect.stringContaining("fixture-base, fixture-plan"),
		});
		expect((await current())?.model).toBe("fixture-plan");
		expect(await runCommand("/model")).toMatchObject({
			result: "ok",
			via: "acp",
		});
		await until(
			async () =>
				(await current())?.status === "idle" &&
				Boolean(
					bridge?.output().includes("Fixture native model command called"),
				),
		);

		expect(await runCommand("/unknown")).toMatchObject({
			result: "unsupported",
			via: "acp",
		});
		expect(await runCommand("/fixture-command")).toMatchObject({
			result: "ok",
			via: "acp",
		});
		await until(
			async () =>
				(await current())?.status === "idle" &&
				Boolean(bridge?.output().includes("Fixture command called")),
		);
		expect(await runCommand("/fixture-local-skill on test")).toMatchObject({
			result: "ok",
			via: "acp",
		});
		await until(() =>
			Boolean(
				bridge?.output().includes("Fixture read installed skill: on test"),
			),
		);
		await until(async () => (await current())?.status === "idle");
		writeFileSync(
			join(workspace, ".agents", "skills.json"),
			JSON.stringify({ exclude: ["fixture-local-skill"] }),
		);
		expect(await runCommand("/fixture-local-skill now disabled")).toMatchObject(
			{
				result: "unsupported",
				via: "acp",
			},
		);
		expect(
			(await control().commands(agentId)).commands.some(
				(command) => command.name === "fixture-local-skill",
			),
		).toBe(false);
		expect(await runCommand("/skill:fixture-native-skill")).toMatchObject({
			result: "ok",
			via: "acp",
		});
		await until(() =>
			Boolean(
				bridge?.output().includes("Fixture received native skill syntax"),
			),
		);
		await until(async () => (await current())?.status === "idle");
		writeFileSync(
			join(workspace, ".agents", "skills.json"),
			JSON.stringify({
				exclude: ["fixture-local-skill", "fixture-native-skill"],
			}),
		);
		expect(
			await runCommand("/skill:fixture-native-skill now disabled"),
		).toMatchObject({
			result: "unsupported",
			via: "acp",
		});

		const uploaded = "Fixture attachment contents";
		const bytes = Buffer.from(uploaded);
		const upload = (await daemon.service.acting.run(
			user,
			"attachments.upload",
			{ agent: agentId },
			{
				nonce: "fixture-attachment-001",
				files: [
					{
						name: "fixture.txt",
						type: "text/plain",
						size: bytes.length,
						sha256: createHash("sha256").update(bytes).digest("hex"),
					},
				],
			},
		)) as AttachmentUpload;
		const attachment = await daemon.service.attachments.write(
			user.login,
			agentId,
			upload.upload,
			0,
			0,
			bytes,
		);
		expect(attachment.file?.name).toBe("fixture.txt");
		await prompt(
			`Read the uploaded file\nAttached: ${attachment.file!.path} (text/plain, ${bytes.length} B)`,
		);
		await until(() => Boolean(bridge?.output().includes(uploaded)));
		const imageBytes = Buffer.from(PNG_BASE64, "base64");
		const imageUpload = (await daemon.service.acting.run(
			user,
			"attachments.upload",
			{ agent: agentId },
			{
				nonce: "fixture-image-0001",
				files: [
					{
						name: "pixel.png",
						size: imageBytes.length,
						type: "image/png",
						sha256: createHash("sha256").update(imageBytes).digest("hex"),
					},
				],
			},
		)) as AttachmentUpload;
		const savedImage = (
			await daemon.service.attachments.write(
				user.login,
				agentId,
				imageUpload.upload,
				0,
				0,
				imageBytes,
			)
		).file!;
		const sendImage = () =>
			daemon.service.app.send(user, {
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
					user,
				)
			).data,
		).toEqual(imageBytes);
		await prompt("fixture-return-preview");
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
		for (const [n, expected] of [PNG_BASE64, JPEG_BASE64].entries()) {
			const item = preview.images![n]!;
			expect(item.url).toContain("/transcript/images/");
			expect(
				(
					await daemon.service.transcripts.image(agentId, item.id, user)
				).data.toString("base64"),
			).toBe(expected);
		}
		expect(
			await readFile(acpTranscriptPath("antigravity", sessionId), "utf8"),
		).not.toContain(PNG_BASE64);
		await prompt("fixture-ready");
		await until(() => Boolean(bridge?.output().includes("Fixture ready")));
		const usage = () =>
			daemon.service.agentUsage(agentId, { kind: "terminal" });
		await until(async () => (await usage()).context?.used === 120);
		expect(await usage()).toMatchObject({
			context: { used: 120, window: 4096 },
			cost: 0.003,
		});
		await until(async () => (await current())?.capabilities?.usage === true);
		const cancelled = await op.call<{ message: { id: string } }>("send", {
			to: `agent:${agentId}`,
			body: "fixture-unobserved-cancel",
		});
		const cancelledReceipt = () =>
			daemon.service.store.receipt(cancelled.message.id, agentId);
		await until(() => cancelledReceipt()?.state === "unknown");
		expect(cancelledReceipt()?.detail).toContain("before confirming delivery");
		expect(
			(await daemon.service.transcripts.page(agentId)).events.some(
				(event) => event.text === "fixture-unobserved-cancel",
			),
		).toBe(false);
		await prompt("fixture-tools");
		await until(() => Boolean(bridge?.output().includes(agentId)));
		await prompt("fixture-permission");
		await until(() => Boolean(bridge?.output().includes("Permission deny")));
		expect((await current())?.capabilities?.questions).toBe(true);
		answerable = true;
		const origin = "http://localhost:4100";
		const rp = { rpId: "localhost", origins: [origin] };
		const authenticator = new SoftAuthenticator({ origin, rpId: rp.rpId });
		const approvals = daemon.service.approvals;
		const registration = await approvals.passkeys.registrationOptions(
			user.login,
			rp,
			{ label: "Fixture" },
		);
		await approvals.passkeys.verifyRegistration(
			user.login,
			rp,
			authenticator.register(registration),
		);
		const pending = () => approvals.pendingFor(agentId)[0];
		await prompt("fixture-permission-id");
		await until(() => pending()?.kind === "permission");
		expect(pending()?.input).toMatchObject({
			arguments: { command: "fixture-only" },
		});
		const bufferedId = pending()!.requestId;
		const denied = (await approvals.options(user, rp, bufferedId, "deny")) as {
			options: { challenge: string };
		};
		await approvals.decide(user, rp, bufferedId, {
			decision: "deny",
			assertion: authenticator.assert(denied.options),
		});
		await until(() => !pending());
		await prompt("fixture-permission-diff");
		await until(() => pending()?.kind === "permission");
		const diffRequest = pending()!;
		expect(diffRequest.input).toMatchObject({
			arguments: {
				changes: [
					{ path: "fixture.txt", oldText: null, newText: "approved content" },
				],
			},
		});
		const diffOptions = (await approvals.options(
			user,
			rp,
			diffRequest.requestId,
			"allow-once",
		)) as { options: { challenge: string } };
		expect(
			(
				await approvals.decide(user, rp, diffRequest.requestId, {
					decision: "allow-once",
					assertion: authenticator.assert(diffOptions.options),
				})
			).won,
		).toBe(true);
		await until(() => Boolean(bridge?.output().includes("Permission allow")));
		await prompt("fixture-permission-always");
		await until(() => pending()?.kind === "permission");
		const alwaysReq = pending()!;
		expect(alwaysReq.sessionRules).toEqual(["Always allow in session"]);
		const alwaysOptions = (await approvals.options(
			user,
			rp,
			alwaysReq.requestId,
			"allow-session",
		)) as { options: { challenge: string } };
		expect(
			(
				await approvals.decide(user, rp, alwaysReq.requestId, {
					decision: "allow-session",
					assertion: authenticator.assert(alwaysOptions.options),
				})
			).won,
		).toBe(true);
		await until(() =>
			Boolean(bridge?.output().includes("Permission allow-session")),
		);
		const answerQuestion = async (answer: InteractionAnswer) => {
			await until(() => pending()?.kind === "question");
			const requestId = pending()!.requestId;
			const options = (await approvals.options(user, rp, requestId, "answer", {
				answer,
			})) as { options: { challenge: string } };
			const result = await approvals.decide(user, rp, requestId, {
				decision: "answer",
				answer,
				assertion: authenticator.assert(options.options),
			});
			expect(result.won).toBe(true);
		};
		await prompt("fixture-legacy-question");
		await answerQuestion({
			kind: "question",
			answers: { choice: ["Preview"] },
		});
		await until(() =>
			Boolean(bridge?.output().includes("Question selected b")),
		);
		await prompt("fixture-form-question");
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
		await prompt("fixture-form-question");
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
			await prompt(`fixture-stop-behavior-${behavior}`);
			await until(() =>
				Boolean(bridge?.output().includes(`Prepared Stop test ${behavior}`)),
			);
			const results = await Promise.all([
				op.call("stop", { agent: `agent:${agentId}` }),
				op.call("stop", { agent: `agent:${agentId}` }),
			]);
			for (const result of results)
				expect(result).toMatchObject({ result: expected });
			expect(
				bridge?.output().split(`Fixture cancel received ${behavior}`),
			).toHaveLength(2);
			if (expected === "pending")
				expect((await current())?.status).toBe("busy");
			await until(async () => (await current())?.status === "idle");
		}
		await prompt("fixture-detached");
		await until(
			async () =>
				pending()?.kind === "question" && (await current())?.status === "busy",
		);
		expect(await control().modes(agentId)).toMatchObject({ canSwitch: false });
		const behindDetached = await op.call<{ message: { id: string } }>("send", {
			to: `agent:${agentId}`,
			body: "fixture-normal-while-busy-detached",
			priority: "normal",
		});
		const detachedFollower = () =>
			daemon.store.receipt(behindDetached.message.id, agentId);
		expect(detachedFollower()?.state).toBe("queued");
		await answerQuestion({ kind: "question", answers: { choice: ["Yes"] } });
		await until(
			async () =>
				(await current())?.status === "idle" &&
				Boolean(bridge?.output().includes("Detached says hello.")),
		);
		await until(() => detachedFollower()?.state === "delivered");
		const detached = await op.call<TranscriptPageResult>("transcript.read", {
			agent: agentId,
		});
		expect(detached.events).toContainEqual(
			expect.objectContaining({
				kind: "tool_result",
				text: "Buffered background result",
				tool: expect.objectContaining({ name: "Background watcher" }),
			}),
		);
		expect(detached.events).toContainEqual(
			expect.objectContaining({
				role: "assistant",
				text: "Detached says hello.",
			}),
		);
		expect(
			detached.events.some((event) =>
				event.text.includes("Foreign detached content"),
			),
		).toBe(false);
		await prompt("fixture-detached-request-only");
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
		const providerAgent = daemon.service.registry.find(agentId)!;
		daemon.service.registry.setIdentity(providerAgent, { name: "my-agent" });
		const notices: string[] = [];
		const stopNotices = daemon.service.events.on("sessionNotice", (notice) =>
			notices.push(notice.title),
		);
		await prompt("fixture-child");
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
		expect(
			daemon.service.registry.resolveTargets("Updated conversation title", {
				...providerAgent,
				id: "sender",
			}),
		).toEqual([]);
		expect(childAgent.conversationTitle).toBe("Child subject");
		expect(childAgent.model).toBe("fixture-plan");
		expect(grandchild.model).toBeUndefined();
		const archived = new SessionHistory(daemon.service.store, "fixture");
		archived.remember(daemon.service.registry.find(agentId)!);
		expect(archived.get(agentId)).toMatchObject({
			name: "my-agent",
			meta: { acpTitle: "Updated conversation title" },
		});
		expect(
			archived.search("Updated conversation title", []).map((r) => r.id),
		).toContain(agentId);
		const lifecycle = await op.call<TranscriptPageResult>("transcript.read", {
			agent: agentId,
		});
		expect(
			lifecycle.events.filter((e) => e.subtype === "compacted"),
		).toHaveLength(1);
		expect(lifecycle.events.map((e) => e.text)).not.toContain(
			"Temporary provider warning",
		);
		expect(grandchild.parentSubId).toBe(childAgent.id);
		expect(childAgent.cwd?.endsWith("/child-worktree")).toBe(true);
		expect(grandchild.cwd).toBe(childAgent.cwd);
		expect(childAgent.messaging.mode).toBe("parent");
		expect(childAgent.canStop).toBe(true);
		expect(childAgent).toMatchObject({ state: "running", needsYou: true });
		expect(grandchild.canStop).toBe(false);
		const grandchildHistory = () =>
			op.call<TranscriptPageResult>("transcript.read", {
				agent: grandchild.id,
			});
		await until(async () =>
			(await grandchildHistory()).events.some(
				(e) => e.text === "Unlinked task",
			),
		);
		expect(
			(await grandchildHistory()).events.map(({ text }) => text),
		).not.toContain("Wrong transcript");
		expect((await current())?.capabilities?.subagents).toBe(true);
		const childHistory = () =>
			op.call<TranscriptPageResult>("transcript.read", {
				agent: childAgent.id,
			});
		// Child text is streamed and persisted independently of registry updates.
		await until(async () =>
			(await childHistory()).events.some((e) => e.text === "Exact child reply"),
		);
		const childPage = await childHistory();
		const drawing = childPage.events.find(
			(e) => e.role === "assistant" && e.images?.length,
		)?.images?.[0];
		expect(drawing?.mediaType).toBe("image/png");
		const picture = await daemon.service.transcripts.image(
			childAgent.id,
			drawing!.id,
		);
		expect(picture.data.toString("base64")).toBe(PNG_BASE64);
		await expect(
			daemon.service.transcripts.image(grandchild.id, drawing!.id),
		).rejects.toMatchObject({ code: "not_found" });
		const rootPlans = lifecycle.events.filter((event) => event.checklist);
		const childPlans = childPage.events.filter((event) => event.checklist);
		expect(rootPlans.map((event) => event.checklist)).toEqual([
			[{ text: "Root step", priority: "high", status: "done" }],
		]);
		expect(childPlans.map((event) => event.checklist)).toEqual([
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
			approvals.pendingFor(childAgent.id).find((card) => card.tool === tool);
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
			childApproval("Fixture child cancellable permission")?.input,
		).toMatchObject({
			arguments: { operation: "exact-child" },
		});
		const childRequestId = childApproval("Fixture child permission")!.requestId;
		const allow = (await approvals.options(
			user,
			rp,
			childRequestId,
			"allow-once",
			{},
		)) as { options: { challenge: string } };
		expect(
			await approvals.decide(user, rp, childRequestId, {
				decision: "allow-once",
				assertion: authenticator.assert(allow.options),
			}),
		).toMatchObject({ won: true, approval: { agentId: childAgent.id } });
		await until(
			() =>
				Boolean(
					bridge?.output().includes("Fixture permission 991 child-allow"),
				) &&
				Boolean(
					bridge?.output().includes("Fixture permission 994 cancelled"),
				) &&
				Boolean(bridge?.output().includes("Fixture permission 995 child-deny")),
		);
		expect(
			await op.call("stop", { agent: `agent:${grandchild.id}` }),
		).toMatchObject({
			result: "unsupported",
		});
		const childWait = op.call("wait", {
			for: `idle:agent:${childAgent.id}`,
			timeoutSeconds: 8,
		});
		await until(() => daemon.service.waiters.size > 0);
		expect(
			await op.call("stop", { agent: `agent:${childAgent.id}` }),
		).toMatchObject({
			result: "interrupted",
		});
		await until(
			async () =>
				(await children()).items.find(({ id }) => id === childAgent.id)
					?.canStop === false &&
				!childApproval("Fixture child cancellable permission") &&
				Boolean(bridge?.output().includes("Fixture permission 992 cancelled")),
		);
		await until(
			async () =>
				!(await children()).items.find((row) => row.id === childAgent.id)
					?.needsYou,
		);
		expect(await childWait).toMatchObject({
			event: "idle",
			agent: { id: childAgent.id },
		});
		expect((await current())?.status).toBe("busy");
		const nestedRequest = approvals.pendingFor(grandchild.id)[0]!;
		expect(nestedRequest).toMatchObject({
			kind: "question",
			agentId: grandchild.id,
		});
		const nestedAnswer = {
			kind: "question",
			answers: { value: ["Grandchild answer"] },
		};
		const nestedProof = (await approvals.options(
			user,
			rp,
			nestedRequest.requestId,
			"answer",
			{ answer: nestedAnswer },
		)) as { options: { challenge: string } };
		expect(
			await approvals.decide(user, rp, nestedRequest.requestId, {
				decision: "answer",
				answer: nestedAnswer,
				assertion: authenticator.assert(nestedProof.options),
			}),
		).toMatchObject({ won: true });
		await until(() =>
			Boolean(
				bridge?.output().includes("Fixture grandchild got Grandchild answer"),
			),
		);
		expect((await current())?.status).toBe("busy");
		expect(await op.call("stop", { agent: `agent:${agentId}` })).toMatchObject({
			result: "interrupted",
		});
		await until(async () => (await current())?.status === "idle");
		answerable = false;
		const held = await op.call<{ message: { id: string } }>("send", {
			to: `agent:${agentId}`,
			body: "fixture-hold",
			expectReply: true,
		});
		await until(
			async () =>
				(await current())?.status === "busy" &&
				Boolean(bridge?.output().includes("Holding")),
		);
		const urgent = (body: string) =>
			op.call<{ message: { id: string } }>("send", {
				to: `agent:${agentId}`,
				body,
				priority: "urgent",
			});
		const steered = await daemon.service.app.send(user, {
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
		expect((await current())?.status).toBe("busy");
		const steeredPhoto = await imageMessage(agentId, "fixture-steer");
		expect(steeredPhoto.images?.[0]?.mediaType).toBe("image/png");
		const unconfirmed = await urgent("fixture-unconfirmed");
		await until(
			() =>
				daemon.store.receipt(unconfirmed.message.id, agentId)?.state ===
				"unknown",
		);
		expect(daemon.store.receipt(unconfirmed.message.id, agentId)?.detail).toBe(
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
		expect(await runCommand("/model missing")).toMatchObject({
			result: "unsupported",
			detail: expect.stringContaining("fixture-base, fixture-plan"),
		});
		expect(await runCommand("/model fixture-base")).toMatchObject({
			result: "busy",
			via: "acp",
		});
		expect((await current())?.model).toBe("fixture-plan");
		// Replaying a queued receipt after restart must not start a second turn.
		const sent = daemon.store.receipt(held.message.id, agentId)!;
		daemon.store.setReceipt({ ...sent, state: "queued" });
		const heldAcrossReconnect = await op.call<{ message: { id: string } }>(
			"send",
			{
				to: `agent:${agentId}`,
				body: "fixture-normal-while-busy-restart",
			},
		);
		const queuedAcrossReconnect = () =>
			daemon.store.receipt(heldAcrossReconnect.message.id, agentId);
		expect(queuedAcrossReconnect()).toMatchObject({
			state: "queued",
			via: "pulsar-next-turn",
		});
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
		expect(queuedAcrossReconnect()).toMatchObject({
			state: "queued",
			via: "pulsar-next-turn",
		});
		expect(await op.call("stop", { agent: `agent:${agentId}` })).toMatchObject({
			result: "interrupted",
		});
		await until(
			() =>
				daemon.store.receipt(held.message.id, agentId)?.state === "delivered",
		);
		await until(() => queuedAcrossReconnect()?.state === "delivered");
		expect(bridge.output().match(/Holding/g)?.length).toBe(1);
		await prompt("fixture-hold");
		await until(() => (bridge?.output().match(/Holding/g)?.length ?? 0) === 2);
		const normalBehindTurn = await op.call<{ message: { id: string } }>(
			"send",
			{
				to: `agent:${agentId}`,
				body: "fixture-normal-while-busy",
				priority: "normal",
			},
		);
		const secondNormal = await op.call<{ message: { id: string } }>("send", {
			to: `agent:${agentId}`,
			body: "fixture-normal-while-busy-second",
			priority: "normal",
		});
		expect(
			daemon.store.receipt(normalBehindTurn.message.id, agentId)?.state,
		).not.toBe("delivered");
		const fallback = await urgent("fixture-next-turn");
		await until(
			() =>
				daemon.store.receipt(fallback.message.id, agentId)?.state ===
					"delivered" && Boolean(bridge?.output().includes("Queued turn ran")),
		);
		expect(bridge.output().match(/Queued turn ran/g)?.length).toBe(1);
		await until(
			() =>
				daemon.store.receipt(normalBehindTurn.message.id, agentId)?.state ===
					"delivered" &&
				Boolean(bridge?.output().includes("Normal turn ran separately")),
		);
		await until(
			() =>
				daemon.store.receipt(secondNormal.message.id, agentId)?.state ===
				"delivered",
		);
		await prompt("fixture-tools");
		await until(() => (bridge?.output().split(agentId).length ?? 0) >= 3);
		await until(async () => (await current())?.status === "idle");
		for (const body of [
			"fixture-uncertain-prompt",
			"fixture-uncertain-prompt-custom-error",
		]) {
			const uncertainPrompt = await op.call<{ message: { id: string } }>(
				"send",
				{
					to: `agent:${agentId}`,
					body,
					expectReply: true,
				},
			);
			await until(
				() =>
					daemon.store.receipt(uncertainPrompt.message.id, agentId)?.state ===
					"unknown",
			);
			expect(
				daemon.store.receipt(uncertainPrompt.message.id, agentId)?.detail,
			).toMatch(/^Delivery unknown: .*Fixture lost the result/);
		}
		await prompt("fixture-rejected");
		await until(() =>
			Boolean(bridge?.output().includes("Fixture prompt rejected")),
		);
		bridge.child.stdin?.write(
			`${"x".repeat(257 * 1024)}\nlocal terminal prompt\n`,
		);
		await until(
			() => (bridge?.output().match(/Fixture ready/g)?.length ?? 0) === 2,
		);
		const history = await op.call<TranscriptPageResult>("transcript.read", {
			agent: agentId,
		});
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
		]) {
			expect(
				history.events.filter((event) => event.text === body),
			).toHaveLength(1);
		}
		expect(
			history.events.some((event) => event.text === "fixture-unconfirmed"),
		).toBe(false);
		expect(bridge.output()).toContain("ACP prompt exceeds the size limit");
		expect(
			history.events.some((event) => event.text === "fixture-rejected"),
		).toBe(false);
		expect(history.events.map((event) => event.text)).toContain(
			"Fixture ready",
		);
		expect(history.events.map((event) => event.text)).toContain(
			"local terminal prompt",
		);
		expect(
			history.events.some((event) => event.subtype === "interrupted"),
		).toBe(true);
		await prompt("fixture-long-result");
		await until(
			async () =>
				(await current())?.status === "idle" &&
				bridge!.output().includes("end-of-reply"),
		);
		const extended = await op.call<TranscriptPageResult>("transcript.read", {
			agent: agentId,
		});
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
		expect(
			(
				await daemon.service.transcripts.image(
					agentId,
					toolPhoto!.images![0]!.id,
					user,
				)
			).data.toString("base64"),
		).toBe(PNG_BASE64);
		bridge.child.kill("SIGTERM");
		expect(await bridge.exit).toBe(process.platform === "win32" ? null : 0);
		await until(async () => (await current())?.status !== "idle");

		const archive = join(env.home, "acp");
		const snapshot = async () => {
			const files = (
				await readdir(archive, { recursive: true, withFileTypes: true })
			)
				.filter((entry) => entry.isFile())
				.map((entry) => join(entry.parentPath, entry.name))
				.sort();
			return Promise.all(
				files.map(
					async (file) =>
						[
							file,
							createHash("sha256")
								.update(await readFile(file))
								.digest("hex"),
						] as const,
				),
			);
		};
		const original = await snapshot();
		expect(original.some(([name]) => name.endsWith(".usage.json"))).toBe(true);
		expect(original.some(([name]) => name.endsWith(".children.json"))).toBe(
			true,
		);
		const anotherWorkspace = join(env.home, "another-project");
		mkdirSync(anotherWorkspace);
		for (const cwd of [workspace, anotherWorkspace]) {
			bridge = launch(undefined, undefined, [], cwd);
			expect(await bridge.exit).toBe(1);
			expect(bridge.output()).toContain("Pulsar has already recorded");
			expect(bridge.output()).toContain("--resume");
			expect(await snapshot()).toEqual(original);
			expect((await current())?.status).not.toBe("idle");
		}
		const rootTranscript = acpTranscriptPath("antigravity", sessionId);
		const backup = join(env.home, "saved-transcript");
		await rename(rootTranscript, backup);
		try {
			const sidecars = await snapshot();
			bridge = launch();
			expect(await bridge.exit).toBe(1);
			expect(bridge.output()).toContain("Pulsar has already recorded");
			expect(await snapshot()).toEqual(sidecars);
		} finally {
			await rename(backup, rootTranscript);
		}

		for (const mode of ["resume", "load"]) {
			bridge = launch(sessionId, mode);
			await session();
			expect((await current())?.sessionId).toBe(sessionId);
			expect((await current())?.capabilities?.steer).toBe(false);
			await until(() => Boolean(bridge?.output().includes("Holding")));
			expect(bridge.output().match(/Holding/g)?.length).toBe(1);
			expect(
				await op.call("stop", { agent: `agent:${agentId}` }),
			).toMatchObject({
				result: "interrupted",
			});
			await until(async () => (await current())?.status === "idle");
			expect(await runCommand("/model")).toMatchObject({
				result: "unsupported",
				detail: expect.stringContaining("fixture-base, fixture-plan"),
			});
			expect(await runCommand("/effort missing")).toMatchObject({
				result: "unsupported",
				detail: expect.stringContaining("low, high"),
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
				expect((await current())?.conversationTitle).toBe(
					"Early conversation title",
				);
				await until(async () => (await usage()).context?.used === 511);
				const loaded = await op.call<TranscriptPageResult>("transcript.read", {
					agent: agentId,
				});
				expect(
					loaded.events
						.filter((event) => event.text.startsWith("Loaded plan revision"))
						.map((event) => event.text),
				).toEqual(["Loaded plan revision 200"]);
			}
			if (mode === "resume") {
				await until(async () => (await current())?.model === "fixture-plan");
				expect((await daemon.service.agentUsage(agentId, user)).model).toBe(
					"fixture-plan",
				);
			}
			bridge.child.kill("SIGTERM");
			expect(await bridge.exit).toBe(process.platform === "win32" ? null : 0);
		}

		for (const mode of ["wrong-resume", "wrong-load"]) {
			bridge = launch(sessionId, mode);
			expect(await bridge.exit).toBe(1);
			expect(bridge.output()).toContain("returned a different session ID");
		}
		bridge = launch(sessionId, "process-local-load");
		expect(await bridge.exit).toBe(1);
		expect(bridge.output()).toContain("cannot reopen them after restart");
		bridge = launch(sessionId, "unsupported");
		expect(await bridge.exit).toBe(1);
		expect(bridge.output()).toContain(
			"does not advertise ACP session resume or load",
		);

		const imported = "fixture/provider-archive";
		const importedAgent = "antigravity:fixture%2Fprovider-archive";
		const importedPath = acpTranscriptPath("antigravity", imported);
		bridge = launch(imported, "provider-archive-mismatch");
		expect(await bridge.exit).toBe(1);
		expect(bridge.output()).toContain("returned a different session ID");
		await expect(readFile(importedPath)).rejects.toMatchObject({
			code: "ENOENT",
		});
		expect(
			(await readdir(dirname(importedPath))).filter(
				(name) =>
					name.endsWith(".tmp") ||
					(name.startsWith(basename(importedPath)) && name.endsWith(".media")),
			),
		).toEqual([]);

		bridge = launch(imported, "provider-archive-load");
		await until(
			() => bridge?.output().includes(`ACP session ${imported}`) === true,
		);
		expect(bridge.output()).not.toContain("Provider archive answer");
		expect(daemon.service.registry.get(importedAgent)?.status).toBe("idle");
		const savedChild = `${importedAgent}/sub:${createHash("sha256").update("image-child").digest("hex")}`;
		await until(async () =>
			(await daemon.service.subagents.list(importedAgent)).items.some(
				(row) => row.id === savedChild,
			),
		);
		await until(async () =>
			(await daemon.service.transcripts.page(savedChild)).events.some((event) =>
				event.text.includes("Provider history is partial"),
			),
		);
		const recoveredChildPage =
			await daemon.service.transcripts.page(savedChild);
		expect(recoveredChildPage.events.at(-1)).toMatchObject({
			kind: "system",
			text: expect.stringContaining("history is partial"),
		});
		const savedDiagram = recoveredChildPage.events.flatMap(
			(e) => e.images ?? [],
		)[0];
		await expectPdf(
			savedChild,
			recoveredChildPage.events.flatMap((e) => e.documents ?? [])[0],
		);
		expect(savedDiagram?.mediaType).toBe("image/png");
		expect(
			(
				await daemon.service.transcripts.image(savedChild, savedDiagram!.id)
			).data.toString("base64"),
		).toBe(PNG_BASE64);
		const importedPage = await op.call<TranscriptPageResult>(
			"transcript.read",
			{
				agent: importedAgent,
			},
		);
		expect(importedPage.events.slice(-3)).toEqual([
			expect.objectContaining({ text: "Final archive question" }),
			expect.objectContaining({ text: "Final archive answer" }),
			expect.objectContaining({
				kind: "system",
				text: expect.stringContaining("history is partial"),
			}),
		]);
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
		expect(savedHistory).not.toContain(
			Buffer.from(SAMPLE_PDF).toString("base64"),
		);
		expect(savedPhoto.images).toHaveLength(1);
		const photoId = savedPhoto.images![0]!.id;
		expect(
			(
				await daemon.service.transcripts.image(importedAgent, photoId, user)
			).data.toString("base64"),
		).toBe(JPEG_BASE64);
		await expect(
			daemon.service.transcripts.image(agentId, photoId, user),
		).rejects.toThrow();
		expect(savedHistory).not.toContain(JPEG_BASE64);
		expect(events).toContainEqual(
			expect.objectContaining({
				role: "user",
				text: "\n\nAttached notes\n\n\n\n[image]\n\n\n\nreport\n\n",
			}),
		);
		expect(savedHistory).not.toContain("cHJpdmF0ZQ==");
		expect(savedHistory).not.toContain("QUJDQUJD");
		expect(savedHistory).not.toContain("Oversized history chunk");
		expect(savedHistory).not.toContain("Wrong archive data");
		expect(events).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					role: "user",
					text: "Provider archive question",
				}),
				expect.objectContaining({
					kind: "thinking",
					text: "Provider archive thought",
				}),
				expect.objectContaining({
					role: "assistant",
					text: "Provider archive answer",
				}),
				expect.objectContaining({ kind: "tool_call", text: "Saved tool" }),
				expect.objectContaining({
					kind: "tool_result",
					text: "Provider archive tool result",
				}),
			]),
		);
		const competing = launch(imported, "provider-archive-resume");
		expect(await competing.exit).toBe(1);
		expect(competing.output()).not.toContain("Fixture received session/close");
		expect(await readFile(importedPath, "utf8")).toBe(savedHistory);
		bridge.child.kill("SIGTERM");
		expect(await bridge.exit).toBe(process.platform === "win32" ? null : 0);
		bridge = launch(imported, "provider-archive-resume");
		await until(
			() => bridge?.output().includes(`ACP session ${imported}`) === true,
		);
		expect(await readFile(importedPath, "utf8")).toBe(savedHistory);
		bridge.child.kill("SIGTERM");
		expect(await bridge.exit).toBe(process.platform === "win32" ? null : 0);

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
		bridge.child.kill("SIGTERM");
		expect(await bridge.exit).toBe(process.platform === "win32" ? null : 0);

		const configuredId = "antigravity:fixture%2Fconfigured";
		const settings = ["--model", "fixture-plan", "--effort", "high"];
		bridge = launch(undefined, "launch-settings-conflict", settings);
		expect(await bridge.exit).toBe(1);
		expect(bridge.output()).toContain(
			"did not retain the requested launch model",
		);
		expect(daemon.service.sessions.extensionFor(configuredId)).toBeUndefined();

		bridge = launch(undefined, "launch-settings", ["--model", "unadvertised"]);
		expect(await bridge.exit).toBe(1);
		expect(bridge.output()).toContain("Could not confirm launch model");
		expect(bridge.output()).toContain("fixture-base, fixture-plan");
		expect(daemon.service.sessions.extensionFor(configuredId)).toBeUndefined();

		bridge = launch(undefined, "launch-settings-drift", settings);
		const driftId = "antigravity:fixture%2Fdrift";
		await until(
			() => bridge?.output().includes("ACP session fixture/drift") === true,
		);
		const providerPid = daemon.service.registry.get(driftId)?.pid;
		expect(providerPid).toBeGreaterThan(0);
		if (process.platform === "win32") {
			writeFileSync(join(workspace, ".acp-drift-clear"), "");
		} else {
			process.kill(providerPid!, "SIGUSR2");
		}
		await until(() => daemon.service.registry.get(driftId)?.model === null);
		if (process.platform === "win32") {
			writeFileSync(join(workspace, ".acp-drift-base"), "");
		} else {
			process.kill(providerPid!, "SIGUSR1");
		}
		await until(
			() => daemon.service.registry.get(driftId)?.model === "fixture-base",
		);
		const refused = await op.call<{ message: { id: string } }>("send", {
			to: `agent:${driftId}`,
			body: "fixture-first-settings",
		});
		await until(
			() =>
				daemon.store.receipt(refused.message.id, driftId)?.state === "nacked",
		);
		expect(bridge.output()).not.toContain("First prompt used");
		expect(bridge.output()).toContain(
			"did not retain the requested launch model",
		);
		bridge.child.kill("SIGTERM");
		expect(await bridge.exit).toBe(process.platform === "win32" ? null : 0);

		bridge = launch(undefined, "launch-settings", settings);
		await until(
			() =>
				bridge?.output().includes("ACP session fixture/configured") === true,
		);
		expect(daemon.service.registry.get(configuredId)?.model).toBe(
			"fixture-plan",
		);
		const first = await op.call<{ message: { id: string } }>("send", {
			to: `agent:${configuredId}`,
			body: "fixture-first-settings",
		});
		await until(
			() =>
				bridge
					?.output()
					.includes("First prompt used fixture-plan with high reasoning") ===
				true,
		);
		await until(
			() =>
				daemon.store.receipt(first.message.id, configuredId)?.state ===
				"delivered",
		);
		bridge.child.kill("SIGTERM");
		expect(await bridge.exit).toBe(process.platform === "win32" ? null : 0);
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

test("managed Vibe records unsolicited turns and permissions without treating load replay as live activity", async () => {
	const env = await startDaemon({ approvals: { answerable: () => true } });
	const op = await operator();
	const workspace = join(env.home, "vibe-workspace");
	const binary = join(env.home, "vibe-acp");
	const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
	const fixture = fileURLToPath(
		new URL("./fixtures/acp-agent.ts", import.meta.url),
	);
	mkdirSync(workspace);
	writeFileSync(
		binary,
		`#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`,
		{ mode: 0o700 },
	);
	const launch = (resume?: string) => {
		const child = spawn(
			process.execPath,
			[cli, "acp", "mistral-vibe", ...(resume ? ["--resume", resume] : [])],
			{
				cwd: workspace,
				env: {
					...process.env,
					HOME: env.home,
					PATH: `${env.home}${delimiter}${process.env.PATH}`,
					ACP_FIXTURE_MODE: "vibe-detached",
				},
				stdio: ["pipe", "ignore", "ignore"],
			},
		);
		const exit = new Promise((resolve) => child.once("close", resolve));
		return async () => {
			child.kill("SIGTERM");
			await exit;
		};
	};
	const sessionId = "fixture/acp";
	const id = "mistral-vibe:fixture%2Facp";
	const current = () => env.daemon.service.registry.find(id);
	const transcript = () =>
		op.call<TranscriptPageResult>("transcript.read", { agent: id });
	const pending = () => env.daemon.service.approvals.pendingFor(id);
	let close = launch();
	try {
		await until(() => current()?.status === "idle");
		await op.call("send", { to: `agent:${id}`, body: "fixture-vibe-schedule" });
		await until(() => current()?.status === "busy" && pending().length === 1);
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
		expect(await op.call("stop", { agent: `agent:${id}` })).toMatchObject({
			result: "pending",
		});
		await until(() => !pending().length);
		expect(current()?.status).toBe("busy");

		const pid = current()?.pid;
		await close();
		close = launch(sessionId);
		await until(() => current()?.status === "idle" && current()?.pid !== pid);
		expect(pending()).toHaveLength(0);
		const reopened = await transcript();
		expect(reopened.events.map((event) => event.text)).toEqual(
			page.events.map((event) => event.text),
		);
	} finally {
		await close();
		op.close();
		await env.daemon.stop();
		env.cleanup();
	}
}, 15_000);

test("managed Antigravity overlaps urgent prompts and waits before delivering the next turn", async () => {
	const env = await startDaemon();
	const op = await operator();
	const root = env.home;
	const binary = join(root, "agy");
	const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
	const fixture = fileURLToPath(
		new URL("./fixtures/acp-agent.ts", import.meta.url),
	);
	writeFileSync(
		binary,
		`#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`,
		{ mode: 0o700 },
	);
	const release = Promise.withResolvers<void>();
	const gate = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch() {
			await release.promise;
			return new Response(null, { status: 204 });
		},
	});
	const child = spawn(process.execPath, [cli, "acp", "antigravity"], {
		cwd: root,
		env: {
			...process.env,
			HOME: root,
			PATH: `${root}${delimiter}${process.env.PATH}`,
			ACP_FIXTURE_MODE: "antigravity-overlap",
			ACP_FIXTURE_STEER_GATE: gate.url.href,
		},
		stdio: ["pipe", "ignore", "ignore"],
	});
	const exit = new Promise((resolve) => child.once("close", resolve));
	const id = "antigravity:fixture%2Facp";
	const current = () => env.daemon.service.registry.get(id);
	const receipts = (message: string) => env.daemon.store.receipt(message, id);
	const send = (body: string, priority = "normal") =>
		op.call<{ message: { id: string } }>("send", {
			to: `agent:${id}`,
			body,
			priority,
		});
	const events = () => env.daemon.service.transcripts.page(id);
	try {
		await until(() => current()?.status === "idle");
		expect(
			env.daemon.service.registry.view(current()!).capabilities?.steer,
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
		expect(receipts(normal.message.id)).toMatchObject({
			state: "queued",
			via: "pulsar-next-turn",
		});
		// The provider can acknowledge the urgent input before its reply finishes.
		expect(receipts(urgent.message.id)?.state ?? "").toMatch(
			/^(sent|delivered)$/,
		);
		release.resolve();
		await until(
			() =>
				current()?.status === "idle" &&
				receipts(normal.message.id)?.state === "delivered",
		);
		expect(receipts(urgent.message.id)).toMatchObject({
			state: "delivered",
			via: "acp-steer",
		});
		expect(receipts(fyi.message.id)?.state).toBe("queued");
		const page = await events();
		for (const marker of ["fixture-initial", "fixture-urgent", "fixture-next"])
			expect(
				page.events.filter((e) => e.role === "peer" && e.text.includes(marker)),
			).toHaveLength(1);
		expect(page.events.some((e) => e.text.includes("fixture-fyi"))).toBe(false);
		expect(
			page.events.some((e) => e.text.includes("Urgent reply complete")),
		).toBe(true);
	} finally {
		gate.stop(true);
		child.kill("SIGTERM");
		await exit;
		op.close();
		await env.daemon.stop();
		env.cleanup();
	}
}, 15_000);

test("managed OpenCode opens steering only on a compatible advertised release", async () => {
	const env = await startDaemon();
	const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
	const fixture = fileURLToPath(
		new URL("./fixtures/acp-agent.ts", import.meta.url),
	);
	const binary = join(env.home, "opencode");
	writeFileSync(
		binary,
		`#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`,
		{ mode: 0o700 },
	);
	try {
		for (const [version, supported] of [
			["2.2.5", false],
			["2.3.0", true],
		] as const) {
			const child = spawn(process.execPath, [cli, "acp", "opencode"], {
				cwd: env.home,
				env: {
					...process.env,
					HOME: env.home,
					PATH: `${env.home}${delimiter}${process.env.PATH}`,
					ACP_FIXTURE_MODE: `opencode-steering-${version}`,
				},
				stdio: ["pipe", "ignore", "ignore"],
			});
			const exit = new Promise((resolve) => child.once("close", resolve));
			try {
				const id = `opencode:fixture%2Fopencode-${version}`;
				const current = () => env.daemon.service.registry.get(id);
				await until(() => current()?.status === "idle");
				expect(
					env.daemon.service.registry.view(current()!).capabilities?.steer,
				).toBe(supported);
			} finally {
				child.kill("SIGTERM");
				await exit;
			}
		}
	} finally {
		await env.daemon.stop();
		env.cleanup();
	}
}, 15_000);

test.each(["omp", "goose", "mistral-vibe"] as const)(
	"managed %s retries as a new prompt only after an explicit idle steering refusal",
	async (harness) => {
		const env = await startDaemon();
		const op = await operator();
		const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
		const fixture = fileURLToPath(
			new URL("./fixtures/acp-agent.ts", import.meta.url),
		);
		const binary = join(
			env.home,
			harness === "mistral-vibe" ? "vibe-acp" : harness,
		);
		writeFileSync(
			binary,
			`#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`,
			{ mode: 0o700 },
		);
		const child = spawn(process.execPath, [cli, "acp", harness], {
			cwd: env.home,
			env: {
				...process.env,
				HOME: env.home,
				PATH: `${env.home}${delimiter}${process.env.PATH}`,
				ACP_FIXTURE_MODE: `${harness}-steer-fallback`,
			},
			stdio: ["pipe", "ignore", "ignore"],
		});
		const exit = new Promise((resolve) => child.once("close", resolve));
		const id = `${harness}:fixture%2Facp`;
		const current = () => env.daemon.service.registry.get(id);
		try {
			await until(() => current()?.status === "idle");
			expect(
				env.daemon.service.registry.view(current()!).capabilities?.steer,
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
					env.daemon.store.receipt(urgent.message.id, id)?.state ===
					"delivered",
			);
			expect(env.daemon.store.receipt(urgent.message.id, id)?.via).toBe("acp");
			const page = await env.daemon.service.transcripts.page(id);
			expect(
				page.events.filter(
					(e) => e.role === "peer" && e.text.includes("fallback-urgent"),
				),
			).toHaveLength(1);
		} finally {
			child.kill("SIGTERM");
			await exit;
			op.close();
			await env.daemon.stop();
			env.cleanup();
		}
	},
	15_000,
);
