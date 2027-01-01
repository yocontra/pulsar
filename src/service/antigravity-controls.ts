import { exec } from "../exec.ts";
import { antigravitySkillPrompt } from "../harnesses/antigravity-commands.ts";
import { ANTIGRAVITY_SESSION_ID } from "../harnesses/antigravity-ident.ts";
import { recordedAntigravitySettings } from "../harnesses/antigravity-mode.ts";
import type { CommandEntry, ControlResult } from "../http/wire.ts";
import type { Agent } from "../types.ts";
import type { VerifiedUser } from "./acting.ts";
import type { Catalogs } from "./catalog.ts";

export type InvokeSkill = (
	agent: Agent,
	prompt: string,
	user: VerifiedUser,
) => Promise<Omit<ControlResult, "agentId">>;

function hasExactSession(agent: Agent): boolean {
	return Boolean(
		agent.sessionId &&
			ANTIGRAVITY_SESSION_ID.test(agent.sessionId) &&
			agent.id === `antigravity:${agent.sessionId}` &&
			agent.status !== "gone",
	);
}

function skillUnavailable(agent: Agent, hasHook: boolean): string | null {
	if (!hasExactSession(agent)) {
		return "Antigravity has not confirmed the active conversation ID.";
	}
	return !hasHook && !agent.registered && agent.reach !== "push"
		? "This Antigravity session has no connected Pulsar inbox or wake relay."
		: null;
}

type Settings = Awaited<ReturnType<typeof recordedAntigravitySettings>>;

function selection(name: "model" | "effort", settings: Settings, agent: Agent) {
	if (name === "effort")
		return settings?.effort
			? `Selected reasoning effort: ${settings.effort}`
			: null;
	if (settings?.model) return `Selected model: ${settings.model}`;
	return agent.model ? `Last recorded model: ${agent.model}` : null;
}

export async function antigravityControlEntries(
	agent: Agent,
	commands: CommandEntry[],
	pane: boolean,
	hasHook = false,
): Promise<CommandEntry[]> {
	const unavailable = skillUnavailable(agent, hasHook);
	const settings = pane ? null : await recordedAntigravitySettings(agent);
	return commands.map((entry) => {
		if (entry.skill && unavailable) return { ...entry, terminalOnly: true };
		if (pane) {
			const { terminalOnly: _, ...runnable } = entry;
			return runnable;
		}
		if (
			entry.name === "compact" &&
			entry.source === "builtin" &&
			hasExactSession(agent)
		) {
			const { terminalOnly: _, ...runnable } = entry;
			return runnable;
		}
		if (entry.name === "model" || entry.name === "effort") {
			const description = selection(entry.name, settings, agent);
			if (!description) return entry;
			return { name: entry.name, source: entry.source, description };
		}
		return entry;
	});
}

export async function runAntigravityCommand(
	agent: Agent,
	cmd: { name: string; args: string },
	catalogs: Catalogs,
	invokeSkill?: InvokeSkill,
	user?: VerifiedUser,
	hasHook?: (agent: Agent) => boolean,
): Promise<ControlResult> {
	const done = (r: Omit<ControlResult, "agentId">): ControlResult => ({
		agentId: agent.id,
		...r,
	});
	const via = "antigravity";
	const { commands } = await catalogs.list(agent);
	const entry = commands.find((item) => item.name === cmd.name);
	if (
		entry?.source === "builtin" &&
		(cmd.name === "model" || cmd.name === "effort")
	) {
		if (cmd.args)
			return done({
				result: "unsupported",
				via,
				detail: `Change the ${cmd.name} in the Antigravity terminal.`,
			});
		const settings = await recordedAntigravitySettings(agent);
		const detail = selection(cmd.name, settings, agent);
		if (detail) return done({ result: "ok", via, detail });
		return done({
			result: "unsupported",
			via,
			detail: `Antigravity has not reported the selected ${cmd.name} for this conversation.`,
		});
	}
	if (
		entry?.source === "builtin" &&
		cmd.name === "compact" &&
		hasExactSession(agent)
	) {
		if (agent.status === "busy")
			return done({
				result: "busy",
				via,
				detail: "Compact the conversation when Antigravity is idle.",
			});
		const r = await exec(
			"agy",
			["conversations", "compact", "--yes", agent.sessionId!],
			{ lane: "user", timeoutMs: 30_000 },
		);
		if (r.ok)
			return done({
				result: "ok",
				via,
				detail: r.stdout.trim().slice(0, 3000) || "Compacted conversation.",
			});
		return done({
			result: "failed",
			via,
			detail: (
				r.stderr ||
				r.stdout ||
				r.error ||
				"Could not compact this Antigravity conversation."
			)
				.trim()
				.slice(0, 500),
		});
	}
	if (!entry || entry.terminalOnly)
		return done({
			result: "unsupported",
			via,
			detail: entry
				? `Run /${cmd.name} in the Antigravity terminal.`
				: "Antigravity has no command with that name.",
		});
	if (cmd.name === "usage") {
		const usage = await exec("agy", ["usage", "--json"], {
			lane: "user",
			timeoutMs: 5000,
		});
		if (!usage.ok)
			return done({
				result: "failed",
				via,
				detail: "Could not read Antigravity quota usage.",
			});
		try {
			const parsed = JSON.parse(usage.stdout) as {
				response?: string;
				command?: {
					data?: {
						groups?: Array<{
							name?: string;
							buckets?: Array<{
								name?: string;
								remaining_fraction?: number;
							}>;
						}>;
					};
				};
			};
			const groups = parsed.command?.data?.groups;
			if (Array.isArray(groups) && groups.length) {
				const lines: string[] = [];
				for (const g of groups) {
					if (!g?.name) continue;
					const buckets = (g.buckets ?? [])
						.filter((b) => b?.name && typeof b.remaining_fraction === "number")
						.map(
							(b) =>
								`${b.name}: ${Math.round(b.remaining_fraction! * 100)}% remaining`,
						);
					lines.push(
						buckets.length ? `${g.name} — ${buckets.join(", ")}` : g.name,
					);
				}
				if (lines.length)
					return done({
						result: "ok",
						via,
						detail: lines.join("\n").slice(0, 3000),
					});
			}
			const fallback = parsed.response?.trim().slice(0, 3000);
			if (fallback) return done({ result: "ok", via, detail: fallback });
		} catch {}
		return done({
			result: "failed",
			via,
			detail: "Could not read Antigravity quota usage.",
		});
	}
	if (cmd.name === "changelog") {
		const log = await exec("agy", ["changelog"], {
			lane: "user",
			timeoutMs: 5000,
		});
		return done(
			log.ok
				? {
						result: "ok",
						via,
						detail: log.stdout
							.trim()
							.split(/\n(?=\d+\.\d+\.\d+:)/)[0]!
							.slice(0, 3000),
					}
				: {
						result: "failed",
						via,
						detail: "Could not read the installed Antigravity release notes.",
					},
		);
	}
	if (cmd.name === "help" || cmd.name === "skills") {
		const search = cmd.args.toLowerCase().replace(/^\//, "");
		const matches = commands.filter(
			(c) =>
				(cmd.name === "help" || c.skill) &&
				c.name.toLowerCase().includes(search),
		);
		const rows = matches
			.slice(0, 30)
			.map(
				(c) =>
					`/${c.name} — ${c.description}${c.terminalOnly ? " (terminal only)" : ""}`,
			);
		while (rows.join("\n").length > 2900) rows.pop();
		if (rows.length < matches.length)
			rows.push(
				`Showing ${rows.length} of ${matches.length}. Search with /${cmd.name} <name>.`,
			);
		const detail = rows.join("\n") || "No matches.";
		return done({ result: "ok", via, detail });
	}
	if (!invokeSkill || !user?.verified)
		return done({
			result: "unsupported",
			via,
			detail: "Prove Human to invoke a skill in this conversation.",
		});
	const skill = (await catalogs.antigravitySkills(agent)).find(
		(s) => s.name === cmd.name,
	);
	if (!skill)
		return done({
			result: "unsupported",
			via,
			detail: "This skill is no longer installed.",
		});
	const unavailable = skillUnavailable(agent, hasHook?.(agent) === true);
	if (unavailable)
		return done({ result: "unsupported", via, detail: unavailable });
	const prompt = antigravitySkillPrompt(skill.path, cmd.args);
	return done(await invokeSkill(agent, prompt, user));
}
