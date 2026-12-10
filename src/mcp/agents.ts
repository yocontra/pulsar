import {
	agentAddr,
	formatAddress,
	parseAddress,
	parseWaitTarget,
} from "../address.ts";
import {
	agentsText,
	askText,
	fleetText,
	roomsText,
	type WaitAnswer,
	waitText,
} from "../format.ts";
import type { AskResponse, FleetStatus, RoomSummary } from "../http/wire.ts";
import {
	INSPECT_FILES_TIMEOUT_MS,
	INSPECT_VIEWS,
	type InspectResult,
	type InspectView,
} from "../inspect-views.ts";
import { schema as $ } from "../mcp-server.ts";
import type { PublicAgent } from "../types.ts";
import { MAX_BLOCK_SECONDS } from "../types.ts";
import { type McpToolCtx, type PulsarToolSession, text } from "./shared.ts";

export function registerAgentReadTools(ctx: McpToolCtx) {
	const { withInboxNote, tool } = ctx;
	/** `who`: answers from the registry and session logs; wakes nobody. */
	async function lookup(
		s: PulsarToolSession,
		question: string,
		selector?: string,
	) {
		let sel = selector?.trim();
		if (sel) {
			const addr = parseAddress(sel);
			if (addr.kind !== "select")
				throw new Error(
					`list_agents selector with question= must be select:<terms>, got "${sel}".`,
				);
			sel = addr.raw;
		}
		const r = await s.call<AskResponse>("lookup", {
			question,
			...(sel ? { selector: sel } : {}),
		});
		return withInboxNote(s, askText(r));
	}

	tool<{
		selector?: string;
		include_gone?: boolean;
		question?: string;
		view?: "agents" | "fleet" | "overlaps" | "limits" | "rooms";
	}>(
		"list_agents",
		{
			title: "List agents",
			description:
				"List live agents, bus rooms, or fleet status. selector: 'select:*' (default), 'select:project=x', or 'agent:<id>'. view: agents, fleet, overlaps, limits, or rooms. question: lookup; wakes nobody.",
			input: $.object({
				selector: $.str({
					description:
						"'select:*' (default), 'select:<terms>', or 'agent:<name-or-id>'.",
				}),
				view: $.oneOf(
					["agents", "fleet", "overlaps", "limits", "rooms"] as const,
					"agents (default), fleet (machine load & summaries), overlaps (active file collisions), limits (quotas), or rooms (bus rooms & swarm boards).",
				),
				include_gone: $.bool(
					"Also show agents that left in the last hour (or archived rooms when view=rooms).",
				),
				question: $.str({
					description: "e.g. 'who is editing src/x.ts'.",
				}),
			}),
			readOnly: true,
			positional: ["selector"],
		},
		async (s, { selector, view, include_gone, question }) => {
			if (question?.trim()) return lookup(s, question, selector);
			if (view === "rooms") {
				const r = await s.call<{ items: RoomSummary[] }>("rooms.list", {
					includeArchived: include_gone === true,
				});
				return withInboxNote(s, roomsText(r.items));
			}
			if (view === "fleet" || view === "overlaps" || view === "limits") {
				const fleet = await s.call<FleetStatus>("fleet.status", {});
				return withInboxNote(s, fleetText(fleet, view));
			}
			const rawSel = selector?.trim() || "select:*";
			const addr = parseAddress(rawSel);
			if (addr.kind !== "select" && addr.kind !== "agent")
				throw new Error(
					`list_agents expects select:* / select:<terms> or agent:<name-or-id>, got "${rawSel}".`,
				);
			const sel = formatAddress(addr);
			const agents = await s.call<PublicAgent[]>("list", {
				selector: sel,
				includeGone: include_gone,
			});
			return withInboxNote(s, agentsText(agents, sel));
		},
	);

	tool<{
		target: string;
		view?: InspectView;
		turns?: number;
		since?: string;
		refresh?: boolean;
		note?: string;
		file?: "transcript" | "diff";
		search?: string;
		offset?: number;
		limit?: number;
	}>(
		"inspect_agent",
		{
			title: "Inspect an agent or room",
			description:
				"What an agent did/does, or inspect room:<slug>. target: 'agent:<id>' or 'room:<slug>'. view: summary, turns (1-10), brief, files, instructions (note=...). Use search/offset/limit (file=transcript|diff) or since=.",
			input: $.object(
				{
					target: $.str({
						min: 1,
						description:
							"Canonical address: agent:<name-or-id> or room:<slug>.",
					}),
					view: $.oneOf(INSPECT_VIEWS, "What to show (default summary)."),
					turns: $.int({
						min: 1,
						max: 10,
						description: "view=turns: how many recent turns (default 3).",
					}),
					since: $.str({
						description:
							"A cursor from an earlier answer: show only newer events.",
					}),
					refresh: $.bool(
						"view=files: make new files even when recent ones exist.",
					),
					note: $.str({
						description:
							"view=instructions: a note for the agent that takes over.",
					}),
					file: $.oneOf(
						["transcript", "diff"],
						"With search or offset: which document to read (default transcript).",
					),
					search: $.str({
						description: "Case-insensitive search in transcript or diff.",
					}),
					offset: $.int({
						min: 1,
						description:
							"1-based starting line to read from transcript or diff.",
					}),
					limit: $.int({
						min: 1,
						max: 200,
						description: "Lines to return with offset (default 100, max 200).",
					}),
				},
				["target"],
			),
			readOnly: true,
			positional: ["target"],
		},
		async (
			s,
			{
				target,
				view,
				turns,
				since,
				refresh,
				note,
				file,
				search,
				offset,
				limit,
			},
		) => {
			const addr = parseAddress(target);
			if (addr.kind !== "agent" && addr.kind !== "room" && addr.kind !== "lane")
				throw new Error(
					`inspect_agent expects agent:<name-or-id>, room:<slug>, or lane:<slug>, got "${target}".`,
				);
			const r = await s.call<InspectResult>(
				"agents.inspect",
				{
					agent: target,
					...(view ? { view } : {}),
					...(turns ? { turns } : {}),
					...(since ? { since } : {}),
					...(refresh ? { refresh } : {}),
					...(note ? { note } : {}),
					...(file ? { file } : {}),
					...(search ? { search } : {}),
					...(offset !== undefined ? { offset } : {}),
					...(limit !== undefined ? { limit } : {}),
				},
				view === "files" || file === "diff" || search || offset
					? INSPECT_FILES_TIMEOUT_MS
					: undefined,
			);
			return withInboxNote(s, r.text);
		},
	);
}

export function registerAgentSessionTools(ctx: McpToolCtx) {
	const { waitReply, tool } = ctx;

	function formatIdentity(a: PublicAgent, unread: number) {
		// Only what is set, and the defaults (accept, push) left out.
		const explicitActivity = a.activitySource === "tool" ? null : a.activity;
		const liveDoing = a.activitySource === "tool" ? a.activity : null;
		const fields: [string, string | null | undefined][] = [
			["harness", a.harness],
			["model", a.model],
			["activity", explicitActivity],
			["doing", liveDoing],
			["project", a.project],
			["branch", a.branch],
			["tags", a.tags.join(", ")],
			["handed-off", a.handedOffTo ? `to ${a.handedOffTo}` : null],
			["inbound", a.inbound === "accept" ? null : a.inbound],
			["reach", a.reach === "push" ? null : a.reach],
			["unread", String(unread)],
		];
		return text(
			[
				`You are ${agentAddr(a.name)} (${agentAddr(a.id)})`,
				...fields.filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`),
			].join("\n"),
		);
	}

	/** Your identity: name, id, tags, unread count. */
	async function identity(s: PulsarToolSession) {
		const r = await s.call<{ agent: PublicAgent; unread: number }>("whoami");
		s.me = r.agent;
		if (s.unread !== undefined) {
			s.unread = r.unread;
			s.unreadAt = Date.now();
		}
		return formatIdentity(r.agent, r.unread);
	}

	tool<{
		for?: string;
		since_seq?: number;
		after_now?: boolean;
		timeout_seconds?: number;
	}>(
		"wait",
		{
			title: "Wait for a message, room, lane, or agent",
			description:
				"Block until an event, instead of sleep. for: 'message' (default), 'room:<slug>' (future posts by default), 'lane:<slug>[:ready|done]', 'idle:agent:<id>', or 'reply:<msg>'.",
			input: $.object({
				for: $.str({
					description:
						"'message' (default), 'room:<slug>', 'lane:<slug>', 'lane:<slug>:ready', 'lane:<slug>:done', 'idle:agent:<name-or-id>', or 'reply:<message_id>'.",
				}),
				since_seq: $.int({
					min: 0,
					description:
						"With for='room:<slug>': return immediately if an unread message after this sequence number exists.",
				}),
				after_now: $.bool(
					"With for='room:<slug>': ignore messages posted before wait started (default true when since_seq is omitted).",
				),
				timeout_seconds: $.int({
					min: 1,
					max: MAX_BLOCK_SECONDS,
					description: "Default 60.",
				}),
			}),
		},
		async (s, { for: what, since_seq, after_now, timeout_seconds }) => {
			const timeout = timeout_seconds ?? 60;
			const forWhat = what ?? "message";
			const parsed = parseWaitTarget(forWhat);
			const r: WaitAnswer =
				parsed.kind === "reply"
					? await waitReply(s, parsed.messageId, timeout)
					: await s.call<WaitAnswer>(
							"wait",
							{
								for: forWhat,
								...(since_seq !== undefined ? { sinceSeq: since_seq } : {}),
								...(after_now !== undefined ? { afterNow: after_now } : {}),
								timeoutSeconds: timeout,
							},
							(timeout + 10) * 1000,
						);
			if (
				s.unread !== undefined &&
				(r.event === "message" || r.event === "reply")
			) {
				s.unread = null;
			}
			return text(waitText(r, timeout));
		},
	);

	tool<{
		activity?: string;
		tags_add?: string[];
		tags_remove?: string[];
		name?: string;
		model?: string;
		summary?: string;
		inbound?: string;
		cwd?: string;
		inherit_from?: string;
	}>(
		"set_identity",
		{
			title: "Say what you are doing",
			description:
				"Say what you work on so others can find you: activity ('reviewing PR #1402') and tags_add (['pr:1402', 'role:reviewer']). Harness, model, project, branch and PR are tagged already. inherit_from='agent:<name-or-id>' claims a handoff. No arguments: show your identity.",
			input: $.object({
				activity: $.str({
					description: "One line; '' clears it.",
				}),
				tags_add: $.strings("e.g. ['pr:1402', 'role:reviewer']"),
				tags_remove: $.strings(),
				name: $.str(),
				model: $.str({
					description: "If Pulsar shows it wrong or missing.",
				}),
				summary: $.str({ description: "Old name for activity." }),
				inbound: $.oneOf(["accept", "hold", "refuse"]),
				cwd: $.str({
					description: "Your new folder or worktree, if you moved (absolute).",
				}),
				inherit_from: $.str({
					description:
						"Claim handoff: copy activity/tags from this agent:<name-or-id>.",
				}),
			}),
		},
		async (
			s,
			{
				activity,
				name,
				tags_add,
				tags_remove,
				model,
				summary,
				inbound,
				cwd,
				inherit_from,
			},
		) => {
			if (inherit_from !== undefined) {
				const addr = parseAddress(inherit_from);
				if (addr.kind !== "agent")
					throw new Error(
						`inherit_from expects agent:<name-or-id>, got "${inherit_from}".`,
					);
			}
			const change = {
				name,
				tagsAdd: tags_add,
				tagsRemove: tags_remove,
				activity: activity ?? summary,
				model,
				inbound,
				cwd,
				inheritFrom: inherit_from,
			};
			if (Object.values(change).some((v) => v !== undefined)) {
				const r = await s.call<{ agent: PublicAgent }>("set_identity", change);
				s.me = r.agent;
				if (inbound === "accept" && s.unread !== undefined) s.unread = null;
				if (
					s.unread !== undefined &&
					s.unread !== null &&
					(s.unread === 0 || Date.now() - (s.unreadAt ?? 0) < 5000)
				) {
					return formatIdentity(r.agent, s.unread);
				}
			}
			return identity(s);
		},
	);
}
