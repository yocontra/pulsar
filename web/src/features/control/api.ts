import {
	ApiError,
	api,
	ProveCancelled,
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
			: request<{ profile: AgentProfile }>("/profiles", {
					method: "POST",
					body: profile,
				}),
	deleteProfile: (id: string) =>
		request<{ ok: boolean }>(`/profiles/${enc(id)}`, { method: "DELETE" }),
	getControlPolicy: (signal?: AbortSignal) =>
		request<{ policy: AgentControlPolicy }>("/settings/control-policy", {
			signal,
		}),
	setControlPolicy: (policy: AgentControlPolicy) =>
		withSession(
			() =>
				request<{ policy: AgentControlPolicy }>("/settings/control-policy", {
					method: "PUT",
					body: { policy },
				}),
			"control",
		),
	agentScripts: (agentId: string, signal?: AbortSignal) =>
		request<{ scripts: RepoScript[] }>(`/agents/${enc(agentId)}/scripts`, {
			signal,
		}),
	runAgentScript: (agentId: string, scriptId: string) =>
		api.acting<ScriptRunResult>(
			"scripts.run",
			{ agent: agentId },
			{ scriptId },
			(assertion) =>
				request<ScriptRunResult>(`/agents/${enc(agentId)}/scripts/run`, {
					method: "POST",
					body:
						assertion === undefined ? { scriptId } : { scriptId, assertion },
				}),
			"act",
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
		api.acting<ManageAgentResult>(
			"agents.fork",
			{ agent: agentId },
			params,
			(assertion) =>
				request<ManageAgentResult>(`/agents/${enc(agentId)}/fork`, {
					method: "POST",
					body: assertion === undefined ? params : { ...params, assertion },
				}),
			"act",
		),
	agentCheckpoints: (agentId: string, signal?: AbortSignal) =>
		request<{ agentId: string; items: TurnCheckpoint[] }>(
			`/agents/${enc(agentId)}/checkpoints`,
			{ signal },
		),
	createCheckpoint: (agentId: string, label?: string) => {
		const params = label?.trim() ? { label: label.trim() } : {};
		return api.acting<ManageAgentResult>(
			"checkpoints.create",
			{ agent: agentId },
			params,
			(assertion) =>
				request<ManageAgentResult>(`/agents/${enc(agentId)}/checkpoints`, {
					method: "POST",
					body: assertion === undefined ? params : { ...params, assertion },
				}),
			"act",
		);
	},
	restoreCheckpoint: (agentId: string, cpId: string) =>
		api.acting<ManageAgentResult>(
			"checkpoints.restore",
			{ agent: agentId },
			{ ref: cpId },
			(assertion) =>
				request<ManageAgentResult>(
					`/agents/${enc(agentId)}/checkpoints/${enc(cpId)}/restore`,
					{
						method: "POST",
						body: assertion === undefined ? {} : { assertion },
					},
				),
			"act",
		),
	archiveAgent: (agentId: string) =>
		api.acting<ManageAgentResult>(
			"agents.archive",
			{ agent: agentId },
			{ unarchive: false },
			(assertion) =>
				request<ManageAgentResult>(`/agents/${enc(agentId)}/archive`, {
					method: "POST",
					body: assertion === undefined ? {} : { assertion },
				}),
			"control",
		),
	unarchiveAgent: (agentId: string) =>
		api.acting<ManageAgentResult>(
			"agents.archive",
			{ agent: agentId },
			{ unarchive: true },
			(assertion) =>
				request<ManageAgentResult>(`/agents/${enc(agentId)}/unarchive`, {
					method: "POST",
					body: assertion === undefined ? {} : { assertion },
				}),
			"control",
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
