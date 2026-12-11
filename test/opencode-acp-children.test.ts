import { expect, test } from "bun:test";
import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { SessionUpdate } from "@agentclientprotocol/sdk";
import { AcpAddressedChildren } from "../src/harnesses/acp-addressed-children.ts";
import {
	hash,
	indexFile,
	logFile,
	readAcpChildren,
} from "../src/harnesses/acp-child-index.ts";
import { AcpChildren } from "../src/harnesses/acp-children.ts";
import { createAcpMockClient, withSubagentEnv } from "./child-harness.ts";

test("OpenCode binds descendants, isolates transcripts & routes prompts/steering/commands", () =>
	withSubagentEnv(
		"pulsar-oc-children-",
		(home) => ({ PULSAR_HOME: home }),
		async (home) => {
			const [root, child, sibling, unknown] = [
				"ses_realRoot1",
				"ses_realChild1",
				"ses_realChild2",
				"ses_unowned123",
			];
			await mkdir(dirname(indexFile("opencode", root)), { recursive: true });
			const children = new AcpChildren("opencode", root, () => {});
			const requested = Promise.withResolvers<void>();
			const finish = Promise.withResolvers<{ stopReason: "end_turn" }>();
			let steering: () => Promise<unknown> = async () => ({});
			const { connection, calls } = createAcpMockClient({
				onRequest: async (m) => {
					if (m === "_session/steering") return steering();
					if (m === "session/prompt") {
						requested.resolve();
						return finish.promise;
					}
					return {};
				},
			});
			const oc = new AcpAddressedChildren(
				root,
				children,
				connection,
				home,
				[],
				true,
			);
			const status = (id: string, parent: string, state: string, from = root) =>
				oc.observe({
					rootSessionId: from,
					parentSessionId: parent,
					childSessionId: id,
					title: id,
					type: "status",
					status: state,
				});
			status(unknown, root, "created", "ses_otherRoot");
			status(unknown, unknown, "created", root);
			expect(calls).toEqual([]);
			status(child, root, "created");
			status(sibling, root, "created");
			expect(calls).toEqual([
				{ method: "session/resume", sessionId: child },
				{ method: "session/resume", sessionId: sibling },
			]);

			const msg = (messageId: string, text: string): SessionUpdate => ({
				sessionUpdate: "agent_message_chunk",
				messageId,
				content: { type: "text", text },
			});
			const custom = (
				childSessionId: string,
				parentSessionId: string,
				update: SessionUpdate,
			) =>
				oc.observe({
					rootSessionId: root,
					childSessionId,
					parentSessionId,
					type: "update",
					update,
				});
			custom(child, sibling, msg("first", "private first turn"));
			custom(child, root, msg("first", "private first turn"));
			expect(
				oc.directUpdate(child, msg("first", "private first turn")),
			).toBeTrue();

			const receipts: unknown[][] = [];
			const result = (...v: unknown[]) => receipts.push(v);
			await oc.prompt(unknown, "m_x", "foreign", undefined, result);
			await oc.prompt(child, "m_x", "busy", undefined, result);
			status(child, root, "completed");
			const pending = oc.prompt(
				child,
				"m_abc",
				"private follow-up",
				undefined,
				result,
			);
			await requested.promise;
			const stop = children.cancel(child, async () => {});
			expect(await children.cancel(sibling, async () => {})).toBe(
				"not-running",
			);
			const reply = msg("second", "private reply");
			custom(child, root, reply);
			expect(oc.directUpdate(child, reply)).toBeTrue();
			finish.resolve({ stopReason: "end_turn" });
			await pending;
			await children.flush();
			expect([receipts, await stop]).toEqual([
				[[false], [false, false, true], [true]],
				"not-running",
			]);
			expect(
				(await readFile(logFile("opencode", root, hash(child)), "utf8"))
					.trim()
					.split("\n")
					.map((s) => JSON.parse(s).text),
			).toEqual(["private first turn", "private follow-up", "private reply"]);
			expect(
				await readFile(logFile("opencode", root, hash(sibling)), "utf8"),
			).toBe("");

			const rows = await readAcpChildren("opencode", root);
			expect(rows.find((r) => r.sessionId === child)).toMatchObject({
				acpPrompt: true,
				acpSteer: true,
				state: "idle",
				acpCancel: false,
			});

			const outcomes: unknown[][] = [];
			const urgent = (text: string) =>
				oc.prompt(
					child,
					text,
					text,
					undefined,
					(...o) => outcomes.push(o),
					undefined,
					{
						urgent: true,
					},
				);
			status(child, root, "running");
			steering = async () => ({ outcome: "injected" });
			await urgent("steered");
			steering = async () => {
				status(child, root, "completed");
				return { outcome: "promptRequired", reason: "noRunningTurn" };
			};
			await urgent("ended");
			expect(outcomes).toEqual([[true], [true]]);

			const catalog = (name: string): SessionUpdate => ({
				sessionUpdate: "available_commands_update",
				availableCommands: [{ name, description: "Exact" }],
			});
			expect([
				oc.directUpdate(root, catalog("root-only")),
				oc.directUpdate(child, catalog("skill:target")),
				oc.directUpdate(sibling, catalog("sibling-only")),
			]).toEqual([false, true, true]);
			status(sibling, root, "completed");
			expect(await oc.command(child)).toMatchObject({
				commands: [{ name: "skill:target", skill: true }],
				runnable: true,
			});
			expect(await oc.command(child, "/sibling-only")).toMatchObject({
				result: "unsupported",
			});
			expect(await oc.command(child, "/skill:target")).toMatchObject({
				result: "ok",
			});
			await children.flush();
			const rev = (await readAcpChildren("opencode", root)).find(
				(r) => r.sessionId === child,
			)!.controlsRevision!;
			expect(rev).toMatch(/^[a-f0-9]{16}$/);
			oc.directUpdate(child, catalog("replacement"));
			await children.flush();
			expect(
				(await readAcpChildren("opencode", root)).find(
					(r) => r.sessionId === child,
				)!.controlsRevision,
			).not.toBe(rev);
		},
	));

test("kilo child attaches when idle & records Pulsar delivery once", () =>
	withSubagentEnv(
		"pulsar-kilo-address-",
		(home) => ({ PULSAR_HOME: home }),
		async (home) => {
			const [root, child] = ["ses_kiloRoot123", "ses_kiloChild123"];
			await mkdir(dirname(indexFile("kilo", root)), { recursive: true });
			const children = new AcpChildren("kilo", root, () => {});
			const [resume, turn, started] = [
				Promise.withResolvers<void>(),
				Promise.withResolvers<{ stopReason: "end_turn" }>(),
				Promise.withResolvers<void>(),
			];
			const methods: string[] = [];
			const { connection } = createAcpMockClient({
				onRequest: (method, params) => {
					expect(params.sessionId).toBe(child);
					methods.push(method);
					return method === "session/resume" ? resume.promise : turn.promise;
				},
			});
			const peers = new AcpAddressedChildren(
				root,
				children,
				connection,
				home,
				[],
				false,
				true,
			);
			const status = (v: string) =>
				peers.observe({
					type: "status",
					rootSessionId: root,
					childSessionId: child,
					parentSessionId: root,
					status: v,
				});
			status("running");
			expect(methods).toEqual([]);
			status("completed");
			expect(methods).toEqual(["session/resume"]);
			resume.resolve();
			const text =
				"[human operator - Test] Check the queue\n— via Pulsar from phone · reply: respond m_123456789";
			const sent = peers.prompt(
				child,
				"m_123456789",
				text,
				undefined,
				() => {},
				() => started.resolve(),
			);
			await started.promise;
			expect([
				peers.deliveryEcho(root, text),
				peers.deliveryEcho(child, text),
			]).toEqual([false, true]);
			peers.directUpdate(child, {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: "Dup" },
			});
			turn.resolve({ stopReason: "end_turn" });
			await sent;
			await children.flush();
			expect(
				(await readFile(logFile("kilo", root, hash(child)), "utf8"))
					.trim()
					.split("\n")
					.map((l) => JSON.parse(l).text),
			).toEqual(["Check the queue"]);
		},
	));
