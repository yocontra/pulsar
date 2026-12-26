import { useEffect, useRef, useState } from "react";
import type { AgentRow } from "../api/types.ts";
import { effect, observer } from "../base/signals.ts";
import { harnessName } from "../ds/ui/agent-avatar.tsx";
import { navigate, route } from "../lib/router.ts";
import {
	attention,
	attentionRead,
	nodes,
	recent,
	treeVersion,
} from "../lib/store.ts";
import { AgentEmblem } from "./AgentEmblem.tsx";
import "./alert-banner.css";

interface AlertItem {
	key: string;
	agent: AgentRow;
	kind: "waiting" | "done";
	detail: string;
}

function activeAgentId(): string | null {
	const r = route.peek();
	if (r.view === "agent" || r.view === "approval" || r.view === "subagent")
		return r.id;
	return null;
}

function AgentAlertBannerImpl() {
	const [alert, setAlert] = useState<AlertItem | null>(null);
	const seenAtt = useRef<Set<string> | null>(null);
	const prevState = useRef<Map<string, string>>(new Map());
	const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

	const show = (next: AlertItem) => {
		clearTimeout(timer.current);
		setAlert(next);
		timer.current = setTimeout(() => setAlert(null), 7000);
	};

	useEffect(() => {
		const stopAtt = effect(() => {
			const list = attention.value;
			const ready = attentionRead.value === "success";
			if (seenAtt.current === null) {
				if (!ready && list.length === 0) return;
				seenAtt.current = new Set(list.map((i) => i.id));
				return;
			}
			const openId = activeAgentId();
			for (const item of list) {
				if (seenAtt.current.has(item.id)) continue;
				seenAtt.current.add(item.id);
				if (item.agent.id === openId) continue;
				show({
					key: `att:${item.id}`,
					agent: item.agent,
					kind: "waiting",
					detail:
						item.title || item.agent.needsYou?.detail || "Needs your input",
				});
				break;
			}
			const currentIds = new Set(list.map((i) => i.id));
			for (const id of seenAtt.current) {
				if (!currentIds.has(id)) seenAtt.current.delete(id);
			}
		});

		const stopStates = effect(() => {
			const _tv = treeVersion.value;
			const list = recent.value;
			const openId = activeAgentId();
			const snap = new Map<string, AgentRow>();
			for (const a of list) snap.set(a.id, a);
			for (const n of nodes.values()) {
				if (n.kind === "agent" && n.agent) snap.set(n.agent.id, n.agent);
			}
			if (prevState.current.size === 0) {
				for (const [id, a] of snap) prevState.current.set(id, a.state);
				return;
			}
			for (const [id, a] of snap) {
				const before = prevState.current.get(id);
				prevState.current.set(id, a.state);
				if (before === "busy" && a.state === "idle" && id !== openId) {
					show({
						key: `done:${id}:${Date.now()}`,
						agent: a,
						kind: "done",
						detail: a.activity || "Finished its turn",
					});
					break;
				}
			}
			void _tv;
		});

		return () => {
			stopAtt();
			stopStates();
			clearTimeout(timer.current);
		};
	}, []);

	if (!alert) return null;
	const a = alert.agent;
	const who = `${harnessName(a.harness)}${a.project ? ` · ${a.project}` : ""}`;
	const title =
		alert.kind === "waiting" ? `${who} is waiting for you` : `${who} finished`;

	return (
		<aside
			className="cw-alert"
			role="status"
			aria-live="polite"
			data-testid="agent-alert-banner"
		>
			<AgentEmblem
				id={a.id}
				mood={alert.kind === "waiting" ? "waiting" : "idle"}
				size="sm"
			/>
			<button
				type="button"
				className="cw-alert-body"
				onClick={() => setAlert(null)}
			>
				<strong>{title}</strong>
				<span>{alert.detail}</span>
			</button>
			<button
				type="button"
				className="cw-alert-show"
				onClick={() => {
					clearTimeout(timer.current);
					setAlert(null);
					navigate({ view: "agent", id: a.id });
				}}
			>
				Show
			</button>
		</aside>
	);
}

export default observer(AgentAlertBannerImpl);
