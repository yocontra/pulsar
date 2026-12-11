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
		baseUntil(check, ms),
	CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url)),
	FIXTURE = fileURLToPath(new URL("./fixtures/acp-agent.ts", import.meta.url)),
	USER = {
		kind: "human",
		login: "test@example.com",
		node: "fixture",
		verified: true,
	} as const,
	WIN = process.platform === "win32";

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
			const ch = new AcpChildren("antigravity", "att-root", () => {}),
				rd = () => readAcpChildren("antigravity", "att-root"),
				ann = (u: { state?: { state: string }; title?: string }) =>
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
			ann({ state: { state: "running" } });
			await ch.flush();
			expect((await rd())[0]?.requiresAction).toBe(false);
			ann({ state: { state: "requires_action" } });
			await ch.flush();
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

			const oc = new AcpChildren("opencode", "stop-root", () => {}),
				st = (id: string, state: string, stopReason?: string) =>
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
			st("sibling", "running");
			const stop = oc.cancel("child", async () => {});
			st("sibling", "idle", "cancelled");
			st("child", "idle");
			st("child", "running");
			const later = oc.cancel("child", async () => {});
			st("child", "idle", "cancelled");
			expect([await stop, await later]).toEqual(["pending", "interrupted"]);
			await oc.flush();
		}),
	));

test("managed ACP lifecycle, controls, media, permissions, subagents, steering, load & archive", async () => {
	let answerable = false;
	const env = await startDaemon({
			approvals: { answerable: () => answerable },
		}),
		ws = join(env.home, "project"),
		d = env.daemon,
		op = await operator(),
		bridges = new Set<ReturnType<typeof spawnAcp>>();
	let bridge: ReturnType<typeof spawnAcp> | undefined;
	installBin(env.home, "agy");
	mkdirSync(ws, { recursive: true });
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
	const sid = "fixture/acp",
		aid = "antigravity:fixture%2Facp",
		cur = async () =>
			(await op.call<PublicAgent[]>("list")).find((a) => a.id === aid),
		waitOut = (n: string, ms = 10_000) =>
			until(() => Boolean(bridge?.output().includes(n)), ms),
		sendMsg = (
			body: string,
			opts: { to?: string; expectReply?: boolean } = {},
		) =>
			op.call<{ message: { id: string }; receipts: { state: string }[] }>(
				"send",
				{ to: opts.to ?? `agent:${aid}`, body, ...opts },
			),
		ctrl = () => d.service.controls,
		rcpt = (m: string) => d.store.receipt(m, aid),
		readTx = (id: string) =>
			op.call<TranscriptPageResult>("transcript.read", { agent: id }),
		killAndWait = async () => {
			bridge!.child.kill("SIGTERM");
			expect(await bridge!.exit).toBe(WIN ? null : 0);
		},
		expectExit1 = async (
			mode: string | undefined,
			needle: string | RegExp,
			opts?: {
				resume?: string;
				settings?: string[];
				cwd?: string;
				not?: string;
			},
		) => {
			const b = launch(opts?.resume, mode, opts?.settings, opts?.cwd);
			expect(await b.exit).toBe(1);
			expect(b.output()).toMatch(needle);
			if (opts?.not) expect(b.output()).not.toContain(opts.not);
		},
		imageMsg = async (text: string) =>
			(await readTx(aid)).events.find(
				(e) => e.text.includes(text) && e.images?.length,
			)!,
		expectPdf = async (agent: string, doc?: { id: string; name?: string }) => {
			const served = await d.service.transcripts.image(agent, doc!.id, USER);
			expect([
				doc?.name,
				served.mediaType,
				served.data.equals(Buffer.from(SAMPLE_PDF)),
			]).toEqual(["field-guide.pdf", "application/pdf", true]);
		};

	try {
		await expectExit1("invalid-id", "ACP returned an invalid session ID");
		const starts = [launch(undefined, "steer"), launch(undefined, "steer")];
		await until(() => starts.some((s) => s.child.exitCode !== null), 5000);
		const rejected = starts.find((s) => s.child.exitCode !== null)!;
		expect(await rejected.exit).toBe(1);
		bridge = starts.find((e) => e !== rejected)!;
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
		await until(async () => (await usage()).context?.used === 120);
		expect(await usage()).toMatchObject({
			context: { used: 120, window: 4096 },
			cost: 0.003,
		});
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
		await until(async () => (await ctrl().modes(aid)).canSwitch);
		expect(
			await d.service.acting.run(
				USER,
				"agents.mode",
				{ agent: aid },
				{ mode: "unknown" },
			),
		).toMatchObject({ result: "unsupported", via: "acp" });
		expect(
			await d.service.acting.run(
				USER,
				"agents.mode",
				{ agent: aid },
				{ mode: "plan-v2" },
			),
		).toMatchObject({ result: "ok", via: "acp", mode: "plan-v2" });
		await until(async () => {
			const n = (await cur())?.capabilities?.controlsRevision;
			return !!n && n !== prevRev;
		});

		const runCmd = (line: string) =>
			d.service.acting.run(USER, "agents.command", { agent: aid }, { line });
		expect(await runCmd("/model fixture-plan")).toMatchObject({
			result: "ok",
			via: "acp",
		});
		await until(async () => (await cur())?.model === "fixture-plan");
		expect(await runCmd("/effort high")).toMatchObject({
			result: "ok",
			via: "acp",
		});
		expect(
			(await ctrl().commands(aid)).commands.find((c) => c.name === "effort")
				?.description,
		).toContain("Current: High");
		expect(await runCmd("/fixture-command")).toMatchObject({ result: "ok" });
		await until(
			async () =>
				(await cur())?.status === "idle" &&
				Boolean(bridge?.output().includes("Fixture command called")),
		);
		expect(await runCmd("/unknown")).toMatchObject({ result: "unsupported" });

		const imgBytes = Buffer.from(PNG_BASE64, "base64"),
			sha256 = createHash("sha256").update(imgBytes).digest("hex");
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
		const sentPhoto = await imageMsg("fixture-image-content");
		expect(
			(await d.service.transcripts.image(aid, sentPhoto.images![0]!.id, USER))
				.data,
		).toEqual(imgBytes);

		await sendMsg("fixture-return-preview");
		await until(
			() =>
				bridge?.output().includes("Photo from ACP") === true &&
				d.service.registry.get(aid)?.status === "idle",
		);
		const preview = await imageMsg("Photo from ACP");
		expect(preview.images?.map((i) => i.mediaType)).toEqual([
			"image/png",
			"image/jpeg",
		]);
		await expectPdf(aid, preview.documents?.[0]);
		expect(
			await readFile(acpTranscriptPath("antigravity", sid), "utf8"),
		).not.toContain(PNG_BASE64);

		answerable = true;
		const origin = "http://localhost:4100",
			rp = { rpId: "localhost", origins: [origin] },
			auth = new SoftAuthenticator({ origin, rpId: rp.rpId }),
			ap = d.service.approvals;
		await ap.passkeys.verifyRegistration(
			USER.login,
			rp,
			auth.register(
				await ap.passkeys.registrationOptions(USER.login, rp, {
					label: "Fixture",
				}),
			),
		);
		const pending = () => ap.pendingFor(aid)[0],
			decide = async (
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
			},
			answerQ = async (answer: InteractionAnswer) => {
				await until(() => pending()?.kind === "question");
				expect((await decide(pending()!.requestId, "answer", answer)).won).toBe(
					true,
				);
			};

		await sendMsg("fixture-permission-always");
		await until(() => pending()?.kind === "permission");
		expect([
			pending()!.sessionRules,
			(await decide(pending()!.requestId, "allow-session")).won,
		]).toEqual([["Always allow in session"], true]);
		await waitOut("Permission allow-session");

		await sendMsg("fixture-form-question");
		await answerQ({
			kind: "question",
			answers: {
				env: ["Production"],
				reason: ["Test run"],
				repeats: ["2"],
				confirm: ["Yes"],
				extra: ["Skip"],
				flags: ["trace", "profile"],
			},
		});
		await waitOut(
			'Form selected {"env":"prod","reason":"Test run","repeats":2,"confirm":true,"flags":["trace","profile"]}',
		);

		await sendMsg("fixture-form-question");
		await until(() => pending()?.kind === "question");
		expect(await op.call("stop", { agent: `agent:${aid}` })).toMatchObject({
			result: "interrupted",
		});
		await until(
			() =>
				!pending() && Boolean(bridge?.output().includes("elicitation cancel")),
		);

		await sendMsg("fixture-stop-behavior-delayed");
		await waitOut("Prepared Stop test delayed");
		for (const r of await Promise.all([
			op.call("stop", { agent: `agent:${aid}` }),
			op.call("stop", { agent: `agent:${aid}` }),
		]))
			expect(r).toMatchObject({ result: "interrupted" });
		await until(async () => (await cur())?.status === "idle");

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
		const detached = await readTx(aid);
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

		d.service.registry.setIdentity(d.service.registry.find(aid)!, {
			name: "my-agent",
		});
		const notices: string[] = [],
			stopNotices = d.service.events.on("sessionNotice", (n) =>
				notices.push(n.title),
			);
		await sendMsg("fixture-child");
		await waitOut("Parent is still working");
		await until(async () => (await d.service.subagents.list(aid)).total === 1);
		const childAgent = (await d.service.subagents.list(aid)).items[0]!;
		await until(
			async () =>
				(await cur())?.conversationTitle === "Updated conversation title" &&
				notices.includes("Temporary provider warning"),
		);
		stopNotices();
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
		const childPage = await readTx(childAgent.id),
			drawing = childPage.events.find(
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
				"Fixture permission 995 child-deny",
			].every((m) => bridge?.output().includes(m)),
		);

		const childWait = op.call("wait", {
			for: `idle:agent:${childAgent.id}`,
			timeoutSeconds: 8,
		});
		await until(() => d.service.waiters.size > 0);
		expect(
			await op.call("stop", { agent: `agent:${childAgent.id}` }),
		).toMatchObject({ result: "interrupted" });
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

		const fallback = await op.call<{ message: { id: string } }>("send", {
			to: `agent:${aid}`,
			body: "fixture-next-turn",
			priority: "urgent",
		});
		await until(
			() =>
				rcpt(fallback.message.id)?.state === "delivered" &&
				Boolean(bridge?.output().includes("Queued turn ran")),
		);

		bridge.child.stdin?.write(
			`${"x".repeat(257 * 1024)}\nlocal terminal prompt\n`,
		);
		await until(
			() => (bridge?.output().match(/Fixture ready/g)?.length ?? 0) === 2,
		);
		expect([
			bridge.output().includes("ACP prompt exceeds the size limit"),
			(await readTx(aid)).events
				.map((e) => e.text)
				.includes("local terminal prompt"),
		]).toEqual([true, true]);

		await sendMsg("fixture-long-result");
		await until(
			async () =>
				(await cur())?.status === "idle" &&
				bridge!.output().includes("end-of-reply"),
		);
		expect(
			(await readTx(aid)).events
				.filter(
					(e) =>
						e.role === "assistant" && /(?:AAAA|BBBB|end-of-reply)/.test(e.text),
				)
				.map((e) => e.text)
				.join(""),
		).toBe(
			`${"A".repeat(32 * 1024 - 1)}🚀${"B".repeat(40 * 1024)}end-of-reply`,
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
			["process-local-load", "cannot reopen them after restart"],
			["unsupported", "does not advertise ACP session resume or load"],
		] as const)
			await expectExit1(mode, needle, { resume: sid });

		const imported = "fixture/provider-archive",
			importedAgent = "antigravity:fixture%2Fprovider-archive",
			importedPath = acpTranscriptPath("antigravity", imported);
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
		await expectPdf(
			savedChild,
			(await d.service.transcripts.page(savedChild)).events.flatMap(
				(e) => e.documents ?? [],
			)[0],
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

		const cfgId = "antigravity:fixture%2Fconfigured";
		bridge = launch(undefined, "launch-settings", [
			"--model",
			"fixture-plan",
			"--effort",
			"high",
		]);
		await waitOut("ACP session fixture/configured");
		await sendMsg("fixture-first-settings", { to: `agent:${cfgId}` });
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
				const op = await operator(),
					ws = join(home, "vibe-workspace"),
					id = "mistral-vibe:fixture%2Facp";
				mkdirSync(ws);
				installBin(home, "vibe-acp");
				const launch = (resume?: string) =>
					spawnAcp(home, "mistral-vibe", {
						resume,
						cwd: ws,
						mode: "vibe-detached",
					});
				const cur = () => daemon.service.registry.find(id),
					tx = () =>
						op.call<TranscriptPageResult>("transcript.read", { agent: id }),
					pend = () => daemon.service.approvals.pendingFor(id);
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
			const op = await operator(),
				release = Promise.withResolvers<void>();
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
				}),
				id = "antigravity:fixture%2Facp",
				cur = () => daemon.service.registry.get(id),
				rcpt = (m: string) => daemon.store.receipt(m, id),
				events = () => daemon.service.transcripts.page(id),
				send = (body: string, priority = "normal") =>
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
				const normal = await send("fixture-next"),
					fyi = await send("fixture-fyi", "fyi"),
					urgent = await send("fixture-urgent", "urgent");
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
					}),
					id = `opencode:fixture%2Fopencode-${ver}`;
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

test.each(["omp", "goose", "mistral-vibe"] as const)(
	"managed %s retries as a new prompt only after an explicit idle steering refusal",
	(harness) =>
		withDaemon(async ({ daemon, home }) => {
			const op = await operator();
			installBin(home, harness === "mistral-vibe" ? "vibe-acp" : harness);
			const b = spawnAcp(home, harness, { mode: `${harness}-steer-fallback` }),
				id = `${harness}:fixture%2Facp`,
				cur = () => daemon.service.registry.get(id);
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
