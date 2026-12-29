import { useEffect, useRef, useState } from "react";
import type { AgentRow } from "../api/types.ts";
import { effect, observer } from "../base/signals.ts";
import { harnessName } from "../ds/ui/agent-avatar.tsx";
import { inApp } from "../features/notify/prefs.ts";
import { type AgentAlert, setAgentAlertHandlers } from "../lib/agent-alert.ts";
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
	agentId: string;
	agent?: AgentRow;
	kind: "waiting" | "done" | "failed";
	title?: string;
	detail: string;
}

const DONE_DEDUP_MS = 15_000;

function findAgent(id: string): AgentRow | undefined {
	for (const a of recent.peek()) {
		if (a.id === id) return a;
	}
	const n = nodes.get(id);
	return n?.kind === "agent" && n.agent ? n.agent : undefined;
}

function activeAgentId(): string | null {
	const r = route.peek();
	if (r.view === "agent" || r.view === "approval" || r.view === "changes")
		return r.id;
	if (r.view === "subagent") return r.id;
	return null;
}

function AgentAlertBannerImpl() {
	const [alert, setAlert] = useState<AlertItem | null>(null);
	const seenAtt = useRef<Set<string> | null>(null);
	const prevState = useRef<Map<string, string>>(new Map());
	const recentDone = useRef<Map<string, number>>(new Map());
	const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

	const clear = () => {
		clearTimeout(timer.current);
		setAlert(null);
	};

	const show = (next: AlertItem) => {
		clearTimeout(timer.current);
		setAlert((prev) =>
			prev &&
			prev.agentId === next.agentId &&
			prev.kind === "done" &&
			next.kind === "done"
				? { ...next, key: prev.key }
				: next,
		);
		timer.current = setTimeout(
			() => setAlert(null),
			next.kind === "failed" ? 10_000 : 7000,
		);
	};

	useEffect(() => {
		setAgentAlertHandlers(
			(incoming: AgentAlert) => {
				if (!inApp.peek()) return;
				if (incoming.agentId === activeAgentId()) return;
				if (incoming.kind === "done" || incoming.kind === "failed") {
					recentDone.current.set(incoming.agentId, Date.now());
				}
				const agent = findAgent(incoming.agentId);
				show({
					key: incoming.key,
					agentId: incoming.agentId,
					...(agent ? { agent } : {}),
					kind: incoming.kind,
					...(incoming.title ? { title: incoming.title } : {}),
					detail: incoming.detail,
				});
			},
			(agentId?: string) => {
				setAlert((prev) => {
					if (!prev) return null;
					if (agentId && prev.agentId !== agentId) return prev;
					clearTimeout(timer.current);
					return null;
				});
			},
		);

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
				if (!inApp.peek() || item.agent.id === openId) continue;
				show({
					key: `att:${item.id}`,
					agentId: item.agent.id,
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
			const now = Date.now();
			for (const [id, a] of snap) {
				const before = prevState.current.get(id);
				prevState.current.set(id, a.state);
				if (before === "busy" && a.state === "idle" && id !== openId) {
					if (!inApp.peek()) continue;
					const lastDone = recentDone.current.get(id);
					if (lastDone !== undefined && now - lastDone < DONE_DEDUP_MS)
						continue;
					recentDone.current.set(id, now);
					show({
						key: `done:${id}:${now}`,
						agentId: id,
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
			setAgentAlertHandlers(null, null);
			stopAtt();
			stopStates();
			clearTimeout(timer.current);
		};
	}, []);

	if (!alert) return null;
	const a = alert.agent;
	const who = a
		? `${harnessName(a.harness)}${a.project ? ` · ${a.project}` : ""}`
		: "Agent";
	const title =
		alert.title ??
		(alert.kind === "waiting"
			? `${who} is waiting for you`
			: alert.kind === "failed"
				? `${who} stopped with an error`
				: `${who} finished`);

	return (
		<aside
			className="cw-alert"
			role="status"
			aria-live="polite"
			data-testid="agent-alert-banner"
		>
			<AgentEmblem
				id={alert.agentId}
				mood={
					alert.kind === "waiting" || alert.kind === "failed"
						? "waiting"
						: "idle"
				}
				size="sm"
			/>
			<button type="button" className="cw-alert-body" onClick={clear}>
				<strong>{title}</strong>
				<span>{alert.detail}</span>
			</button>
			<button
				type="button"
				className="cw-alert-show"
				onClick={() => {
					clear();
					navigate({ view: "agent", id: alert.agentId });
				}}
			>
				Show
			</button>
		</aside>
	);
}

export default observer(AgentAlertBannerImpl);
