import { describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { cleanSubagentList } from "../src/federation/subagents.ts";
import { hash } from "../src/harnesses/acp-child-index.ts";
import { parentMessageRecipient } from "../src/harnesses/parent-message.ts";
import { forParentBody } from "../src/service/subagents.ts";
import {
	agentClient,
	registration,
	until,
	withDaemon,
	withEnv,
} from "./helpers.ts";

describe("child parent relay", () => {
	test("Claude & Vibe scope parent IDs and forwarding strictly to matching children", () => {
		const cRoot = "claude:composed-parent",
			target = "a47914b49fa0609eb",
			sibling = "a02484b49fa0609eb";
		const make = (r: string) =>
			cleanSubagentList(
				{
					items: [
						{
							id: `${cRoot}/sub:${hash(target)}`,
							name: "Review code",
							state: "idle",
							parentMessageRecipient: r,
							canForwardAttachments: true,
						},
					],
				},
				"node",
				cRoot,
			).items[0]!;
		expect(make(target)).toMatchObject({
			parentMessageRecipient: target,
			canForwardAttachments: true,
		});
		expect([
			make(sibling).parentMessageRecipient,
			make(sibling).canForwardAttachments,
			parentMessageRecipient(cRoot, target, target),
		]).toEqual([undefined, undefined, undefined]);
		expect(forParentBody(make(target), "Check the earlier result")).toContain(
			`Use SendMessage with the target Claude agent ID "${target}" as \`to\``,
		);
		expect(
			forParentBody(make(sibling), "Check the earlier result"),
		).not.toContain(sibling);

		const vRoot = "mistral-vibe:private-root",
			alpha = `child-${"a".repeat(24)}`,
			beta = `child-${"b".repeat(24)}`;
		const source = (id: string, path: string) => ({
			harness: "mistral-vibe",
			name: "Review",
			id: `${vRoot}/sub:${hash(id)}`,
			parentId: vRoot,
			state: "idle",
			parentMessageRecipient: id,
			parentMessagePath: path,
			messaging: { mode: "parent" },
		});
		const a = source(alpha, "/root/alpha"),
			b = source(beta, "/root/beta"),
			rows = (items: unknown[]) =>
				cleanSubagentList({ items }, "home", vRoot).items;
		const [first, second] = rows([a, b]),
			text = 'Check "exact"\nlines';
		for (const [r, path] of [
			[first, "/root/alpha"],
			[second, "/root/beta"],
		] as const) {
			expect(r).toMatchObject({ name: "Review", canStop: false });
			expect(JSON.parse(forParentBody(r!, text).split("\n\n")[1]!)).toEqual({
				agent_path: path,
				message: text,
			});
		}
		for (const bad of [
			{ ...a, parentMessageRecipient: beta },
			{ ...a, parentMessagePath: "/root/../alpha" },
			{ ...a, parentSubId: `${vRoot}/sub:${hash(beta)}` },
			{ ...a, archived: true },
			{ ...a, parentMessagePath: undefined },
		]) {
			const row = rows([bad])[0];
			expect([row?.parentMessageRecipient, row?.parentMessagePath]).toEqual([
				undefined,
				undefined,
			]);
		}
	});

	test("Kimi parent relay uses finished root-owned child and records only parent receipt", () =>
		withDaemon(({ daemon, home }) =>
			withEnv({ KIMI_CODE_HOME: home }, async () => {
				const sessionId = "session_a0000000-0000-4000-8000-000000000001",
					parentId = `kimi:${sessionId}`,
					first = `${parentId}/sub:agent-0`,
					running = `${parentId}/sub:agent-1`,
					nested = `${parentId}/sub:agent-2`,
					dir = join(home, "sessions", "wd_workspace", sessionId),
					user = {
						kind: "human",
						login: "relay@example.invalid",
						node: "fixture",
						verified: true,
					} as const,
					agents: Record<string, object> = {};
				for (const [key, owner] of [
					["main", null],
					["agent-0", "main"],
					["agent-1", "main"],
					["agent-2", "agent-0"],
				] as const) {
					const homedir = join(dir, "agents", key);
					await mkdir(homedir, { recursive: true });
					agents[key] = {
						type: owner ? "sub" : "main",
						homedir,
						parentAgentId: owner,
					};
					if (owner)
						await writeFile(
							join(homedir, "wire.jsonl"),
							`${JSON.stringify({
								type: key === "agent-1" ? "turn.prompt" : "turn.ended",
								agentId: key,
								time: Date.now(),
							})}\n`,
						);
				}
				await writeFile(
					join(dir, "state.json"),
					JSON.stringify({ id: sessionId, agents }),
				);
				const root = await agentClient(
					registration({
						harness: "kimi",
						sessionId,
						cwd: "/work",
						meta: { acp: "1" },
					}),
				);
				try {
					const row = (
						await daemon.service.subagents.list(parentId)
					).items.find((c) => c.id === first)!;
					expect(row).toMatchObject({
						parentMessageRecipient: "agent-0",
						messaging: { mode: "parent" },
					});
					const peer = (r: string) =>
						cleanSubagentList(
							{ items: [{ ...row, parentMessageRecipient: r }] },
							"fixture",
							parentId,
						).items[0]!;
					expect([
						peer("agent-0").parentMessageRecipient,
						peer("agent-1").parentMessageRecipient,
					]).toEqual(["agent-0", undefined]);
					for (const [ids, viaParent] of [
						[[running], true],
						[[nested], true],
						[[first], false],
					] as const)
						await expect(
							daemon.service.app.send(user, {
								ids: [...ids],
								body: "nope",
								viaParent,
							}),
						).rejects.toMatchObject({ code: "subagent_unreachable" });

					const body = 'Keep the previous result\n"exact text"',
						sent = await daemon.service.app.send(user, {
							ids: [first],
							body,
							viaParent: true,
						});
					if (!("receipts" in sent)) throw new Error("Expected a send result");
					expect([
						sent.receipts.map((e) => e.agentId),
						sent.message.body,
					]).toEqual([[parentId], forParentBody(peer("agent-0"), body)]);
					expect(JSON.parse(sent.message.body.split("\n\n").at(-1)!)).toEqual({
						resume: "agent-0",
						description: "Continue the existing task",
						prompt: body,
					});
					await until(() => root.pushes.length === 1);
					expect(daemon.store.receipt(sent.message.id, first)).toBeNull();
				} finally {
					root.client.close();
				}
			}),
		));
});
