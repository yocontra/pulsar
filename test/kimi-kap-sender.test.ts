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

const ticketOf = (text: string) =>
	/(?:agent-send|--actor-ticket) ([a-zA-Z0-9]{6}\.[a-f0-9]{32}) /.exec(
		text,
	)![1]!;
const bash = (prompt: string, command: string, output: string) => ({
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

test("display strips exact generated hint & ticket only", () => {
	const t = `abc123.${"f".repeat(32)}`;
	const hint = kimiKapSendHint(t);
	expect([
		kimiKapVisibleText(hint),
		kimiKapVisibleText(`original\n\n${hint}`),
		kimiKapVisibleText(`${hint} and more`),
		kimiKapVisibleCommand(`pulsar agent-send ${t} pi:one hello`),
		kimiKapVisibleCommand(`echo ${t}`),
	]).toEqual([
		"",
		"original",
		`${hint} and more`,
		"pulsar agent-send [ticket] pi:one hello",
		`echo ${t}`,
	]);
});

test("sealed Bash receipts gate send, read, reply & expiry", async () => {
	const [rootId, prompt, agent, secret] = [
		`session_${randomUUID()}`,
		randomUUID(),
		"agent-0",
		"ONLY THIS ACTOR",
	];
	const calls: KimiSendConfirmation[] = [];
	const sender = new KimiKapSender(async (req) => {
		calls.push(req);
		return "kind" in req && req.kind === "list" ? { text: secret } : undefined;
	});
	const prep = async (sendOnly?: boolean) =>
		ticketOf(
			(
				(
					await sender.prepare(
						rootId,
						agent,
						prompt,
						[{ type: "text", text: "Begin" }],
						sendOnly,
					)
				).at(-1) as { text: string }
			).text,
		);

	try {
		const tSend = await prep();
		const rcpt = await stageKapSend(
			tSend,
			"pi:target",
			"send this",
			"urgent",
			true,
		);
		const cmd = `pulsar send --actor-ticket ${tSend} -p urgent --expect-reply pi:target 'send this'`;
		const valid = bash(prompt, cmd, `${rcpt}\n`);
		await sender.observe(rootId, "agent-1", valid);
		await sender.observe(
			rootId,
			agent,
			bash(prompt, cmd.replace("pi:target", "pi:sibling"), `${rcpt}\n`),
		);
		expect(calls).toEqual([]);
		await Promise.all([
			sender.observe(rootId, agent, valid),
			sender.observe(rootId, agent, valid),
		]);
		expect(calls).toEqual([
			{
				rootId,
				agent,
				ticket: tSend,
				to: "pi:target",
				body: "send this",
				priority: "urgent",
				expectReply: true,
			},
		]);

		calls.length = 0;
		const tRead = await prep(false);
		const readOut = await stageKapRead(tRead, "list");
		expect(readOut).not.toContain(secret);
		const readCmd = `pulsar agent-list ${tRead}`;
		expect(
			await sender.observe(
				rootId,
				agent,
				bash(prompt, `${readCmd}; true`, readOut),
			),
		).toEqual([]);
		const res = await Promise.all([
			sender.observe(rootId, agent, bash(prompt, readCmd, readOut)),
			sender.observe(rootId, agent, bash(prompt, readCmd, readOut)),
		]);
		expect(res.flat()).toEqual([
			{
				agent,
				text: secret,
				resultId: readOut.replace("Pulsar Read pending: ", "pulsar-kap-read-"),
			},
		]);

		calls.length = 0;
		const tRep = await prep(true);
		const repOut = await stageKapReply(tRep, "m_right", "tracked reply");
		await sender.observe(
			rootId,
			agent,
			bash(
				prompt,
				`pulsar reply --actor-ticket ${tRep} 'm_right' 'tracked reply'`,
				repOut,
			),
		);
		expect(calls).toEqual([
			{
				rootId,
				agent,
				ticket: tRep,
				kind: "reply",
				messageId: "m_right",
				body: "tracked reply",
			},
		]);

		calls.length = 0;
		const clock = spyOn(Date, "now");
		const at = Date.now();
		try {
			const tExp = await prep();
			const expOut = await stageKapSend(tExp, "pi:test", "one");
			clock.mockReturnValue(at + 301_000);
			await sender.observe(
				rootId,
				agent,
				bash(prompt, `pulsar agent-send ${tExp} pi:test one`, expOut),
			);
			expect(calls).toEqual([]);
		} finally {
			clock.mockRestore();
		}
	} finally {
		await sender.close();
	}
});

test("daemon kimi.send.confirm scopes actor, paginates byte-bounded, replies & commits", async () => {
	const { daemon, cleanup } = await startDaemon();
	const rootId = `session_${randomUUID()}`;
	const regKimi = (sessionId: string) =>
		agentClient(
			registration({
				harness: "kimi",
				sessionId,
				meta: { acp: "1", kimiKap: "1" },
			}),
		);
	const [owner, other, sibling] = await Promise.all([
		regKimi(rootId),
		agentClient(registration()),
		regKimi(`session_${randomUUID()}`),
	]);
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
		const [child, otherChild] = [
			rows.find((r) => r.name === "agent-0")!,
			rows.find((r) => r.name === "agent-1")!,
		];
		const addQ = (
			id: string,
			target: { id: string; name: string },
			body: string,
			createdAt = Date.now(),
		) => {
			daemon.service.store.addMessage({
				id,
				threadId: id,
				fromId: other.agent.id,
				fromName: other.agent.name,
				to: target.id,
				body,
				priority: "normal",
				replyTo: null,
				expectReply: false,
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
		addQ("m_cr", child, "ONLY FOR CHILD ZERO");
		addQ("m_sib", otherChild, "SIBLING SECRET");
		addQ(randomUUID(), owner.agent, "PARENT SECRET");

		const read = {
			rootId,
			agent: "agent-0",
			ticket: `abc123.${"b".repeat(32)}`,
			kind: "inbox",
		};
		await rejectionOf(sibling.client.call("kimi.send.confirm", read));
		await rejectionOf(
			owner.client.call("kimi.send.confirm", { ...read, agent: "agent-98" }),
		);
		const inbox = await owner.client.call<{ text: string }>(
			"kimi.send.confirm",
			read,
		);
		expect(inbox.text).toContain("ONLY FOR CHILD ZERO");
		expect(inbox.text).not.toContain("SECRET");

		const long = `${"a".repeat(799)}🟢${"\0".repeat(1750)}complete end`;
		addQ(
			"m_long",
			child,
			long,
			daemon.service.store.unread(child.id)[0]!.createdAt,
		);
		type Inbox = {
			messages: { id: string; body: string; offset: number }[];
			next?: string;
		};
		const page = async (after?: string) => {
			const r = await owner.client.call<{ text: string }>("kimi.send.confirm", {
				...read,
				after,
			});
			expect(Buffer.byteLength(r.text)).toBeLessThanOrEqual(6000);
			return JSON.parse(r.text.slice(r.text.indexOf("\n") + 1)) as Inbox;
		};
		await rejectionOf(page("m_sib~2"));
		const [pieces, found] = [[] as string[], new Set<string>()];
		for (let cur: string | undefined, size = 0; ; ) {
			const out = await page(cur);
			for (const e of out.messages) {
				found.add(e.id);
				if (e.id === "m_long") {
					expect(e.offset).toBe(size);
					size += e.body.length;
					pieces.push(e.body);
				}
			}
			cur = out.next;
			if (!cur) break;
		}
		expect([pieces.join(""), found.has("m_sib")]).toEqual([long, false]);

		const confirmReply = (ag: string) =>
			owner.client.call<{ message: Message }>("kimi.send.confirm", {
				...read,
				kind: "reply",
				messageId: "m_cr",
				body: "Scoped reply",
				agent: ag,
			});
		await rejectionOf(confirmReply("main"));
		const [ans, rep] = await Promise.all([
			confirmReply("agent-0"),
			confirmReply("agent-0"),
		]);
		expect([ans.message.replyTo, ans.message.fromId, rep.message.id]).toEqual([
			"m_cr",
			child.id,
			ans.message.id,
		]);
		expect(daemon.service.store.receipt("m_cr", child.id)?.state).toBe(
			"replied",
		);

		const req = {
			rootId,
			agent: "agent-0",
			to: `agent:${other.agent.id}`,
			body: "Sealed message",
			ticket: `abc123.${"a".repeat(32)}`,
		};
		const confirm = (r: typeof req) =>
			owner.client.call<{ message: Message }>("kimi.send.confirm", r);
		await rejectionOf(sibling.client.call("kimi.send.confirm", req));
		const [one, two] = await Promise.all([confirm(req), confirm(req)]);
		const pushed = other.pushes.filter((p) => p.message.id === one.message.id);
		expect([
			one.message.id,
			two.message.id,
			pushed.length,
			parsePush(pushed[0]!.text)?.messageId,
		]).toEqual([`m_ks${"a".repeat(32)}`, one.message.id, 1, one.message.id]);
		for (const bad of [
			{ priority: "urgent" },
			{ body: "Changed" },
			{ agent: "agent-1" },
		])
			await rejectionOf(confirm({ ...req, ...bad }));
	} finally {
		owner.client.close();
		other.client.close();
		sibling.client.close();
		await daemon.stop();
		cleanup();
	}
});
