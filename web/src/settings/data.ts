import { api, ProveCancelled, request } from "../api/client.ts";
import type { CommandRule, IntegrationsStatus } from "../api/types.ts";
import { signal } from "../base/signals.ts";
import { apiErrorText } from "../ds/index.ts";
import { toast } from "../lib/toast.ts";

// One copy of the saved integrations and guardrails. The phone shows them on
// several pages of one stack (the list, a provider, a rule), and a save on one
// page must show on the page under it.

/** `null`: not loaded. */
export const integrations = signal<IntegrationsStatus | null>(null);
export const integrationsFailed = signal(false);
/** `null`: not loaded. Nothing can be saved then (see guardrails.ts). */
export const guardrails = signal<CommandRule[] | null>(null);
export const guardrailsFailed = signal(false);
/** A save is in flight: every save control waits. */
export const saving = signal(false);

// A save counts as a load: a load that began before it can have the old values.
let statusLoad = 0;
export async function loadIntegrations() {
	const mine = ++statusLoad;
	integrationsFailed.value = false;
	try {
		const s = await request<IntegrationsStatus>("/settings/integrations");
		if (mine === statusLoad) integrations.value = s;
	} catch {
		if (mine !== statusLoad) return;
		integrations.value = null;
		integrationsFailed.value = true;
	}
}

let rulesLoad = 0;
export async function loadGuardrails() {
	const mine = ++rulesLoad;
	guardrailsFailed.value = false;
	try {
		const r = await request<{ rules: CommandRule[] }>("/settings/guardrails");
		if (mine === rulesLoad) guardrails.value = r.rules;
	} catch {
		if (mine !== rulesLoad) return;
		// A failed load is never an empty list.
		guardrails.value = null;
		guardrailsFailed.value = true;
	}
}

/** Runs one save. True when it was saved. */
async function runSave(done: string, what: string, fn: () => Promise<void>) {
	if (saving.peek()) return false;
	saving.value = true;
	try {
		await fn();
		void toast(done, { tone: "success" });
		return true;
	} catch (e) {
		if (!(e instanceof ProveCancelled))
			void toast(apiErrorText(e, what), { tone: "error" });
		return false;
	} finally {
		saving.value = false;
	}
}

export const saveIntegrations = (
	payload: Record<string, unknown>,
	done: string,
) =>
	runSave(done, "save the integration", async () => {
		const saved = await api.actPost<IntegrationsStatus>(
			"settings.integrations",
			{},
			"/settings/integrations",
			payload,
		);
		statusLoad++;
		integrations.value = saved;
	});

export const saveLinear = (key: string) =>
	saveIntegrations({ forges: { linearApiKey: key.trim() } }, "Saved Linear");

export const clearLinear = () =>
	saveIntegrations({ forges: { linearApiKey: null } }, "Cleared Linear");

/** With no new token, the saved one stays. */
export const saveJira = (url: string, email: string, token: string) =>
	saveIntegrations(
		{
			forges: {
				jiraBaseUrl: url.trim(),
				jiraEmail: email.trim(),
				...(token.trim() ? { jiraApiToken: token.trim() } : {}),
			},
		},
		"Saved Jira",
	);

export const clearJira = () =>
	saveIntegrations(
		{ forges: { jiraBaseUrl: null, jiraEmail: null, jiraApiToken: null } },
		"Cleared Jira",
	);

/** Saves the whole list. Never saves over rules that did not load. */
export async function saveGuardrails(next: CommandRule[], done: string) {
	if (guardrails.peek() === null) return false;
	return runSave(done, "save the guardrails", async () => {
		const res = await api.actPost<{ rules: CommandRule[] }>(
			"settings.guardrails",
			{},
			"/settings/guardrails",
			{ rules: next },
			{ method: "PUT" },
		);
		rulesLoad++;
		guardrails.value = res.rules;
	});
}

export const forgeState = (
	status: IntegrationsStatus | null,
	failed: boolean,
	id: "linear" | "jira",
) =>
	status
		? status.forges[id].configured
			? "Connected"
			: "Not set up"
		: failed
			? "Not checked"
			: "Checking…";

export const hostState = (
	info: { installed: boolean; loggedIn: boolean } | undefined,
	failed: boolean,
) =>
	!info
		? failed
			? "Not checked"
			: "Checking…"
		: info.loggedIn
			? "Connected"
			: info.installed
				? "Sign in on this machine"
				: "Not installed";

/** The line under the drafting-tool choice. */
export const draftHelp = (status: IntegrationsStatus | null) =>
	status?.llm.configured
		? "The tool you chose sends your Git changes to its model provider."
		: status?.llm.available.length
			? "Choose a tool to draft messages from your changes."
			: "Built-in drafts use file names and commit history.";
