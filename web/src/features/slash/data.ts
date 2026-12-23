import { api, ProveCancelled } from "../../api/client.ts";
import type {
	AgentModes,
	AgentRow,
	CommandCatalog,
	ControlResult,
	YoloResult,
} from "../../api/types.ts";
import { apiErrorText } from "../../lib/api-error.ts";
import { readJsonStorage, writeJsonStorage } from "../../lib/storage.ts";
import { showToast } from "../../lib/store.ts";

const CATALOG_MS = 30_000;

const catalogs = new Map<
	string,
	{ at: number; capabilities: string; p: Promise<CommandCatalog> }
>();

export function catalogFor(
	agentId: string,
	capabilities: string,
): Promise<CommandCatalog> {
	const hit = catalogs.get(agentId);
	if (hit?.capabilities === capabilities && Date.now() - hit.at < CATALOG_MS)
		return hit.p;
	const p = api.commands(agentId);
	catalogs.set(agentId, { at: Date.now(), capabilities, p });
	const forget = () => {
		if (catalogs.get(agentId)?.p === p) catalogs.delete(agentId);
	};
	void p.then((c) => {
		if (
			c.harness === "opencode" ||
			!c.runnable ||
			!c.commands.length ||
			c.commands.some((entry) => entry.argumentChoices?.length)
		)
			forget();
	}, forget);
	return p;
}

const RECENT_KEY = "pulsar.slash.recent";
const RECENT_MAX = 8;

export function recentFor(harness: string): string[] {
	const all = readJsonStorage<Record<string, string[]>>(RECENT_KEY, {});
	return Array.isArray(all[harness]) ? all[harness].slice(0, RECENT_MAX) : [];
}

export function noteRecent(harness: string, name: string) {
	const all = readJsonStorage<Record<string, string[]>>(RECENT_KEY, {});
	const list = [name, ...(all[harness] ?? []).filter((n) => n !== name)];
	all[harness] = list.slice(0, RECENT_MAX);
	writeJsonStorage(RECENT_KEY, all);
}

export async function switchMode(
	agent: AgentRow,
	mode: string,
	label: string,
): Promise<ControlResult | null> {
	try {
		const r = await api.setMode(agent.id, mode);
		showToast(
			r.result === "ok"
				? `${agent.name} is in ${label} mode${r.detail ? ` (${r.detail})` : ""}`
				: `Couldn't switch ${agent.name} to ${label}. ${r.detail ?? "The agent did not accept the change."}`,
			r.result === "ok" ? "ok" : "warn",
		);
		return r;
	} catch (e) {
		if (e instanceof ProveCancelled) return null;
		showToast(apiErrorText(e, `switch ${agent.name}'s mode`), "warn");
		return null;
	}
}

export async function toggleYolo(
	agent: AgentRow,
	enabled: boolean,
	native = false,
): Promise<YoloResult | null> {
	try {
		const r = await api.setYolo(agent.id, enabled, native);
		const waiting = r.awaitingProvider
			? ` (awaiting provider confirmation for ${r.awaitingProvider})`
			: "";
		showToast(
			enabled
				? `YOLO enabled for ${agent.name}${r.approvedPending ? ` (approved ${r.approvedPending} pending)` : ""}${waiting}`
				: `YOLO turned off for ${agent.name}`,
			"ok",
		);
		return r;
	} catch (e) {
		if (e instanceof ProveCancelled) return null;
		showToast(
			apiErrorText(e, `turn ${enabled ? "on" : "off"} YOLO for ${agent.name}`),
			"warn",
		);
		return null;
	}
}

export function modeOptionLabel(m: AgentModes, label: string) {
	return (m.nativeYolo || m.yolo) && label === "Default"
		? "Default work mode"
		: label;
}

export function workModes(m: AgentModes) {
	return m.modes.filter(
		(x) =>
			![
				"yolo",
				"bypassPermissions",
				"bypass-permissions",
				"agent-full-access",
			].includes(x.id),
	);
}

// OMP reports terminal-managed activities in the same field as selectable modes.
export function modeControls(agent: AgentRow, state: AgentModes) {
	const activity =
		agent.harness === "omp" &&
		!state.canSwitch &&
		(state.current === "goal" || state.current === "loop")
			? state.current
			: null;
	const m = activity ? { ...state, modes: [], current: null } : state;
	return { activity, m };
}

export function modeSummary(m: AgentModes) {
	const on = m.yolo || m.nativeYolo;
	const mode =
		workModes(m).find((x) => x.id === m.current)?.label ??
		(on ? null : m.current);
	const work = m.collaborationMode ?? mode;
	const show = work && !(on && work.toLowerCase() === "default");
	const label =
		[
			show && (m.live ? work : `${work} (last seen)`),
			on && (m.nativeYolo && !m.policyLive ? "YOLO (last seen)" : "YOLO"),
		]
			.filter(Boolean)
			.join(" · ") || "Unknown";
	const detail = on
		? ""
		: [
				m.collaborationMode && mode,
				m.permissionPolicy &&
					(m.policyLive
						? m.permissionPolicy
						: `${m.permissionPolicy} (last seen)`),
			]
				.filter(Boolean)
				.join(" · ");
	return { label, detail };
}

export const YOLO_EFFECT = "With YOLO on, tools run without asking you.";

export async function chooseMode(agent: AgentRow) {
	let state: AgentModes;
	try {
		state = await api.modes(agent.id);
	} catch (e) {
		showToast(apiErrorText(e, `read ${agent.name}'s mode`), "warn");
		return;
	}
	const { activity, m } = modeControls(agent, state);
	const yolo = !!(m.yolo || m.nativeYolo);
	if (
		!m.modes.length &&
		!m.current &&
		!m.canYolo &&
		!yolo &&
		(!m.permissionPolicy || activity)
	) {
		showToast(m.reason ?? "This agent has no modes", "warn");
		return;
	}
	const { showActions } = await import("../../mobile/ui/actions.ts");
	const summary = modeSummary(m);
	await showActions({
		header: activity ? "Permissions" : "Mode",
		subHeader: [
			activity && !yolo ? null : summary.label,
			summary.detail,
			m.modes.length > 0 ? (m.canSwitch ? m.note : m.reason) : null,
			!yolo && m.canYolo ? YOLO_EFFECT : null,
		]
			.filter(Boolean)
			.join(" · "),
		buttons: [
			...workModes(m).map((x) => ({
				text: modeOptionLabel(m, x.label),
				selected: x.id === m.current,
				disabled: !m.canSwitch || x.id === m.current,
				handler: () => void switchMode(agent, x.id, x.label),
			})),
			...(yolo
				? [
						{
							text: "Turn off YOLO",
							handler: () => void toggleYolo(agent, false, m.nativeYolo),
						},
					]
				: m.canYolo
					? [
							{
								// The dangerous choice: tools run without asking.
								text: "Turn on YOLO",
								role: "destructive" as const,
								handler: () => void toggleYolo(agent, true),
							},
						]
					: []),
			{ text: "Cancel", role: "cancel" as const },
		],
	});
}
