export interface AgentAlert {
	key: string;
	agentId: string;
	kind: "waiting" | "done" | "failed";
	title?: string;
	detail: string;
}

type ShowHandler = (alert: AgentAlert) => void;
type DismissHandler = (agentId?: string) => void;

let showHandler: ShowHandler | null = null;
let dismissHandler: DismissHandler | null = null;
let pendingAlert: AgentAlert | null = null;

function isPhonePlatform(): boolean {
	return (
		typeof document !== "undefined" &&
		document.documentElement.dataset.platform === "phone"
	);
}

export function setAgentAlertHandlers(
	show: ShowHandler | null,
	dismiss: DismissHandler | null,
): void {
	showHandler = show;
	dismissHandler = dismiss;
	if (show && pendingAlert) {
		const next = pendingAlert;
		pendingAlert = null;
		show(next);
	}
}

export function showAgentAlert(alert: AgentAlert): boolean {
	if (showHandler) {
		showHandler(alert);
		return true;
	}
	if (isPhonePlatform()) {
		pendingAlert = alert;
		return true;
	}
	return false;
}

export function dismissAgentAlert(agentId?: string): void {
	if (pendingAlert && (!agentId || pendingAlert.agentId === agentId)) {
		pendingAlert = null;
	}
	dismissHandler?.(agentId);
}
