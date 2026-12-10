import {
	agentAddr,
	laneAddr,
	operatorAddr,
	roomAddr,
	scheduleAddr,
} from "./address.ts";
import type {
	AskResponse,
	FleetStatus,
	LaneDetail,
	LaneSummary,
	RoomMessageInfo,
	RoomSummary,
	ScheduleInfo,
	ScheduleRunInfo,
	WorkflowInfo,
	WorkflowRunInfo,
} from "./http/wire.ts";
import { neutralizeHumanTag } from "./human-tag.ts";
import { receiptLabel, summarizeReceipts } from "./receipt-label.ts";
import { plainStyle, type Style } from "./style.ts";
import type {
	DeliveredMessage,
	Message,
	PublicAgent,
	Receipt,
} from "./types.ts";

/** "5s ago", "3m ago", "2h ago", "4d ago". */
export function ago(ms: number, now = Date.now()): string {
	const s = Math.max(0, Math.round((now - ms) / 1000));
	if (s < 60) return `${s}s ago`;
	if (s < 3600) return `${Math.round(s / 60)}m ago`;
	if (s < 86400) return `${Math.round(s / 3600)}h ago`;
	return `${Math.round(s / 86400)}d ago`;
}

/** Compact duration without "ago": "5s", "3m", "2h", "4d". */
function span(ms: number, now: number): string {
	const s = Math.max(0, Math.round((now - ms) / 1000));
	if (s < 60) return `${s}s`;
	if (s < 3600) return `${Math.round(s / 60)}m`;
	if (s < 86400) return `${Math.round(s / 3600)}h`;
	return `${Math.round(s / 86400)}d`;
}

function agentLine(a: PublicAgent, s: Style, now: number): string {
	const selfTags = a.tags.filter(
		(t) =>
			!/^(harness|project|branch|worktree|pr|issue|model|machine):/.test(t),
	);
	const pr = a.tags.find((t) => t.startsWith("pr:"))?.slice(3);
	const issue = a.tags.find((t) => t.startsWith("issue:"))?.slice(6);
	const worktree = a.tags.find((t) => t.startsWith("worktree:"))?.slice(9);
	const statusText =
		a.status === "idle" && now - a.lastSeen >= 60_000
			? `idle ${span(a.lastSeen, now)}`
			: a.status;
	const bits = [
		s.bold(agentAddr(a.name)),
		s.harness(a.harness),
		a.capabilities?.surface === "managed-acp" ? s.cyan("managed ACP") : null,
		a.capabilities?.host ? s.dim(`host=${a.capabilities.host}`) : null,
		a.project ? s.dim(`project=${a.project}`) : null,
		a.branch ? s.dim(`branch=${a.branch}`) : null,
		worktree ? s.dim(`worktree=${worktree}`) : null,
		pr ? s.dim(`pr=${pr}`) : null,
		issue ? s.dim(`issue=${issue}`) : null,
		a.model ? s.dim(`model=${a.model}`) : null,
		s.status(statusText),
		a.reach === "push" ? s.ok("push") : s.dim("pull-only"),
		selfTags.length ? s.dim(`tags=${selfTags.join(",")}`) : null,
		a.handedOffTo ? s.dim(`handed-off=${a.handedOffTo}`) : null,
		a.registered ? null : s.dim("(not running Pulsar)"),
		a.inbound !== "accept" ? s.warn(`inbound=${a.inbound}`) : null,
		s.id(`id=${agentAddr(a.id)}`),
	].filter(Boolean);
	const detail = a.activity || a.rollingSummary;
	const summaryNote =
		a.activity && a.rollingSummary && a.rollingSummary !== a.activity
			? `\n  ${s.dim("summary:")} ${a.rollingSummary}`
			: "";
	return `${s.dim("-")} ${bits.join(s.dim(" · "))}${detail ? `\n  ${s.dim(a.activity ? "doing:" : "summary:")} ${detail}` : ""}${summaryNote}`;
}

export function agentsText(
	agents: PublicAgent[],
	selector: string,
	s: Style = plainStyle,
): string {
	if (agents.length === 0) return s.dim(`No live agents match "${selector}".`);
	const now = Date.now();
	return `${s.heading(`${agents.length} agent${agents.length === 1 ? "" : "s"}`)} ${s.dim(`(${selector}):`)}\n${agents.map((a) => agentLine(a, s, now)).join("\n")}`;
}

export function fleetText(
	fleet: FleetStatus,
	view: "fleet" | "overlaps" | "limits" = "fleet",
): string {
	const lines: string[] = [];
	if (view === "fleet") {
		lines.push(
			`Machines (${fleet.machines.length}):`,
			...fleet.machines.map(
				(m) =>
					`- ${m.name} (${m.online ? "online" : "offline"}): ${m.totalAgents} agent${m.totalAgents === 1 ? "" : "s"}, ${m.busyAgents} busy${m.needsYou ? `, ${m.needsYou} needs-you` : ""}, load ${Math.round(m.loadRatio * 100)}%`,
			),
		);
	}
	if (view === "fleet" || view === "overlaps") {
		if (fleet.overlaps.length === 0) {
			lines.push("File overlaps: none across live projects.");
		} else {
			lines.push(
				`File overlaps (${fleet.overlaps.length}):`,
				...fleet.overlaps
					.slice(0, 20)
					.map(
						(o) =>
							`- [${o.project}] ${o.path} -> ${o.agents.map((a) => `${agentAddr(a.name)}@${a.machine}`).join(", ")}`,
					),
			);
		}
	}
	if (view === "fleet" || view === "limits") {
		const limits = fleet.limits?.limits ?? [];
		if (limits.length === 0) {
			lines.push("Harness limits: no quota telemetry recorded.");
		} else {
			lines.push(
				"Harness limits:",
				...limits.map((l) => {
					const pct = l.reached
						? "100% reached"
						: l.usedPercent !== null
							? `${Math.round(l.usedPercent)}% used`
							: "ok";
					return `- ${l.harness} (${l.machine}) ${l.label}: ${pct}`;
				}),
			);
		}
	}
	if (view === "fleet" && fleet.agents.length > 0) {
		lines.push(
			`Active summaries (${fleet.agents.length}):`,
			...fleet.agents
				.slice(0, 25)
				.map(
					(a) =>
						`- ${agentAddr(a.name)} [${a.state}] ${a.machine}${a.project ? `/${a.project}` : ""}${a.rollingSummary ? ` — ${a.rollingSummary}` : ""}`,
				),
		);
	}
	return lines.join("\n");
}

export function roomsText(rooms: RoomSummary[], s: Style = plainStyle): string {
	if (rooms.length === 0) return s.dim("No bus rooms.");
	return `${s.heading(`${rooms.length} room${rooms.length === 1 ? "" : "s"}`)}\n${rooms
		.map((r) => {
			const tail = r.latestMessage
				? ` · #${r.latestMessage.seq} ${r.latestMessage.fromName}: ${r.latestMessage.body.replace(/\n+/g, " ").slice(0, 80)}`
				: "";
			const goal = r.goal ? ` — ${r.goal.slice(0, 80)}` : "";
			return `- ${s.bold(roomAddr(r.slug))} [${r.kind}] ${r.title} (${r.memberCount} members, ${r.messageCount} msgs)${goal}${tail}`;
		})
		.join("\n")}`;
}

export function lanesText(lanes: LaneSummary[], s: Style = plainStyle): string {
	if (lanes.length === 0) return s.dim("No task lanes.");
	return `${s.heading(`${lanes.length} lane${lanes.length === 1 ? "" : "s"}`)}\n${lanes
		.map((l) => {
			const c = l.counts;
			const room = l.roomSlug ? ` · ${roomAddr(l.roomSlug)}` : "";
			const goal = l.goal ? ` — ${l.goal.slice(0, 80)}` : "";
			const extraCounts = [
				c.failed ? `${c.failed} failed` : "",
				c.cancelled ? `${c.cancelled} cancelled` : "",
			]
				.filter(Boolean)
				.join(", ");
			return `- ${s.bold(laneAddr(l.slug))} ${l.title} (${c.done}/${c.total} done, ${c.claimed} claimed, ${c.pending} pending${extraCounts ? `, ${extraCounts}` : ""})${room}${goal}`;
		})
		.join("\n")}`;
}

export function laneDetailText(
	detail: LaneDetail,
	s: Style = plainStyle,
): string {
	const { lane, tasks } = detail;
	const c = lane.counts;
	const extraCounts = [
		c.failed ? `${c.failed} failed` : "",
		c.cancelled ? `${c.cancelled} cancelled` : "",
	]
		.filter(Boolean)
		.join(", ");
	const lines = [
		`${s.heading(`${laneAddr(lane.slug)} — ${lane.title}`)} (${c.done}/${c.total} done, ${c.claimed} claimed, ${c.pending} pending${extraCounts ? `, ${extraCounts}` : ""})`,
	];
	if (lane.goal) lines.push(`Goal: ${lane.goal}`);
	if (lane.roomSlug) lines.push(`Room: ${roomAddr(lane.roomSlug)}`);
	if (tasks.length === 0) {
		lines.push(s.dim("No tasks yet."));
		return lines.join("\n");
	}
	for (const t of tasks) {
		const owner = t.ownerName ? ` @${t.ownerName}` : "";
		const deps = t.deps.length ? ` deps=[${t.deps.join(",")}]` : "";
		const files = t.files.length ? ` files=[${t.files.join(",")}]` : "";
		const updated = ` updated=${ago(t.updatedAt)}`;
		const extra = t.error
			? ` err="${t.error.slice(0, 4000)}"`
			: t.result
				? ` result="${t.result.slice(0, 4000)}"`
				: "";
		lines.push(
			`- [${t.status}] ${s.bold(t.id)} ${t.title} (p${t.priority})${owner}${deps}${files}${updated}${extra}`,
		);
		if (t.description) {
			lines.push(`  desc: ${t.description.slice(0, 4000)}`);
		}
	}
	if (detail.warnings?.length) {
		lines.push(`Warnings (${detail.warnings.length}):`);
		for (const w of detail.warnings) lines.push(`! ${w}`);
	}
	return lines.join("\n");
}

export function workflowsText(
	items: WorkflowInfo[],
	runs: WorkflowRunInfo[] = [],
	s: Style = plainStyle,
): string {
	const out: string[] = [];
	if (items.length === 0) out.push(s.dim("No workflows found."));
	else {
		out.push(
			s.heading(`${items.length} workflow${items.length === 1 ? "" : "s"}`),
		);
		for (const w of items) {
			out.push(
				`- ${s.bold(`workflow:${w.name}`)}${w.description ? ` — ${w.description}` : ""}`,
			);
		}
	}
	if (runs.length > 0) {
		out.push(s.heading(`Recent runs (${runs.length})`));
		for (const r of runs.slice(0, 10)) {
			out.push(
				`- [${r.status}] ${r.id} workflow:${r.name} (${ago(r.startedAt)})`,
			);
		}
	}
	return out.join("\n");
}

export function schedulesText(
	schedules: ScheduleInfo[],
	s: Style = plainStyle,
): string {
	if (schedules.length === 0) return s.dim("No schedules.");
	return `${s.heading(`${schedules.length} schedule${schedules.length === 1 ? "" : "s"}`)}\n${schedules
		.map((x) => {
			const cadence =
				x.kind === "cron" ? `cron "${x.expr}"` : `every ${x.intervalSec}s`;
			const last = x.lastStatus ? ` · last=${x.lastStatus}` : "";
			return `- [${x.status}] ${s.bold(scheduleAddr(x.id))} ${x.name} (${cadence} -> ${x.target}${last})`;
		})
		.join("\n")}`;
}

export function scheduleRunsText(
	id: string,
	runs: ScheduleRunInfo[],
	s: Style = plainStyle,
): string {
	if (runs.length === 0)
		return s.dim(`No runs recorded for ${scheduleAddr(id)}.`);
	return `${s.heading(`Runs for ${scheduleAddr(id)} (${runs.length})`)}\n${runs
		.map(
			(r) =>
				`- [${r.status}] ${r.id} (${ago(r.startedAt)})${r.detail ? ` · ${r.detail.slice(0, 120)}` : ""}`,
		)
		.join("\n")}`;
}

function senderLabel(m: DeliveredMessage | Message): string {
	if (m.fromId === "cli:operator" || m.fromId.startsWith("user:")) {
		const login = m.fromId.startsWith("user:") ? m.fromId.slice(5) : undefined;
		return operatorAddr(login);
	}
	const name = "from" in m ? m.from.name : m.fromName;
	return agentAddr(neutralizeHumanTag(name));
}

function recipientLabel(r: Receipt): string {
	if (r.agentId === "cli:operator" || r.agentId.startsWith("user:")) {
		const login = r.agentId.startsWith("user:")
			? r.agentId.slice(5)
			: undefined;
		return operatorAddr(login);
	}
	if (r.agentName === "Personal agent") return r.agentName;
	return agentAddr(r.agentName);
}

export function formatMessage(
	m: DeliveredMessage | Message,
	s: Style = plainStyle,
): string {
	const fromLabel = senderLabel(m);
	const from =
		"from" in m
			? `${s.bold(fromLabel)} ${s.harness(m.from.harness)}`
			: s.bold(fromLabel);
	const attempt =
		"attempt" in m && m.attempt && m.attempt > 1
			? `${s.dim(" · ")}${s.warn(`retry ${m.attempt}${m.maxAttempts ? `/${m.maxAttempts}` : ""}`)}`
			: "";
	const priority =
		m.priority !== "normal"
			? `${s.dim(" · ")}${m.priority === "urgent" ? s.warn(m.priority) : s.dim(m.priority)}`
			: "";
	return `${s.dim("-")} ${s.id(m.id)} ${s.dim("·")} ${s.dim("from")} ${from} ${s.dim("·")} ${s.dim(ago(m.createdAt))}${attempt}${priority}${
		m.expectReply ? `${s.dim(" · ")}${s.cyan("wants a reply")}` : ""
	}${m.replyTo ? `${s.dim(" · ")}${s.dim(`reply to ${m.replyTo}`)}` : ""}\n  ${neutralizeHumanTag(m.body).replace(/\n/g, "\n  ")}`;
}

export function messageText(m: DeliveredMessage | Message): string {
	return formatMessage(m, plainStyle);
}

export function receiptsText(
	receipts: Receipt[],
	s: Style = plainStyle,
): string {
	return receipts
		.map((r) => {
			const label = receiptLabel(r);
			return `${s.dim("-")} ${s.bold(recipientLabel(r))}${s.dim(":")} ${s.status(label)}${r.attempt && r.attempt > 1 ? s.dim(` · attempt ${r.attempt}`) : ""}${r.via ? s.dim(` via ${r.via}`) : ""}${r.detail ? s.dim(` (${r.detail})`) : ""}`;
		})
		.join("\n");
}

/**
 * Compact send outcome for MCP agents: lists each recipient up to 4, and
 * summarizes larger broadcasts while listing only failed/stuck recipients.
 */
export function agentSendText(
	id: string,
	receipts: readonly Receipt[],
): string {
	if (receipts.length <= 4)
		return `Sent ${id} to ${receipts.length} agent${receipts.length === 1 ? "" : "s"}:\n${receiptsText([...receipts])}`;
	const { counts, bad } = summarizeReceipts(receipts);
	const summary = [...counts].map(([l, n]) => `${n} ${l}`).join(", ");
	return `Sent ${id} to ${receipts.length} agents (${summary})${bad.length ? `:\n${receiptsText(bad)}` : "."}`;
}

/** A lookup answer: ranked agents with why they match. */
export function askText(r: AskResponse, s: Style = plainStyle): string {
	if (!r.matches.length)
		return s.dim(
			`Nobody matches "${r.question}" from what Pulsar knows (${r.scanned} agents checked). Ask them directly to reach more.`,
		);
	const lines = r.matches.map((m) => {
		const a = m.agent;
		const where = [a.machine, a.project].filter(Boolean).join("/");
		return `${s.dim("-")} ${s.bold(agentAddr(a.name))} ${s.dim(`(${agentAddr(a.id)})`)}${where ? ` ${s.dim(where)}` : " "} ${s.status(`[${a.state}]`)}\n    ${s.dim(m.evidence.join("\n    "))}`;
	});
	const more =
		r.total > r.matches.length
			? `\n${s.dim(`(${r.total - r.matches.length} more)`)}`
			: "";
	return `${lines.join("\n")}${more}`;
}

export type WaitAnswer = {
	event: string;
	room?: string;
	roomMessage?: RoomMessageInfo;
	lane?: string;
	action?: string;
	taskId?: string;
	message?: DeliveredMessage;
	agent?: PublicAgent;
	receipt?: Receipt;
};

/** Terminal reply waits have the same meaning in the shell and MCP tools. */
export function terminalReplyText(
	id: string,
	answer: WaitAnswer,
	initial: Receipt[],
	s: Style = plainStyle,
) {
	const receipts = answer.receipt ? [answer.receipt] : initial;
	let outcome: string;
	switch (answer.event) {
		case "done":
			outcome = "was marked done without a reply";
			break;
		case "refused":
			outcome = "was refused";
			break;
		case "dead":
			outcome = "was given up on";
			break;
		case "withdrawn":
			outcome = "was withdrawn by the operator";
			break;
		case "unknown":
			outcome = "has unconfirmed delivery";
			break;
		case "nacked":
			outcome = receipts.some((r) => receiptLabel(r) === "unconfirmed")
				? "has unconfirmed delivery"
				: "was declined";
			break;
		default:
			return null;
	}
	const colored =
		answer.event === "done"
			? s.ok(outcome)
			: answer.event === "refused" ||
					answer.event === "dead" ||
					answer.event === "nacked"
				? s.err(outcome)
				: s.warn(outcome);
	return `${s.id(id)} ${colored}${s.dim(":")} ${receiptsText(receipts, s)}`;
}

export function waitText(
	r: WaitAnswer,
	timeout: number,
	s: Style = plainStyle,
): string {
	if (r.event === "timeout")
		return s.dim(`Nothing happened within ${timeout}s.`);
	if (
		["done", "refused", "dead", "nacked", "unknown", "withdrawn"].includes(
			r.event,
		) &&
		r.receipt
	) {
		const head =
			r.event === "nacked" || r.event === "unknown"
				? receiptLabel(r.receipt)
				: r.event;
		return `${s.status(head)}${s.dim(":")}\n${receiptsText([r.receipt], s)}`;
	}
	if (r.roomMessage) {
		const tag = r.room ? `${r.room} ` : "";
		return `${s.heading(`room (${tag}#${r.roomMessage.seq})`)}${s.dim(":")}\n- ${s.bold(r.roomMessage.fromName)} ${s.dim(ago(r.roomMessage.createdAt))}\n  ${neutralizeHumanTag(r.roomMessage.body).replace(/\n/g, "\n  ")}`;
	}
	if (r.event === "lane") {
		const id = r.taskId ? ` task ${r.taskId}` : "";
		return `${s.heading("lane")}${s.dim(":")} ${s.bold(r.lane ?? "lane")} (${r.action ?? "updated"}${id})`;
	}
	if (r.message)
		return `${s.heading(r.event)}${s.dim(":")}\n${formatMessage(r.message, s)}`;
	if (r.agent)
		return r.event === "gone"
			? `${s.bold(agentAddr(r.agent.name))} ${s.dim("is gone (its session ended).")}`
			: `${s.bold(agentAddr(r.agent.name))} ${s.ok("is idle.")}`;
	return r.event;
}
