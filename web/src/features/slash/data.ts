import { ApiError, api, ProveCancelled } from "../../api/client.ts";
import type {
	AgentModes,
	AgentRow,
	CommandCatalog,
	ControlResult,
	YoloResult,
} from "../../api/types.ts";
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
				: `Couldn't switch ${agent.name} to ${label}: ${r.detail ?? r.result}`,
			r.result === "ok" ? "ok" : "warn",
		);
		return r;
	} catch (e) {
		if (e instanceof ProveCancelled) return null;
		showToast(
			`Couldn't switch ${agent.name}'s mode: ${e instanceof ApiError ? e.message : (e as Error).message}`,
			"warn",
		);
		return null;
	}
}

export async function toggleYolo(
	agent: AgentRow,
	enabled: boolean,
): Promise<YoloResult | null> {
	try {
		const r = await api.setYolo(agent.id, enabled);
		showToast(
			enabled
				? `YOLO auto-approve enabled for ${agent.name}${r.approvedPending ? ` (approved ${r.approvedPending} pending)` : ""}`
				: `YOLO auto-approve turned off for ${agent.name}`,
			"ok",
		);
		return r;
	} catch (e) {
		if (e instanceof ProveCancelled) return null;
		showToast(
			`Couldn't ${enabled ? "enable" : "disable"} YOLO for ${agent.name}: ${e instanceof ApiError ? e.message : (e as Error).message}`,
			"warn",
		);
		return null;
	}
}

export function modeSummary(m: AgentModes) {
	const mode = m.modes.find((x) => x.id === m.current)?.label ?? m.current;
	const native = m.nativeYolo ? "Native YOLO" : m.permissionPolicy;
	const pulsar = m.yolo
		? m.canYolo
			? "Pulsar YOLO"
			: "Pulsar YOLO unavailable"
		: null;
	const current =
		mode &&
		!(
			m.nativeYolo &&
			(m.current === "yolo" || m.current === "bypassPermissions")
		)
			? mode
			: null;
	const work = m.collaborationMode ?? current;
	const label =
		[
			work && (m.live ? work : work + " (last seen)"),
			m.nativeYolo &&
				(m.policyLive ? "Native YOLO" : "Native YOLO (last seen)"),
			pulsar,
		]
			.filter(Boolean)
			.join(" · ") || "Unknown";
	const detail = [
		m.collaborationMode && current,
		native && (m.policyLive ? native : native + " (last seen)"),
		m.nativeYolo && m.permissionPolicy,
		pulsar,
	]
		.filter(Boolean)
		.join(" · ");
	return { label, detail };
}

export async function chooseMode(agent: AgentRow) {
	let m: AgentModes;
	try {
		m = await api.modes(agent.id);
	} catch (e) {
		showToast(
			`Couldn't read ${agent.name}'s mode: ${(e as Error).message}`,
			"warn",
		);
		return;
	}
	const yolo = !!m.yolo;
	if (
		!m.modes.length &&
		!m.current &&
		!m.canYolo &&
		!yolo &&
		!m.permissionPolicy
	) {
		showToast(m.reason ?? "This agent has no modes", "warn");
		return;
	}
	const { showActions } = await import("../../mobile/ui/actions.ts");
	await showActions({
		header: "Mode",
		subHeader: [
			modeSummary(m).detail,
			m.current
				? `Now: ${m.modes.find((x) => x.id === m.current)?.label ?? m.current}${m.live ? "" : " (last seen)"}`
				: null,
			m.modes.length > 0 ? (m.canSwitch ? m.note : m.reason) : null,
		]
			.filter(Boolean)
			.join(" · "),
		buttons: [
			...m.modes.map((x) => ({
				text: x.id === m.current ? `${x.label} ✓` : x.label,
				disabled: !m.canSwitch || x.id === m.current,
				handler: () => void switchMode(agent, x.id, x.label),
			})),
			...(yolo
				? [
						{
							text: "Turn off Pulsar YOLO",
							role: "destructive" as const,
							handler: () => void toggleYolo(agent, false),
						},
					]
				: m.canYolo
					? [
							{
								text: "Turn on Pulsar YOLO",
								handler: () => void toggleYolo(agent, true),
							},
						]
					: []),
			{ text: "Cancel", role: "cancel" as const },
		],
	});
}
