import { parseAddress } from "../address.ts";
import { schema as $ } from "../mcp-server.ts";
import type { McpToolCtx } from "./shared.ts";

export function registerControlTools(ctx: McpToolCtx) {
	const { withInboxNote, tool } = ctx;
	tool<{
		action: string;
		target?: string;
		harness?: string;
		profile?: string;
		machine?: string;
		cwd?: string;
		branch?: string;
		base?: string;
		worktree?: boolean;
		copy_env?: boolean;
		model?: string;
		effort?: string;
		mode?: string;
		prompt?: string;
		name?: string;
		tags?: string[];
		ref?: string;
		label?: string;
	}>(
		"manage_agent",
		{
			title: "Manage agent lifecycle",
			description:
				"Control agents (policy-gated): spawn, fork (optionally from checkpoint ref=), handoff, stop, mode, resume, archive/unarchive, checkpoint, or restore workspace files to a checkpoint ref=.",
			input: $.object(
				{
					action: $.oneOf(
						[
							"spawn",
							"fork",
							"handoff",
							"stop",
							"mode",
							"resume",
							"archive",
							"unarchive",
							"checkpoint",
							"restore",
						],
						"Lifecycle action to perform.",
					),
					target: $.str({
						description:
							"agent:<name-or-id> target (required for fork, handoff, stop, mode, resume, archive, unarchive, checkpoint, restore).",
					}),
					harness: $.str({
						description: "Harness id (e.g. claude, codex, opencode, pi, omp).",
					}),
					profile: $.str({
						description:
							"Saved AgentProfile id or name for spawn/fork defaults.",
					}),
					machine: $.str({
						description:
							'Machine name, id, or "auto" (least-loaded online host).',
					}),
					cwd: $.str({ description: "Absolute workspace folder path." }),
					worktree: $.bool("Start in an isolated git worktree."),
					branch: $.str({ description: "Branch name for a new worktree." }),
					base: $.str({ description: "Base ref for a new worktree." }),
					copy_env: $.bool("Copy detected .env* files into a new worktree."),
					model: $.str({
						description: "Explicit model id for managed launches.",
					}),
					effort: $.str({ description: "Explicit reasoning effort." }),
					mode: $.str({ description: "Target mode id (for action=mode)." }),
					prompt: $.str({
						description: "Initial prompt for spawn, fork, or handoff.",
					}),
					name: $.str({ description: "Optional Pulsar agent display name." }),
					tags: $.strings("Optional tags for the new agent."),
					ref: $.str({
						description:
							"Checkpoint id/ref (required for restore; optional for fork from checkpoint).",
					}),
					label: $.str({
						description: "Optional human label (for action=checkpoint).",
					}),
				},
				["action"],
			),
			positional: ["action", "target"],
		},
		async (
			s,
			{
				action,
				target,
				harness,
				profile,
				machine,
				cwd,
				branch,
				base,
				worktree,
				copy_env,
				model,
				effort,
				mode,
				prompt,
				name,
				tags,
				ref,
				label,
			},
		) => {
			if (target !== undefined) {
				const addr = parseAddress(target);
				if (addr.kind !== "agent") {
					throw new Error(
						`manage_agent target expects agent:<name-or-id>, got "${target}".`,
					);
				}
			}
			const r = await s.call<{
				ok: boolean;
				action: string;
				agentId?: string;
				launchId?: string;
				detail?: string;
				approvedBy?: string;
			}>("manage_agent", {
				action,
				...(target !== undefined ? { target } : {}),
				...(harness !== undefined ? { harness } : {}),
				...(profile !== undefined ? { profile } : {}),
				...(machine !== undefined ? { machine } : {}),
				...(cwd !== undefined ? { cwd } : {}),
				...(branch !== undefined ? { branch } : {}),
				...(base !== undefined ? { base } : {}),
				...(worktree !== undefined ? { worktree } : {}),
				...(copy_env !== undefined ? { copyEnv: copy_env } : {}),
				...(model !== undefined ? { model } : {}),
				...(effort !== undefined ? { effort } : {}),
				...(mode !== undefined ? { mode } : {}),
				...(prompt !== undefined ? { prompt } : {}),
				...(name !== undefined ? { name } : {}),
				...(tags !== undefined ? { tags } : {}),
				...(ref !== undefined ? { ref } : {}),
				...(label !== undefined ? { label } : {}),
			});
			const parts = [
				`${r.action}: ${r.detail ?? (r.ok ? "ok" : "failed")}`,
				r.agentId ? `agent:${r.agentId}` : null,
				r.launchId ? `launch ${r.launchId}` : null,
			].filter(Boolean);
			return withInboxNote(s, parts.join(" · "));
		},
	);
}
