import {
	ActivityIcon,
	BotIcon,
	GaugeIcon,
	WrenchIcon,
	XIcon,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { request } from "../api/client.ts";
import type {
	AgentRow,
	SubagentList,
	SubagentRow,
	TranscriptEvent,
} from "../api/types.ts";
import { Btn } from "../ds/ui/kit.tsx";

interface PluginSummaryItem {
	id: string;
	name: string;
	source?: string;
	enabled: boolean;
	status?: { state?: string; error?: string };
}

interface SessionInspectorProps {
	agent: AgentRow;
	events: readonly TranscriptEvent[];
	open: boolean;
	onClose: () => void;
}

function estimateContextUsage(
	agent: AgentRow,
	events: readonly TranscriptEvent[],
): { used: number; limit: number; pct: number } {
	const meta = (
		agent as unknown as { context?: { used?: number; limit?: number } }
	).context;
	if (
		meta &&
		typeof meta.used === "number" &&
		typeof meta.limit === "number" &&
		meta.limit > 0
	) {
		return {
			used: meta.used,
			limit: meta.limit,
			pct: Math.min(100, Math.round((meta.used / meta.limit) * 100)),
		};
	}
	let chars = 0;
	for (const ev of events) {
		if (ev.text) chars += ev.text.length;
		if (ev.tool?.input) {
			try {
				chars += JSON.stringify(ev.tool.input).length;
			} catch {}
		}
	}
	const used = Math.round(chars / 4);
	const limit = 200_000;
	return {
		used,
		limit,
		pct: Math.min(100, Math.round((used / limit) * 100)),
	};
}

function formatNum(n: number): string {
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
	if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
	return String(n);
}

export function SessionInspector({
	agent,
	events,
	open,
	onClose,
}: SessionInspectorProps) {
	const [plugins, setPlugins] = useState<PluginSummaryItem[] | null>(null);
	const [subagents, setSubagents] = useState<SubagentRow[] | null>(null);

	useEffect(() => {
		if (!open) return;
		const ac = new AbortController();
		void fetch("/api/plugins/web/manage/list", {
			headers: { "X-Pulsar": "1" },
			signal: ac.signal,
		})
			.then((r) => (r.ok ? r.json() : null))
			.then((data: { plugins?: PluginSummaryItem[] } | null) => {
				if (!ac.signal.aborted && data?.plugins) setPlugins(data.plugins);
			})
			.catch(() => {
				if (!ac.signal.aborted) setPlugins([]);
			});

		void request<SubagentList>(
			`/agents/${encodeURIComponent(agent.id)}/subagents`,
			{ signal: ac.signal },
		)
			.then((res) => {
				if (!ac.signal.aborted) setSubagents(res.items ?? []);
			})
			.catch(() => {
				if (!ac.signal.aborted) setSubagents([]);
			});

		return () => ac.abort();
	}, [open, agent.id]);

	const toolCounts = useMemo(() => {
		const counts = new Map<string, number>();
		for (const ev of events) {
			if (ev.kind === "tool_call" && ev.tool?.name) {
				counts.set(ev.tool.name, (counts.get(ev.tool.name) ?? 0) + 1);
			}
		}
		return [...counts.entries()].sort((a, b) => b[1] - a[1]);
	}, [events]);

	const mcpTools = useMemo(
		() =>
			toolCounts.filter(
				([name]) => name.includes("__") || name.startsWith("mcp"),
			),
		[toolCounts],
	);

	const receipts = useMemo(() => {
		return events
			.filter((ev) => ev.pulsar || ev.role === "user")
			.slice(-12)
			.reverse();
	}, [events]);

	const ctx = useMemo(
		() => estimateContextUsage(agent, events),
		[agent, events],
	);

	if (!open) return null;

	return (
		<aside
			aria-label="Session inspector"
			className="flex w-[320px] max-w-[90vw] flex-none flex-col border-l border-[var(--d-line)] bg-[var(--ds-surface-1,var(--d-side))] text-[13px] overflow-y-auto"
		>
			<div className="flex items-center justify-between border-b border-[var(--d-line)] px-4 py-3">
				<h2 className="m-0 text-[13px] font-semibold">Session Inspector</h2>
				<Btn
					cls="ds-btn is-sm is-ghost"
					aria-label="Close inspector"
					onClick={onClose}
				>
					<XIcon className="size-4" aria-hidden="true" />
				</Btn>
			</div>

			<div className="flex flex-col gap-4 p-4">
				{/* Context Meter */}
				<section aria-label="Context meter">
					<div className="flex items-center justify-between text-[12px] font-medium text-[var(--ds-text-2)]">
						<span className="flex items-center gap-1.5">
							<GaugeIcon className="size-3.5" aria-hidden="true" />
							Context
						</span>
						<span>
							~{formatNum(ctx.used)} / {formatNum(ctx.limit)} ({ctx.pct}%)
						</span>
					</div>
					<div className="mt-1.5 h-2 w-full overflow-hidden rounded-full bg-muted">
						<div
							className="h-full rounded-full bg-primary"
							style={{ width: `${ctx.pct}%` }}
						/>
					</div>
				</section>

				{/* Active MCP Tools & Plugins */}
				<section aria-label="Active MCP tools">
					<div className="mb-1.5 flex items-center gap-1.5 text-[12px] font-medium text-[var(--ds-text-2)]">
						<WrenchIcon className="size-3.5" aria-hidden="true" />
						Active MCP Tools &amp; Plugins
					</div>
					{plugins && plugins.length > 0 && (
						<div className="mb-2 flex flex-wrap gap-1">
							{plugins
								.filter((p) => p.enabled)
								.map((p) => (
									<span
										key={p.id}
										className="rounded-full bg-[var(--ds-surface-2)] px-2 py-0.5 text-[11px] text-[var(--ds-text-2)]"
									>
										{p.id}
									</span>
								))}
						</div>
					)}
					{mcpTools.length > 0 ? (
						<ul className="m-0 flex flex-col gap-1 list-none p-0">
							{mcpTools.slice(0, 10).map(([name, count]) => (
								<li
									key={name}
									className="flex items-center justify-between gap-2 rounded bg-[var(--ds-surface-2)] px-2 py-1 text-[11px]"
								>
									<span className="truncate font-mono">{name}</span>
									<span className="text-[var(--ds-text-3)]">{count}×</span>
								</li>
							))}
						</ul>
					) : toolCounts.length > 0 ? (
						<p className="m-0 text-[12px] text-[var(--ds-text-3)]">
							{toolCounts.length} built-in tool type
							{toolCounts.length === 1 ? "" : "s"} used; no MCP calls yet.
						</p>
					) : (
						<p className="m-0 text-[12px] text-[var(--ds-text-3)]">
							No tool calls recorded in this window.
						</p>
					)}
				</section>

				{/* Queue & Receipt Timeline */}
				<section aria-label="Queue and receipt timeline">
					<div className="mb-1.5 flex items-center gap-1.5 text-[12px] font-medium text-[var(--ds-text-2)]">
						<ActivityIcon className="size-3.5" aria-hidden="true" />
						Queue &amp; Receipt Timeline
					</div>
					{agent.needsYou && (
						<div className="ds-banner mb-2 text-xs">
							Waiting: {agent.needsYou.reason}
							{agent.needsYou.detail ? ` — ${agent.needsYou.detail}` : ""}
						</div>
					)}
					{receipts.length === 0 ? (
						<p className="m-0 text-[12px] text-[var(--ds-text-3)]">
							No message receipts yet.
						</p>
					) : (
						<ul className="m-0 flex flex-col gap-1.5 list-none p-0 max-h-48 overflow-y-auto">
							{receipts.map((ev) => (
								<li
									key={ev.id}
									className="rounded bg-[var(--ds-surface-2)] px-2 py-1 text-[11px]"
								>
									<div className="flex items-center justify-between gap-2 text-[var(--ds-text-3)]">
										<span>
											{ev.pulsar?.messageId
												? `msg ${ev.pulsar.messageId.slice(0, 8)}`
												: ev.role}
										</span>
										<span>
											{new Date(ev.ts).toLocaleTimeString([], {
												hour: "2-digit",
												minute: "2-digit",
												second: "2-digit",
											})}
										</span>
									</div>
									<div className="truncate text-[var(--ds-text-2)]">
										{(ev.text ?? "").trim() || "(media / action)"}
									</div>
								</li>
							))}
						</ul>
					)}
				</section>

				{/* Per-subagent Token / Cost Breakdown */}
				<section aria-label="Subagent breakdown">
					<div className="mb-1.5 flex items-center gap-1.5 text-[12px] font-medium text-[var(--ds-text-2)]">
						<BotIcon className="size-3.5" aria-hidden="true" />
						Subagents
					</div>
					{!subagents ? (
						<p className="m-0 text-[12px] text-[var(--ds-text-3)]">Loading…</p>
					) : subagents.length === 0 ? (
						<p className="m-0 text-[12px] text-[var(--ds-text-3)]">
							No subagents spawned.
						</p>
					) : (
						<ul className="m-0 flex flex-col gap-1.5 list-none p-0">
							{subagents.map((s) => {
								const extra = s as unknown as {
									tokens?: number;
									costUsd?: number;
								};
								return (
									<li
										key={s.id}
										className="flex items-center justify-between gap-2 rounded bg-[var(--ds-surface-2)] px-2 py-1.5 text-[11px]"
									>
										<div className="min-w-0">
											<div className="truncate font-medium">{s.name}</div>
											<div className="text-[var(--ds-text-3)]">
												{s.state}
												{s.model ? ` · ${s.model}` : ""}
											</div>
										</div>
										<div className="text-right font-mono text-[var(--ds-text-2)] shrink-0">
											{typeof extra.tokens === "number"
												? `${formatNum(extra.tokens)} tok`
												: "—"}
											{typeof extra.costUsd === "number" && (
												<div className="text-[var(--ds-text-3)]">
													${extra.costUsd.toFixed(4)}
												</div>
											)}
										</div>
									</li>
								);
							})}
						</ul>
					)}
				</section>
			</div>
		</aside>
	);
}

export default SessionInspector;
