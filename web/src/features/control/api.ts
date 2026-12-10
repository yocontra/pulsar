import {
	ApiError,
	api,
	del,
	ProveCancelled,
	post,
	put,
	request,
	withSession,
} from "../../api/client.ts";
import type {
	AgentControlPolicy,
	AgentProfile,
	AgentRow,
	ManageAgentResult,
	RepoScript,
	ScriptRunResult,
	TurnCheckpoint,
} from "../../api/types.ts";
import { refreshAll, showToast } from "../../lib/store.ts";

const enc = encodeURIComponent;

export const controlApi = {
	listProfiles: (signal?: AbortSignal) =>
		request<{ items: AgentProfile[] }>("/profiles", { signal }),
	saveProfile: (profile: {
		id?: string;
		name: string;
		harness?: string | null;
		model?: string | null;
		effort?: string | null;
		mode?: string | null;
		worktree?: boolean;
		copyEnv?: boolean;
		tags?: string[];
		promptPrefix?: string | null;
		setupCmd?: string | null;
	}) =>
		profile.id
			? request<{ profile: AgentProfile }>(`/profiles/${enc(profile.id)}`, {
					method: "PATCH",
					body: profile,
				})
			: post<{ profile: AgentProfile }>("/profiles", profile),
	deleteProfile: (id: string) => del<{ ok: boolean }>(`/profiles/${enc(id)}`),
	getControlPolicy: (signal?: AbortSignal) =>
		request<{ policy: AgentControlPolicy }>("/settings/control-policy", {
			signal,
		}),
	setControlPolicy: (policy: AgentControlPolicy) =>
		withSession(
			() =>
				put<{ policy: AgentControlPolicy }>("/settings/control-policy", {
					policy,
				}),
			"control",
		),
	agentScripts: (agentId: string, signal?: AbortSignal) =>
		request<{ scripts: RepoScript[] }>(`/agents/${enc(agentId)}/scripts`, {
			signal,
		}),
	runAgentScript: (agentId: string, scriptId: string) =>
		api.actPost<ScriptRunResult>(
			"scripts.run",
			{ agent: agentId },
			`/agents/${enc(agentId)}/scripts/run`,
			{ scriptId },
		),
	forkAgent: (
		agentId: string,
		params: {
			worktree?: boolean;
			copyEnv?: boolean;
			branch?: string;
			base?: string;
			harness?: string;
			model?: string;
			effort?: string;
			profile?: string;
			prompt?: string;
			name?: string;
			ref?: string;
		},
	) =>
		api.actPost<ManageAgentResult>(
			"agents.fork",
			{ agent: agentId },
			`/agents/${enc(agentId)}/fork`,
			params,
		),
	agentCheckpoints: (agentId: string, signal?: AbortSignal) =>
		request<{ agentId: string; items: TurnCheckpoint[] }>(
			`/agents/${enc(agentId)}/checkpoints`,
			{ signal },
		),
	createCheckpoint: (agentId: string, label?: string) =>
		api.actPost<ManageAgentResult>(
			"checkpoints.create",
			{ agent: agentId },
			`/agents/${enc(agentId)}/checkpoints`,
			label?.trim() ? { label: label.trim() } : {},
		),
	restoreCheckpoint: (agentId: string, cpId: string) =>
		api.actPost<ManageAgentResult>(
			"checkpoints.restore",
			{ agent: agentId },
			`/agents/${enc(agentId)}/checkpoints/${enc(cpId)}/restore`,
			{ ref: cpId },
			{ body: {} },
		),
	archiveAgent: (agentId: string) =>
		api.actPost<ManageAgentResult>(
			"agents.archive",
			{ agent: agentId },
			`/agents/${enc(agentId)}/archive`,
			{ unarchive: false },
			{ body: {}, reason: "control" },
		),
	unarchiveAgent: (agentId: string) =>
		api.actPost<ManageAgentResult>(
			"agents.archive",
			{ agent: agentId },
			`/agents/${enc(agentId)}/unarchive`,
			{ unarchive: true },
			{ body: {}, reason: "control" },
		),
};

export async function toggleAgentArchive(a: AgentRow) {
	try {
		if (a.softArchived) {
			await controlApi.unarchiveAgent(a.id);
			showToast(`Unarchived ${a.name}`);
		} else {
			await controlApi.archiveAgent(a.id);
			showToast(`Archived ${a.name}`);
		}
		dispatchEvent(new Event("pulsar:archive-changed"));
		void refreshAll();
	} catch (e) {
		if (!(e instanceof ProveCancelled))
			showToast(
				e instanceof ApiError
					? e.message
					: `Could not ${a.softArchived ? "unarchive" : "archive"} ${a.name}`,
				"warn",
			);
	}
}
