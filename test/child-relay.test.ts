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
	test("Claude and Vibe scope parent IDs and attachment/path forwarding strictly to matching children", () => {
		const cRoot = "claude:composed-parent";
		const target = "a47914b49fa0609eb";
		const sibling = "a02484b49fa0609eb";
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
		expect(make(sibling).parentMessageRecipient).toBeUndefined();
		expect(make(sibling).canForwardAttachments).toBeUndefined();
		expect(parentMessageRecipient(cRoot, target, target)).toBeUndefined();
		expect(forParentBody(make(target), "Check the earlier result")).toContain(
			`Use SendMessage with the target Claude agent ID "${target}" as \`to\``,
		);
		expect(
			forParentBody(make(sibling), "Check the earlier result"),
		).not.toContain(sibling);

		const vRoot = "mistral-vibe:private-root";
		const alpha = `child-${"a".repeat(24)}`;
		const beta = `child-${"b".repeat(24)}`;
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
		const a = source(alpha, "/root/alpha");
		const b = source(beta, "/root/beta");
		const rows = (items: unknown[]) =>
			cleanSubagentList({ items }, "home", vRoot).items;
		const [first, second] = rows([a, b]);
		const text = 'Check "exact"\nlines';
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
			{ ...a, parentMessagePath: "/root/.." },
			{ ...a, parentSubId: `${vRoot}/sub:${hash(beta)}` },
			{ ...a, archived: true },
			{ ...a, parentMessagePath: undefined },
		]) {
			const [r] = rows([bad]);
			expect(r?.parentMessageRecipient).toBeUndefined();
			expect(r?.parentMessagePath).toBeUndefined();
		}
	});

	test("Kimi parent relay uses finished root-owned child and records only parent receipt", () =>
		withDaemon(({ daemon, home }) =>
			withEnv({ KIMI_CODE_HOME: home }, async () => {
				const sessionId = "session_a0000000-0000-4000-8000-000000000001";
				const parentId = `kimi:${sessionId}`;
				const first = `${parentId}/sub:agent-0`;
				const running = `${parentId}/sub:agent-1`;
				const nested = `${parentId}/sub:agent-2`;
				const dir = join(home, "sessions", "wd_workspace", sessionId);
				const user = {
					kind: "human",
					login: "relay@example.invalid",
					node: "fixture",
					verified: true,
				} as const;
				const agents: Record<string, object> = {};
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
					expect(peer("agent-0").parentMessageRecipient).toBe("agent-0");
					expect(peer("agent-1").parentMessageRecipient).toBeUndefined();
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

					const body = 'Keep the previous result\n"exact text"';
					const sent = await daemon.service.app.send(user, {
						ids: [first],
						body,
						viaParent: true,
					});
					if (!("receipts" in sent)) throw new Error("Expected a send result");
					expect(sent.receipts.map((e) => e.agentId)).toEqual([parentId]);
					expect(sent.message.body).toBe(forParentBody(peer("agent-0"), body));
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
