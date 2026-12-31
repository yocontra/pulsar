import { receiptLabel } from "../receipt-label.ts";
import { obj, asStr as str } from "./shared.ts";

export const PULSAR_TOOLS = [
	"list_agents",
	"inspect_agent",
	"send",
	"respond",
	"wait",
	"inbox",
	"set_identity",
	"manage_agent",
	"who",
	"ask",
	"reply",
	"ack",
	"done",
	"nack",
	"history",
	"whoami",
] as const;

export type PulsarTool = (typeof PULSAR_TOOLS)[number];

const TOOLS = new Set<string>(PULSAR_TOOLS);

export function pulsarTool(name: string): PulsarTool | null {
	const m = /^(?:mcp__?)?pulsar(?:__|_|\.)([a-z_]+)$/i.exec(name);
	if (!m) return null;
	const tool = m[1]!.toLowerCase().replace(/^_+/, "");
	return TOOLS.has(tool) ? (tool as PulsarTool) : null;
}

const rec = (v: unknown): Record<string, unknown> =>
	obj(v) ??
	(typeof v === "string" && v.trim().startsWith("{") ? parseObject(v) : {});

function parseObject(s: string): Record<string, unknown> {
	try {
		return obj(JSON.parse(s)) ?? {};
	} catch {
		return {};
	}
}

const strings = (v: unknown): string[] =>
	Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

export interface PulsarAgent {
	name: string;
	harness?: string;
	id?: string;
	activity?: string;
	status?: string;
}

export interface Recipient {
	label: string;
	agent?: string;
	selector?: string;
}

const RECIPIENT_KEY_TEXT: Record<string, (v: string) => string> = {
	project: (v) => `on ${v}`,
	machine: (v) => `on ${v}`,
	branch: (v) => `on branch ${v}`,
	status: (v) => (v === "idle" ? "who is idle" : `who is ${v}`),
	model: (v) => `running ${v}`,
};

export function recipients(to: string): Recipient[] {
	const raw = to.trim();
	if (!raw) return [];
	if (
		raw === "operator" ||
		raw.startsWith("operator:") ||
		raw.startsWith("room:")
	)
		return [{ label: raw }];
	const t = raw.startsWith("select:")
		? raw.slice(7).trim()
		: raw.startsWith("agent:")
			? raw.slice(6).trim()
			: raw;
	if (!t) return [];
	if (t === "*") return [{ label: "everyone", selector: "*" }];
	if (!t.includes("=")) return [{ label: t, agent: t }];
	const parts: string[] = [];
	let who = "everyone";
	for (const term of t.split(/\s+/).filter(Boolean)) {
		const [k = "", v = ""] = term.split("=");
		const key = k.toLowerCase();
		if (key === "harness") who = `every ${v} agent`;
		else
			parts.push(
				Object.hasOwn(RECIPIENT_KEY_TEXT, key)
					? RECIPIENT_KEY_TEXT[key]!(v)
					: `tagged ${k}:${v}`,
			);
	}
	return [{ label: [who, ...parts].join(" "), selector: t }];
}

const PRIORITY_LABELS: Record<string, string> = {
	urgent: "Urgent",
	normal: "Next turn",
	fyi: "Don't wake",
};

export const priorityLabel = (p: string | undefined): string | undefined =>
	p && Object.hasOwn(PRIORITY_LABELS, p) ? PRIORITY_LABELS[p] : undefined;

export function resultBody(text: string): string {
	return text
		.replace(/\n*📨 \d+ unread Pulsar messages?:.*$/s, "")
		.replace(/\nYou are [^\n]+ \([^\n)]+\)\.\s*$/, "")
		.trim();
}

export function errorMessage(text: string): string {
	const t = text
		.trim()
		.replace(/^pulsar:\s*/i, "")
		.replace(/^MCP error -?\d+:\s*/i, "");
	const q = t.replace(/"([^"\n]*)"/g, "\u201c$1\u201d");
	return q.charAt(0).toUpperCase() + q.slice(1);
}

/** Pulsar prints an agent name or ID as an `agent:` address. */
const bare = (address: string) => address.replace(/^agent:/, "");

export interface Receipt {
	name: string;
	state: string;
	detail?: string;
}

function parseReceipts(text: string): Receipt[] {
	const out: Receipt[] = [];
	for (const line of text.split("\n")) {
		const m =
			/^- (.+?): ([a-z]+)(?: · attempt \d+)?(?: via \S+)?(?: \((.*)\))?$/.exec(
				line.trim(),
			);
		if (m)
			out.push({
				name: m[1]!.replace(/^agent:/, ""),
				state: receiptLabel({ state: m[2]!, detail: m[3] }),
				...(m[3] ? { detail: m[3] } : {}),
			});
	}
	return out;
}

const REACHED = new Set(["delivered", "read", "replied", "done", "acked"]);

export function receiptSummary(receipts: Receipt[]): string[] {
	if (!receipts.length) return [];
	const counts = new Map<string, number>();
	let reached = 0;
	for (const r of receipts) {
		if (REACHED.has(r.state)) reached++;
		else counts.set(r.state, (counts.get(r.state) ?? 0) + 1);
	}
	const out = reached ? [`delivered to ${reached}`] : [];
	for (const [state, n] of counts)
		out.push(state === "sent" ? `sent to ${n}` : `${n} ${state}`);
	return out;
}

export interface PulsarMessage {
	id: string;
	from: PulsarAgent;
	body: string;
	ago?: string;
	priority?: string;
	wantsReply?: boolean;
	replyTo?: string;
}

export function parseMessages(text: string): PulsarMessage[] {
	const out: PulsarMessage[] = [];
	let cur: PulsarMessage | null = null;
	for (const line of text.split("\n")) {
		const head =
			/^- (\S+) · from (.+?)(?: \[([^\]]+)\])? · (\d+[smhd] ago)(.*)$/.exec(
				line,
			);
		if (head) {
			const rest = head[5] ?? "";
			const prio = / · (urgent|fyi)\b/.exec(rest)?.[1];
			const replyTo = / · reply to (\S+)/.exec(rest)?.[1];
			cur = {
				id: head[1]!,
				from: {
					name: head[2]!.replace(/^agent:/, ""),
					...(head[3] && { harness: head[3] }),
				},
				body: "",
				ago: head[4]!,
				...(prio && { priority: prio }),
				...(rest.includes("wants a reply") && { wantsReply: true }),
				...(replyTo && { replyTo }),
			};
			out.push(cur);
			continue;
		}
		if (!cur) continue;
		if (line.startsWith("  "))
			cur.body = cur.body ? `${cur.body}\n${line.slice(2)}` : line.slice(2);
		else cur = null;
	}
	return out;
}

export function parseAgents(text: string): {
	agents: PulsarAgent[];
	total: number;
	empty?: string;
} {
	const t = resultBody(text);
	const none = /^(No live agents match "[^"]*"\.|Nobody matches .*)$/s.exec(t);
	if (none) return { agents: [], total: 0, empty: none[1]!.split("\n")[0] };
	const agents: PulsarAgent[] = [];
	let cur: PulsarAgent | null = null;
	for (const line of t.split("\n")) {
		const list = /^- (.+?) · \[([^\]]+)\](.*)$/.exec(line);
		if (list) {
			const bits = (list[3] ?? "")
				.split(" · ")
				.map((b) => b.trim().replace(/^idle \d+[smhd]$/, "idle"));
			const status = bits.find((b) =>
				/^(idle|busy|working|needs-you|waiting|offline|gone|unknown)$/.test(b),
			);
			const id = bits.find((b) => b.startsWith("id="))?.slice(3);
			cur = {
				name: bare(list[1]!),
				harness: list[2]!,
				...(status && { status }),
				...(id && { id: bare(id) }),
			};
			agents.push(cur);
			continue;
		}
		const who = /^- (.+?) \(([^)\s]+)\)(?: .*)? \[([^\]]+)\]$/.exec(line);
		if (who) {
			const id = bare(who[2]!);
			const harness = /^([a-z][a-z-]*):/.exec(id)?.[1];
			cur = {
				name: bare(who[1]!),
				id,
				status: who[3]!,
				...(harness && { harness }),
			};
			agents.push(cur);
			continue;
		}
		if (!cur) continue;
		const doing = /^\s+doing: (.*)$/.exec(line);
		if (doing) cur.activity = doing[1]!;
		const id = /^\s+id: (\S+)$/.exec(line);
		if (id) cur.id = id[1]!;
	}
	const header = /^(\d+) agents? \(/.exec(t);
	const more = /\n\((\d+) more\)\s*$/.exec(t);
	const total = header
		? Number(header[1])
		: agents.length + (more ? Number(more[1]) : 0);
	return { agents, total };
}

export function parseIdentity(text: string): {
	name?: string;
	id?: string;
	harness?: string;
	activity?: string;
	tags: string[];
	unread?: number;
} {
	const t = resultBody(text);
	const me = /You are (.+?) \(([^)]+)\)/.exec(t);
	const field = (k: string) => {
		const v = new RegExp(`^${k}: (.*)$`, "m").exec(t)?.[1]?.trim();
		return v && v !== "-" ? v : undefined;
	};
	const tags = field("tags");
	const unread = field("unread");
	const harness = field("harness");
	const activity = field("activity");
	return {
		...(me && { name: bare(me[1]!), id: bare(me[2]!) }),
		...(harness && { harness }),
		...(activity && { activity }),
		tags: tags ? tags.split(/,\s*/).filter(Boolean) : [],
		...(unread !== undefined && { unread: Number(unread) }),
	};
}

export interface SendOutcome {
	messageId?: string;
	receipts: Receipt[];
	summary?: string[];
	reply?: { from: string; body: string; id?: string };
	timedOut?: boolean;
	terminal?:
		| "declined"
		| "refused"
		| "done without a reply"
		| "given up"
		| "withdrawn"
		| "unconfirmed";
}

const NACK_TERMINAL: Record<string, NonNullable<SendOutcome["terminal"]>> = {
	"was refused": "refused",
	"was marked done without a reply": "done without a reply",
	"was withdrawn by the operator": "withdrawn",
	"was given up on": "given up",
	"has unconfirmed delivery": "unconfirmed",
};

export function parseSend(text: string): SendOutcome {
	const t = resultBody(text);
	const reply = /^Reply from (.+?):\n([\s\S]*?)(?:\n\(message (\S+)\))?$/.exec(
		t,
	);
	if (reply)
		return {
			receipts: [],
			reply: {
				from: bare(reply[1]!),
				body: reply[2]!,
				...(reply[3] && { id: reply[3] }),
			},
		};
	const none =
		/^No reply to (\S+) within \d+s\. Delivery:\n([\s\S]*?)(?:\nA later reply|$)/.exec(
			t,
		);
	if (none)
		return {
			messageId: none[1]!,
			receipts: parseReceipts(none[2]!),
			timedOut: true,
		};
	const nack =
		/^(\S+) (was declined|was refused|was marked done without a reply|was given up on|was withdrawn by the operator|has unconfirmed delivery): ([\s\S]*)$/.exec(
			t,
		);
	if (nack) {
		const receipts = parseReceipts(nack[3]!);
		return {
			messageId: nack[1]!,
			receipts,
			terminal:
				NACK_TERMINAL[nack[2]!] ??
				(receipts.some((r) => r.state === "unconfirmed")
					? "unconfirmed"
					: "declined"),
		};
	}
	const bulk = /^Sent (\S+) to \d+ agents \(([^)]+)\)(?:\.|:\n([\s\S]*))$/.exec(
		t,
	);
	if (bulk)
		return {
			messageId: bulk[1]!,
			receipts: bulk[3] ? parseReceipts(bulk[3]) : [],
			summary: bulk[2]!.split(/,\s*/).filter(Boolean),
		};
	const sent =
		/^(?:Sent|Replied with) (\S+?)(?: to \d+ agents?)?:\n([\s\S]*)$/.exec(t);
	return sent
		? { messageId: sent[1]!, receipts: parseReceipts(sent[2]!) }
		: { receipts: [] };
}

export interface WaitOutcome {
	timedOut?: boolean;
	message?: PulsarMessage;
	idle?: string;
	event?: string;
	receipts?: Receipt[];
}

export function parseWait(text: string): WaitOutcome {
	const t = resultBody(text);
	if (/^Nothing happened within \d+s\.$/.test(t)) return { timedOut: true };
	const idle = /^(.+) is idle\.$/.exec(t);
	if (idle) return { idle: bare(idle[1]!) };
	const ev = /^([a-z]+):\n([\s\S]*)$/.exec(t);
	if (ev) {
		const message = parseMessages(ev[2]!)[0];
		if (message) return { event: ev[1]!, message };
		const receipts = parseReceipts(ev[2]!);
		return {
			event:
				ev[1] === "nacked" && receipts.some((r) => r.state === "unconfirmed")
					? "unconfirmed"
					: ev[1]!,
			receipts,
		};
	}
	return { event: t.split("\n")[0] };
}

function spanText(ms: number) {
	const s = Math.max(0, Math.round(ms / 1000));
	return s < 60
		? `${s} s`
		: s < 3600
			? `${Math.round(s / 60)} min`
			: `${Math.round(s / 360) / 10} h`;
}

export const answeredId = (input: unknown) => str(rec(input).message_id);

export type RespondState = "reply" | "working" | "done" | "declined";

const RESPOND_STATES: Partial<Record<PulsarTool, RespondState>> = {
	reply: "reply",
	ack: "working",
	done: "done",
	nack: "declined",
};

export function respondState(
	tool: PulsarTool,
	input: unknown,
): RespondState | null {
	if (tool !== "respond") return RESPOND_STATES[tool] ?? null;
	const s = str(rec(input).state);
	return s === "reply" || s === "working" || s === "done" || s === "declined"
		? s
		: null;
}

const SENT_TEXT_FIELD: Partial<Record<PulsarTool, string>> = {
	send: "body",
	ask: "body",
	reply: "body",
	respond: "text",
	done: "result",
	nack: "reason",
};

export function sentText(tool: PulsarTool, input: unknown) {
	const key = SENT_TEXT_FIELD[tool];
	return key ? str(rec(input)[key]) : "";
}

export function identityChange(input: unknown) {
	const a = rec(input);
	const activity =
		typeof a.activity === "string"
			? a.activity
			: typeof a.summary === "string"
				? a.summary
				: undefined;
	const other = ["name", "model", "inbound", "cwd"].filter(
		(k) => typeof a[k] === "string" && (a[k] as string) !== "",
	);
	return {
		...(activity !== undefined && { activity }),
		tagsAdd: strings(a.tags_add),
		tagsRemove: strings(a.tags_remove),
		other,
	};
}

export interface LineChip {
	label: string;
	agent?: string;
	group?: boolean;
	harness?: string;
	id?: string;
}

export interface PulsarLine {
	tool: PulsarTool;
	verb: string;
	chips: LineChip[];
	text?: string;
	label?: string;
	facts: string[];
	answers?: string;
	error?: string;
}

const noun = (n: number, one: string, many = `${one}s`) =>
	`${n} ${n === 1 ? one : many}`;

export function describePulsar(
	tool: PulsarTool,
	input: unknown,
	o: { done: boolean; output?: string; isError?: boolean; ms?: number },
): PulsarLine {
	const a = rec(input);
	const out = o.output ?? "";
	const ran = o.done && !o.isError && !!out.trim();
	const error =
		o.done && o.isError && out.trim() ? errorMessage(out) : undefined;
	const res = (
		verb: string,
		extra: Partial<Omit<PulsarLine, "tool" | "error" | "verb">> = {},
	): PulsarLine => ({
		tool,
		chips: [],
		facts: [],
		...(error && { error }),
		verb,
		...extra,
	});
	switch (tool) {
		case "send":
		case "ask": {
			const awaits = tool === "ask" || a.await_reply === true;
			const chips = recipients(str(a.to)).map((r) => ({
				label: r.label,
				...(r.agent ? { agent: r.agent } : { group: true }),
			}));
			const p = str(a.priority) || (awaits ? "urgent" : "");
			const label = str(a.priority) || awaits ? priorityLabel(p) : undefined;
			const facts: string[] = [];
			if (!o.done) {
				if (awaits) facts.push("waiting for reply");
			} else if (ran) {
				const r = parseSend(out);
				if (r.reply) facts.push(`reply from ${r.reply.from}`);
				else if (r.timedOut)
					facts.push(
						`no reply in ${spanText((Number(a.timeout_seconds) || 120) * 1000)}`,
					);
				else if (r.terminal) facts.push(r.terminal);
				else facts.push(...(r.summary ?? receiptSummary(r.receipts)));
			}
			const verb =
				tool === "ask"
					? o.done
						? "Asked"
						: "Asking"
					: o.done
						? "Sent to"
						: "Sending to";
			return res(verb, { chips, ...(label && { label }), facts });
		}
		case "respond":
		case "reply":
		case "ack":
		case "done":
		case "nack": {
			const s = respondState(tool, input);
			const id = answeredId(input);
			const verb =
				s === "reply"
					? o.done
						? "Replied"
						: "Replying"
					: s === "working"
						? "Working on it"
						: s === "done"
							? o.done
								? "Marked done"
								: "Marking done"
							: s === "declined"
								? a.retry === true
									? "Declined (retry later)"
									: "Declined"
								: "Responded";
			const facts: string[] = [];
			if (ran) {
				if (s === "reply")
					facts.push(...receiptSummary(parseSend(out).receipts));
				const already = / is already (\w+)\.$/.exec(resultBody(out));
				if (already) facts.push(`already ${already[1]}`);
			}
			return res(verb, { ...(id && { answers: id }), facts });
		}
		case "wait": {
			const what = str(a.for) || "message";
			const chips: LineChip[] = [];
			let text: string | undefined;
			if (what.startsWith("idle:")) {
				const who = what.slice(5).replace(/^agent:/, "");
				chips.push({ label: who, agent: who });
				text = "to finish";
			} else
				text = what.startsWith("reply:")
					? "a reply"
					: what === "message"
						? "a message"
						: what;
			const facts: string[] = [];
			if (ran) {
				const w = parseWait(out);
				if (w.timedOut)
					facts.push(
						`timed out after ${spanText((Number(a.timeout_seconds) || 60) * 1000)}`,
					);
				else if (w.message)
					facts.push(
						`${w.event === "reply" ? "reply" : "message"} from ${w.message.from.name}`,
					);
				else if (w.idle) facts.push(`${w.idle} is idle`);
				else if (w.event) facts.push(w.event);
				if (!w.timedOut && o.ms !== undefined && o.ms >= 1000)
					facts.push(spanText(o.ms));
			}
			return res(o.done ? "Waited for" : "Waiting for", {
				chips,
				...(text && { text }),
				facts,
			});
		}
		case "list_agents":
		case "who": {
			const q = str(a.question).trim();
			const sel = str(a.selector).trim();
			const text =
				q ||
				(sel && sel !== "*" && sel !== "select:*"
					? recipients(sel)[0]?.label
					: undefined);
			let facts: string[] = [];
			if (ran) {
				const r = parseAgents(out);
				facts = [
					r.empty
						? q
							? "nobody matches"
							: "no agents"
						: noun(r.total, "agent"),
				];
			}
			return res(o.done ? "Looked up agents" : "Looking up agents", {
				...(text && { text }),
				facts,
			});
		}
		case "inbox":
		case "history": {
			const search = str(a.query);
			const thread = str(a.thread_id) || str(a.message_id);
			const facts: string[] = [];
			const chips: LineChip[] = [];
			let verb = search
				? o.done
					? "Searched messages for"
					: "Searching messages for"
				: thread
					? o.done
						? "Read thread"
						: "Reading thread"
					: o.done
						? "Read inbox"
						: "Reading inbox";
			if (ran) {
				const msgs = parseMessages(resultBody(out));
				const header = /^(\d+) message\(s\):/.exec(out.trim());
				const n = header ? Number(header[1]) : msgs.length;
				if (!search && !thread)
					verb = n ? `Read ${noun(n, "message")}` : "Read inbox";
				else facts.push(noun(n, "message"));
				if (!n && !search && !thread) facts.push("nothing new");
				const seen = new Set<string>();
				for (const m of msgs) {
					if (seen.has(m.from.name)) continue;
					seen.add(m.from.name);
					chips.push({
						label: m.from.name,
						agent: m.from.name,
						...(m.from.harness && { harness: m.from.harness }),
					});
				}
			}
			const text = search || thread;
			return res(verb, {
				chips: text ? [] : chips,
				...(text && { text }),
				facts,
			});
		}
		case "inspect_agent": {
			const target = (str(a.target) || str(a.agent_id)).replace(/^agent:/, "");
			const view = str(a.view) || (str(a.search) ? "search" : "summary");
			return res(o.done ? "Inspected" : "Inspecting", {
				chips: target ? [{ label: target, agent: target }] : [],
				facts: view ? [view] : [],
			});
		}
		case "manage_agent": {
			const action = str(a.action) || "manage";
			const target = str(a.target).replace(/^agent:/, "");
			const harness = str(a.harness);
			return res(`${action.charAt(0).toUpperCase()}${action.slice(1)}`, {
				chips: target ? [{ label: target, agent: target }] : [],
				facts: harness ? [harness] : [],
			});
		}
		case "set_identity":
		case "whoami": {
			const c = identityChange(input);
			const writes =
				tool === "set_identity" &&
				(c.activity !== undefined ||
					c.tagsAdd.length ||
					c.tagsRemove.length ||
					c.other.length);
			if (!writes)
				return res(o.done ? "Checked its identity" : "Checking its identity");
			const chips = c.tagsAdd.map((t) => ({ label: t }));
			if (c.activity !== undefined)
				return res(c.activity ? "Set status:" : "Cleared its status", {
					...(c.activity && { text: c.activity }),
					chips,
				});
			return res(
				c.tagsAdd.length || c.tagsRemove.length
					? "Tagged itself"
					: "Updated its identity",
				{
					chips,
					facts: c.tagsRemove.length
						? [`removed ${c.tagsRemove.join(", ")}`]
						: c.other.length && !c.tagsAdd.length
							? [c.other.join(", ")]
							: [],
				},
			);
		}
	}
}
