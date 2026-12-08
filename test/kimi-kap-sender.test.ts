import { expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { AcpChildren } from "../src/harnesses/acp-children.ts";
import { acpTranscriptPath } from "../src/harnesses/acp-transcript.ts";
import {
	stageKapRead,
	stageKapReply,
	stageKapSend,
} from "../src/harnesses/kimi-kap-send-cli.ts";
import {
	KimiKapSender,
	type KimiSendConfirmation,
} from "../src/harnesses/kimi-kap-sender.ts";
import {
	kimiKapSendHint,
	kimiKapVisibleCommand,
	kimiKapVisibleText,
} from "../src/harnesses/kimi-kap-visible.ts";
import { parsePush } from "../src/push-frame.ts";
import type { Message } from "../src/types.ts";
import {
	agentClient,
	registration,
	rejectionOf,
	startDaemon,
} from "./helpers.ts";

test("display removes only the complete generated send hint and exact tool ticket", () => {
	const ticket = `abc123.${"f".repeat(32)}`,
		hint = kimiKapSendHint(ticket);
	expect(kimiKapVisibleText(hint)).toBe("");
	expect(kimiKapVisibleText(`original\n\n${hint}`)).toBe("original");
	expect(kimiKapVisibleText(`${hint} and more`)).toBe(`${hint} and more`);
	expect(
		kimiKapVisibleCommand(`pulsar agent-send ${ticket} pi:one hello`),
	).toBe("pulsar agent-send [ticket] pi:one hello");
	expect(kimiKapVisibleCommand(`echo ${ticket}`)).toBe(`echo ${ticket}`);
});

test("only a completed Bash receipt in the issuing Kimi prompt can send its sealed content", async () => {
	const rootId = `session_${randomUUID()}`,
		prompt = randomUUID(),
		agent = "agent-0",
		to = "pi:target",
		body = "send this",
		calls: KimiSendConfirmation[] = [];
	const sender = new KimiKapSender(async (request) => calls.push(request));
	try {
		const blocks = await sender.prepare(rootId, agent, prompt, [
			{ type: "text", text: "Begin" },
		]);
		const hint = blocks.at(-1)!;
		if (hint.type !== "text") throw Error("missing ticket");
		const ticket = hint.text.match(
			/agent-send ([a-zA-Z0-9]{6}\.[a-f0-9]{32}) /,
		)![1]!;
		const receipt = await stageKapSend(ticket, to, body);
		const user = { type: "user_message", prompt_ids: [prompt] };
		const tool = {
			type: "tool_call",
			name: "Bash",
			input: { command: `pulsar agent-send ${ticket} '${to}' '${body}'` },
			status: "ended",
			outcome: "completed",
			output: `${receipt}\n`,
		};
		const turn = { items: [user, tool] };
		await sender.observe(rootId, "agent-1", turn);
		await sender.observe(`session_${randomUUID()}`, agent, turn);
		await sender.observe(rootId, agent, {
			items: [{ ...user, prompt_ids: ["later"] }, tool],
		});
		await sender.observe(rootId, agent, {
			items: [user, { ...tool, name: "Read" }],
		});
		await sender.observe(rootId, agent, {
			items: [user, { ...tool, type: "assistant_message" }],
		});
		await sender.observe(rootId, agent, {
			items: [user, { ...tool, outcome: "failed" }],
		});
		await sender.observe(rootId, agent, {
			items: [user, { ...tool, input: { command: `echo ${receipt}` } }],
		});
		await sender.observe(rootId, agent, {
			items: [
				user,
				{
					...tool,
					input: {
						command: tool.input.command.replace("pi:target", "pi:sibling"),
					},
				},
			],
		});
		expect(calls).toEqual([]);
		await Promise.all([
			sender.observe(rootId, agent, turn),
			sender.observe(rootId, agent, turn),
		]);
		expect(calls).toEqual([{ rootId, agent, ticket, to, body }]);
		await expect(stageKapSend(ticket, to, body)).rejects.toThrow();
	} finally {
		await sender.close();
	}
});

test("read results require the exact actor, prompt, and Bash receipt, and never reach the shell", async () => {
	const rootId = `session_${randomUUID()}`;
	const prompt = randomUUID();
	const agent = "agent-0";
	const secret = "ONLY THIS ACTOR";
	const calls: KimiSendConfirmation[] = [];
	const sender = new KimiKapSender(async (request) => {
		calls.push(request);
		return { text: secret };
	});
	try {
		const ticketFor = async (sendOnly: boolean) => {
			const [hint] = await sender.prepare(rootId, agent, prompt, [], sendOnly);
			if (hint?.type !== "text") throw Error("missing hint");
			expect(kimiKapVisibleText(hint.text)).toBe("");
			return hint.text.match(/agent-send ([a-zA-Z0-9]{6}\.[a-f0-9]{32}) /)![1]!;
		};
		const ticket = await ticketFor(false);
		const output = await stageKapRead(ticket, "list");
		expect(output).toMatch(/^Pulsar Read pending: [0-9a-f]{32}$/);
		expect(output).not.toContain(secret);
		const command = `pulsar agent-list ${ticket}`;
		expect(kimiKapVisibleCommand(command)).toBe("pulsar agent-list [ticket]");
		const tool = {
			type: "tool_call",
			name: "Bash",
			input: { command },
			status: "ended",
			outcome: "completed",
			output,
		};
		const user = { type: "user_message", prompt_ids: [prompt] };
		expect(
			await sender.observe(rootId, "agent-1", { items: [user, tool] }),
		).toEqual([]);
		expect(
			await sender.observe(rootId, agent, {
				items: [{ ...user, prompt_ids: ["other"] }, tool],
			}),
		).toEqual([]);
		expect(
			await sender.observe(rootId, agent, {
				items: [
					user,
					{ ...tool, input: { command: command.replace("list", "inbox") } },
				],
			}),
		).toEqual([]);
		expect(
			await sender.observe(rootId, agent, {
				items: [user, { ...tool, input: { command: `${command}; true` } }],
			}),
		).toEqual([]);
		expect(calls).toEqual([]);
		const results = await Promise.all([
			sender.observe(rootId, agent, { items: [user, tool] }),
			sender.observe(rootId, agent, { items: [user, tool] }),
		]);
		expect(results.flat()).toEqual([
			{
				agent,
				text: secret,
				resultId: output.replace("Pulsar Read pending: ", "pulsar-kap-read-"),
			},
		]);
		expect(calls).toEqual([{ rootId, agent, ticket, kind: "list" }]);
		await expect(stageKapRead(ticket, "list")).rejects.toThrow();
		const next = { kind: "list", after: "pi:next" } as const;
		const [pageHint] = await sender.prepare(
			rootId,
			agent,
			prompt,
			[],
			true,
			next,
		);
		if (pageHint?.type !== "text") throw Error("missing page hint");
		expect(kimiKapVisibleText(pageHint.text)).toBe("");
		const pageTicket = pageHint.text.match(
			/agent-send ([a-zA-Z0-9]{6}\.[a-f0-9]{32}) /,
		)![1]!;
		await expect(
			stageKapRead(pageTicket, "inbox", next.after),
		).rejects.toThrow();
		await expect(
			stageKapRead(pageTicket, "list", "pi:sibling"),
		).rejects.toThrow();
		const nextOutput = await stageKapRead(pageTicket, "list", next.after);
		expect(
			await sender.observe(rootId, agent, {
				items: [
					user,
					{
						...tool,
						output: nextOutput,
						input: {
							command: `pulsar agent-list ${pageTicket} --after ${next.after}`,
						},
					},
				],
			}),
		).toHaveLength(1);

		const sendOnly = await ticketFor(true);
		await expect(stageKapRead(sendOnly, "inbox")).rejects.toThrow();
		expect(await stageKapSend(sendOnly, "pi:real", "Hello")).toMatch(
			/^Pulsar Send pending: /,
		);
	} finally {
		await sender.close();
	}
});

test("Kimi reply receipt seals the exact incoming ID and body", async () => {
	const rootId = `session_${randomUUID()}`,
		prompt = randomUUID();
	const calls: KimiSendConfirmation[] = [];
	const sender = new KimiKapSender(async (request) => calls.push(request));
	try {
		const [hint] = await sender.prepare(rootId, "agent-0", prompt, [], true);
		if (hint?.type !== "text") throw Error("missing hint");
		const ticket = hint.text.match(
			/--actor-ticket ([a-zA-Z0-9]{6}\.[a-f0-9]{32}) /,
		)![1]!;
		const body = "tracked reply";
		const messageId = "m_right";
		const output = await stageKapReply(ticket, messageId, body);
		expect(output).toMatch(/^Pulsar Reply pending: [a-f0-9]{32}$/);
		const command = `pulsar reply --actor-ticket ${ticket} '${messageId}' '${body}'`;
		expect(kimiKapVisibleCommand(command)).toBe(
			"pulsar reply --actor-ticket [ticket] 'm_right' 'tracked reply'",
		);
		const observe = (literal: string) =>
			sender.observe(rootId, "agent-0", {
				items: [
					{ type: "user_message", prompt_ids: [prompt] },
					{
						type: "tool_call",
						name: "Bash",
						status: "ended",
						outcome: "completed",
						input: { command: literal },
						output,
					},
				],
			});
		await observe(command.replace("m_right", "m_wrong"));
		await observe(command.replace(body, "changed"));
		expect(calls).toEqual([]);
		await observe(command);
		await observe(command);
		expect(calls).toEqual([
			{ rootId, agent: "agent-0", ticket, kind: "reply", messageId, body },
		]);
	} finally {
		await sender.close();
	}
});

test("Kimi send attests the exact staged priority and reply flag", async () => {
	const rootId = `session_${randomUUID()}`,
		prompt = randomUUID(),
		agent = "agent-0";
	const calls: KimiSendConfirmation[] = [];
	const sender = new KimiKapSender(async (request) => calls.push(request));
	try {
		const [hint] = await sender.prepare(rootId, agent, prompt, []);
		if (hint?.type !== "text") throw Error("missing hint");
		const ticket = hint.text.match(
			/agent-send ([a-zA-Z0-9]{6}\.[a-f0-9]{32}) /,
		)![1]!;
		await expect(
			stageKapSend(ticket, "pi:target", "one", "invalid"),
		).rejects.toThrow();
		const output = await stageKapSend(
			ticket,
			"pi:target",
			"one",
			"urgent",
			true,
		);
		const command = `pulsar send --actor-ticket ${ticket} -p urgent --expect-reply pi:target one`;
		const observe = (command: string) =>
			sender.observe(rootId, agent, {
				items: [
					{ type: "user_message", prompt_ids: [prompt] },
					{
						type: "tool_call",
						name: "Bash",
						status: "ended",
						outcome: "completed",
						input: { command },
						output,
					},
				],
			});
		await observe(command.replace("urgent", "normal"));
		await observe(command.replace(" --expect-reply", ""));
		expect(calls).toEqual([]);
		await observe(command);
		expect(calls).toEqual([
			{
				rootId,
				agent,
				ticket,
				to: "pi:target",
				body: "one",
				priority: "urgent",
				expectReply: true,
			},
		]);
	} finally {
		await sender.close();
	}
});

test("expired Kimi sends leave no live claim or delivery", async () => {
	const rootId = `session_${randomUUID()}`,
		prompt = randomUUID(),
		calls: KimiSendConfirmation[] = [];
	const sender = new KimiKapSender(async (request) => calls.push(request));
	const clock = spyOn(Date, "now");
	const at = Date.now();
	try {
		const [hint] = await sender.prepare(rootId, "main", prompt, []);
		if (hint?.type !== "text") throw Error("missing ticket");
		const ticket = hint.text.match(
			/agent-send ([a-zA-Z0-9]{6}\.[a-f0-9]{32}) /,
		)![1]!;
		const output = await stageKapSend(ticket, "pi:test", "one");
		clock.mockReturnValue(at + 301000);
		await sender.observe(rootId, "main", {
			items: [
				{ type: "user_message", prompt_ids: [prompt] },
				{
					type: "tool_call",
					name: "Bash",
					status: "ended",
					outcome: "completed",
					input: { command: `pulsar agent-send ${ticket} pi:test one` },
					output,
				},
			],
		});
		expect(calls).toEqual([]);
		await expect(stageKapSend(ticket, "pi:test", "two")).rejects.toThrow();
	} finally {
		clock.mockRestore();
		await sender.close();
	}
});

test("Kimi's owning connection commits once under the exact child sender and target ID", async () => {
	const { daemon, cleanup } = await startDaemon();
	const rootId = `session_${randomUUID()}`,
		reg = registration({
			harness: "kimi",
			sessionId: rootId,
			meta: { acp: "1", kimiKap: "1" },
		});
	const owner = await agentClient(reg),
		other = await agentClient(registration()),
		sibling = await agentClient(
			registration({
				harness: "kimi",
				sessionId: `session_${randomUUID()}`,
				meta: { acp: "1", kimiKap: "1" },
			}),
		);
	try {
		const children = new AcpChildren("kimi", rootId, () => {});
		await mkdir(dirname(acpTranscriptPath("kimi", rootId)), {
			recursive: true,
		});
		for (const agent of ["agent-0", "agent-1"])
			children.update(
				rootId,
				{
					sessionUpdate: "subagent_update",
					sessionId: `${rootId}/agents/${agent}`,
					title: agent,
					state: { state: "running" },
				},
				() => {},
			);
		await children.flush();
		await daemon.service.subagents.refresh(owner.agent.id);
		const rows = (await daemon.service.subagents.list(owner.agent.id)).items;
		const child = rows.find((r) => r.name === "agent-0")!;
		const otherChild = rows.find((r) => r.name === "agent-1")!;
		for (const [recipient, body] of [
			[child, "ONLY FOR CHILD ZERO"],
			[otherChild, "SIBLING SECRET"],
			[owner.agent, "PARENT SECRET"],
		] as const) {
			const id = randomUUID();
			daemon.service.store.addMessage({
				id,
				threadId: id,
				fromId: other.agent.id,
				fromName: other.agent.name,
				to: recipient.id,
				body,
				priority: "normal",
				replyTo: null,
				expectReply: false,
				createdAt: Date.now(),
			});
			daemon.service.store.setReceipt({
				messageId: id,
				agentId: recipient.id,
				agentName: recipient.name,
				state: "queued",
				via: null,
				detail: null,
				updatedAt: Date.now(),
			});
		}
		const read = {
			rootId,
			agent: "agent-0",
			ticket: `abc123.${"b".repeat(32)}`,
			kind: "inbox",
		};
		const readActor = (r: typeof read) =>
			owner.client.call<{ text: string }>("kimi.send.confirm", r);
		await expect(
			sibling.client.call("kimi.send.confirm", read),
		).rejects.toThrow();
		await expect(readActor({ ...read, agent: "agent-98" })).rejects.toThrow();
		const inbox = await readActor(read);
		expect(inbox.text).toContain("ONLY FOR CHILD ZERO");
		expect(inbox.text).not.toContain("SIBLING SECRET");
		expect(inbox.text).not.toContain("PARENT SECRET");
		expect(daemon.service.store.unreadCount(child.id)).toBe(1);
		const roster = await readActor({ ...read, kind: "list" });
		expect(roster.text).toContain(other.agent.id);
		expect(roster.text).not.toContain("SECRET");

		const participants = await Promise.all(
			Array.from({ length: 42 }, (_, i) =>
				agentClient(
					registration({ sessionId: `wide-${String(i).padStart(2, "0")}` }),
				),
			),
		);
		try {
			type Roster = { agents: { id: string }[]; next?: string };
			type Inbox = {
				messages: { id: string; body: string; offset: number }[];
				next?: string;
			};
			const page = async <T>(kind: "list" | "inbox", after?: string) => {
				const result = await owner.client.call<{ text: string; next?: string }>(
					"kimi.send.confirm",
					{
						...read,
						kind,
						after,
					},
				);
				expect(Buffer.byteLength(result.text)).toBeLessThanOrEqual(6000);
				return JSON.parse(
					result.text.slice(result.text.indexOf("\n") + 1),
				) as T;
			};
			let rosterPage = await page<Roster>("list");
			expect(rosterPage.next).toBeTruthy();
			const ids = new Set<string>();
			for (let i = 0; ; i++) {
				expect(i).toBeLessThan(10);
				for (const entry of rosterPage.agents) {
					expect(ids.has(entry.id)).toBe(false);
					ids.add(entry.id);
				}
				if (!rosterPage.next) break;
				rosterPage = await page<Roster>("list", rosterPage.next);
			}
			expect(ids.has(child.id)).toBe(false);
			for (const entry of participants)
				expect(ids.has(entry.agent.id)).toBe(true);
			const base = daemon.service.store.unread(child.id)[0]!;
			const long = `${"a".repeat(799)}🟢${"\0".repeat(1750)}complete end`;
			const fixture = (
				id: string,
				body: string,
				target: typeof child,
				createdAt = base.createdAt,
			) => {
				daemon.service.store.addMessage({
					...base,
					id,
					to: target.id,
					body,
					createdAt,
				});
				daemon.service.store.setReceipt({
					messageId: id,
					agentId: target.id,
					agentName: target.name,
					state: "queued",
					via: null,
					detail: null,
					updatedAt: Date.now(),
				});
			};
			fixture("m_long", long, child);
			fixture("m_sibling_cursor", "SIBLING SECRET", otherChild);
			for (let n = 0; n < 13; n++)
				fixture(
					`m_queued-${String(n).padStart(2, "0")}`,
					`Entry ${n}`,
					child,
					base.createdAt + 1,
				);
			await expect(
				page<Inbox>("inbox", "m_sibling_cursor~2"),
			).rejects.toThrow();
			const pieces: string[] = [];
			const found = new Set<string>();
			let cursor: string | undefined;
			let size = 0;
			for (let i = 0; ; i++) {
				expect(i).toBeLessThan(15);
				const output: Inbox = await page("inbox", cursor);
				for (const entry of output.messages) {
					found.add(entry.id);
					if (entry.id !== "m_long") continue;
					expect(entry.offset).toBe(size);
					size += entry.body.length;
					pieces.push(entry.body);
				}
				cursor = output.next;
				if (!cursor) break;
			}
			expect(pieces.join("")).toBe(long);
			expect(found.size).toBe(15);
			expect(found.has("m_sibling_cursor")).toBe(false);
			expect(daemon.service.store.unreadCount(child.id)).toBe(15);
		} finally {
			for (const entry of participants) entry.client.close();
		}

		const original = daemon.service.store
			.unread(child.id)
			.find((m) => m.body === "ONLY FOR CHILD ZERO")!;
		const messageId = "m_child-reply-original";
		daemon.service.store.addMessage({ ...original, id: messageId });
		daemon.service.store.setReceipt({
			...daemon.service.store.receipt(original.id, child.id)!,
			messageId,
		});
		const reply = { ...read, kind: "reply", messageId, body: "Scoped reply" };
		const confirmReply = (agent: string) =>
			owner.client.call<{ message: Message }>("kimi.send.confirm", {
				...reply,
				agent,
			});
		expect((await rejectionOf(confirmReply("main"))).message).toContain(
			"not addressed",
		);
		expect((await rejectionOf(confirmReply("agent-1"))).message).toContain(
			"not addressed",
		);
		const [answer, repeated] = await Promise.all([
			confirmReply("agent-0"),
			confirmReply("agent-0"),
		]);
		expect(answer.message).toMatchObject({
			replyTo: messageId,
			threadId: original.threadId,
			fromId: child.id,
			to: other.agent.id,
		});
		expect(repeated.message.id).toBe(answer.message.id);
		expect(daemon.service.store.receipt(messageId, child.id)?.state).toBe(
			"replied",
		);

		const request = {
			rootId,
			agent: "agent-0",
			to: other.agent.id,
			body: "Sealed message",
			ticket: `abc123.${"a".repeat(32)}`,
		};
		const confirm = (r: typeof request) =>
			owner.client.call<{ message: Message }>("kimi.send.confirm", r);
		await rejectionOf(sibling.client.call("kimi.send.confirm", request));
		await rejectionOf(confirm({ ...request, agent: "agent-98" }));
		const [one, two] = await Promise.all([confirm(request), confirm(request)]);
		expect(one.message.id).toBe(two.message.id);
		expect(one.message).toMatchObject({
			fromId: child.id,
			to: other.agent.id,
			body: "Sealed message",
		});
		expect(
			other.pushes.filter((p) => p.message.id === one.message.id),
		).toHaveLength(1);
		expect(one.message.id).toBe(`m_ks${"a".repeat(32)}`);
		expect(
			parsePush(other.pushes.find((p) => p.message.id === one.message.id)!.text)
				?.messageId,
		).toBe(one.message.id);
		const history = await other.client.call("history", {
			query: one.message.id,
		});
		expect(history).toMatchObject({
			messages: [{ id: one.message.id, fromId: child.id }],
			receipts: [{ messageId: one.message.id, agentId: other.agent.id }],
		});
		for (const flags of [{ priority: "urgent" }, { expectReply: true }])
			await rejectionOf(confirm({ ...request, ...flags }));

		await rejectionOf(confirm({ ...request, body: "Changed" }));
		await rejectionOf(confirm({ ...request, agent: "agent-1" }));
		await rejectionOf(confirm({ ...request, to: sibling.agent.id }));
	} finally {
		owner.client.close();
		other.client.close();
		sibling.client.close();
		await daemon.stop();
		cleanup();
	}
});
