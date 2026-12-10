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

test("OpenCode binds only announced descendants, keeps private transcripts separate, and accepts an addressed prompt once", () =>
	withSubagentEnv(
		"pulsar-oc-children-",
		(home) => ({ PULSAR_HOME: home }),
		async (home) => {
			const root = "ses_realRoot1",
				child = "ses_realChild1",
				sibling = "ses_realChild2",
				unknown = "ses_unowned123";
			await mkdir(dirname(indexFile("opencode", root)), { recursive: true });
			const children = new AcpChildren("opencode", root, () => {});
			const requested = Promise.withResolvers<void>(),
				finish = Promise.withResolvers<{ stopReason: "end_turn" }>();
			let steering: () => Promise<unknown> = async () => ({});
			const { connection, calls } = createAcpMockClient({
				onRequest: async (method) => {
					if (method === "_session/steering") return steering();
					if (method === "session/prompt") {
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
			status(unknown, unknown, "created");
			status(root, root, "created");
			status(unknown, sibling, "created");
			expect(calls).toEqual([]);
			status(child, root, "created");
			status(child, root, "running");
			status(sibling, root, "created");
			status(child, sibling, "running");
			expect(calls).toEqual([
				{ method: "session/resume", sessionId: child },
				{ method: "session/resume", sessionId: sibling },
			]);
			const update: SessionUpdate = {
				sessionUpdate: "agent_message_chunk",
				messageId: "first",
				content: { type: "text", text: "private first turn" },
			};
			const custom = (
				childSessionId: string,
				parentSessionId: string,
				u: SessionUpdate,
			) =>
				oc.observe({
					rootSessionId: root,
					childSessionId,
					parentSessionId,
					type: "update",
					update: u,
				});
			custom(child, sibling, update);
			custom(child, root, update);
			expect(oc.directUpdate(child, update)).toBeTrue();
			const receipts: unknown[][] = [];
			const result = (...values: unknown[]) => {
				receipts.push(values);
			};
			await oc.prompt(unknown, "m_x", "foreign", undefined, result);
			await oc.prompt(child, "m_x", "busy", undefined, result);
			expect(receipts).toEqual([[false], [false, false, true]]);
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
			const reply: SessionUpdate = {
				sessionUpdate: "agent_message_chunk",
				messageId: "second",
				content: { type: "text", text: "private reply" },
			};
			custom(child, root, reply);
			expect(oc.directUpdate(child, reply)).toBeTrue();
			finish.resolve({ stopReason: "end_turn" });
			await pending;
			await children.flush();
			expect(calls.at(-1)).toEqual({
				method: "session/prompt",
				sessionId: child,
			});
			expect(receipts).toEqual([[false], [false, false, true], [true]]);
			expect(await stop).toBe("not-running");
			expect(await children.cancel(child, async () => {})).toBe("not-running");
			const events = (
				await readFile(logFile("opencode", root, hash(child)), "utf8")
			)
				.trim()
				.split("\n")
				.map((s) => JSON.parse(s).text);
			expect(events).toEqual([
				"private first turn",
				"private follow-up",
				"private reply",
			]);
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
			// The provider can accept, return or lose a handoff. Only an explicit
			// no-running-turn reply allows Pulsar to offer the message again.
			const outcomes: unknown[][] = [];
			const sendUrgent = (id: string, text: string) =>
				oc.prompt(
					id,
					text,
					text,
					undefined,
					(...outcome) => outcomes.push(outcome),
					undefined,
					{ urgent: true },
				);
			const beforeSteering = calls.length;
			status(child, root, "running");
			await sendUrgent(unknown, "unowned");
			steering = async () => ({ outcome: "injected" });
			await sendUrgent(child, "steered");
			steering = async () => ({
				outcome: "promptRequired",
				reason: "noRunningTurn",
			});
			await sendUrgent(child, "return to queue");
			steering = async () => {
				throw Error("lost response");
			};
			await sendUrgent(child, "unconfirmed");
			expect(outcomes).toEqual([
				[false],
				[true],
				[false, false, true],
				[false, true],
			]);
			expect(calls.slice(beforeSteering)).toEqual(
				Array(3).fill({ method: "_session/steering", sessionId: child }),
			);
			await children.flush();
			const privateLog = await readFile(
				logFile("opencode", root, hash(child)),
				"utf8",
			);
			expect(privateLog.split('"text":"steered"')).toHaveLength(2);
			expect(privateLog).not.toContain("unconfirmed");
			expect(
				await readFile(logFile("opencode", root, hash(sibling)), "utf8"),
			).not.toContain("steered");
			steering = async () => {
				status(child, root, "completed");
				return { outcome: "promptRequired", reason: "noRunningTurn" };
			};
			const beforeBoundary = calls.length;
			await sendUrgent(child, "turn just ended");
			expect(outcomes.at(-1)).toEqual([true]);
			expect(calls.slice(beforeBoundary)).toEqual([
				{ method: "_session/steering", sessionId: child },
				{ method: "session/prompt", sessionId: child },
			]);

			const catalog = (name: string): SessionUpdate => ({
				sessionUpdate: "available_commands_update",
				availableCommands: [{ name, description: "Exact-session command" }],
			});
			expect(oc.directUpdate(root, catalog("root-only"))).toBeFalse();
			expect(oc.directUpdate(unknown, catalog("foreign"))).toBeFalse();
			expect(oc.directUpdate(child, catalog("skill:target"))).toBeTrue();
			expect(oc.directUpdate(sibling, catalog("sibling-only"))).toBeTrue();
			status(sibling, root, "completed");
			expect(await oc.command(child)).toMatchObject({
				commands: [{ name: "skill:target", skill: true }],
				runnable: true,
			});
			expect(await oc.command(sibling)).toMatchObject({
				commands: [{ name: "sibling-only" }],
				runnable: true,
			});
			const beforeCommands = calls.length;
			for (const [id, line] of [
				[child, "/root-only"],
				[child, "/sibling-only"],
				[sibling, "/skill:target"],
				[unknown, "/skill:target"],
			] as const)
				expect(await oc.command(id, line)).toMatchObject({
					result: "unsupported",
				});
			expect(calls).toHaveLength(beforeCommands);
			expect(await oc.command(child, "/skill:target")).toMatchObject({
				result: "ok",
			});
			expect(calls.slice(beforeCommands)).toEqual([
				{ method: "session/prompt", sessionId: child },
			]);
			await children.flush();
			expect(
				(await readAcpChildren("opencode", root)).find(
					(r) => r.sessionId === child,
				)?.acpCommands,
			).toBeTrue();

			const revisions = async () =>
				Object.fromEntries(
					(await readAcpChildren("opencode", root)).map((r) => [
						r.sessionId,
						r.controlsRevision,
					]),
				);
			const previousRevisions = await revisions();
			expect(previousRevisions[child]).toMatch(/^[a-f0-9]{16}$/);
			oc.directUpdate(child, catalog("replacement"));
			await children.flush();
			const changed = await revisions();
			expect(changed[child]).not.toBe(previousRevisions[child]);
			expect(changed[sibling]).toBe(previousRevisions[sibling]);

			const reopened = new AcpChildren("opencode", root, () => {}, rows);
			reopened.persist();
			await reopened.flush();
			expect(
				(await readAcpChildren("opencode", root)).find(
					(r) => r.sessionId === child,
				),
			).toMatchObject({
				acpPrompt: false,
				acpSteer: false,
				state: "unknown",
				acpCancel: false,
			});
		},
	));

test("a child with native history attaches when idle and records each Pulsar delivery once", () =>
	withSubagentEnv(
		"pulsar-kilo-address-",
		(home) => ({ PULSAR_HOME: home }),
		async (home) => {
			const root = "ses_kiloRoot123",
				child = "ses_kiloChild123";
			await mkdir(dirname(indexFile("kilo", root)), { recursive: true });
			const children = new AcpChildren("kilo", root, () => {});
			const resume = Promise.withResolvers<void>(),
				turn = Promise.withResolvers<{ stopReason: "end_turn" }>(),
				started = Promise.withResolvers<void>();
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
			const status = (value: string) =>
				peers.observe({
					type: "status",
					rootSessionId: root,
					childSessionId: child,
					parentSessionId: root,
					status: value,
				});
			status("running");
			expect(methods).toEqual([]);
			status("completed");
			expect(methods).toEqual(["session/resume"]);
			resume.resolve();
			const text =
				"[human operator - Test] Check the queue\n— via Pulsar from phone · reply: respond m_123456789";
			const receipts: boolean[] = [];
			const sent = peers.prompt(
				child,
				"m_123456789",
				text,
				undefined,
				(ok) => receipts.push(ok),
				() => started.resolve(),
			);
			await started.promise;
			expect(peers.deliveryEcho(root, text)).toBe(false);
			expect(peers.deliveryEcho(child, "another prompt")).toBe(false);
			expect(peers.deliveryEcho(child, text)).toBe(true);
			peers.directUpdate(child, {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: "Duplicate assistant content" },
			});
			turn.resolve({ stopReason: "end_turn" });
			await sent;
			expect(peers.deliveryEcho(child, text)).toBe(true);
			expect(receipts).toEqual([true]);
			await children.flush();
			const log = await readFile(logFile("kilo", root, hash(child)), "utf8");
			expect(
				log
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line).text),
			).toEqual(["Check the queue"]);
		},
	));
