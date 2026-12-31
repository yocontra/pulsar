import { useQuery } from "@tanstack/react-query";
import {
	ChevronDownIcon,
	CloudIcon,
	RefreshCwIcon,
	SearchIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type {
	HostedPage,
	HostedProvider,
	HostedReport,
} from "../../../../src/hosted/wire.ts";
import { request } from "../../api/client.ts";
import { queryClient } from "../../data/hooks.ts";
import { ErrorState, LoadingRows, PageHeader, Select } from "../../ds/index.ts";
import { Btn } from "../../ds/ui/kit.tsx";
import { sentence } from "../../lib/format.ts";
import type { PageProps } from "../../lib/registry.tsx";
import {
	HostedAction,
	HostedNote,
	NOTE_CLS,
	OpenTaskLink,
} from "./HostedAction.tsx";
import { HostedReceipts } from "./HostedReceipts.tsx";
import { HostedTaskDetail } from "./HostedTaskDetail.tsx";
import { providers, taskUrl } from "./providers.ts";
import "./hosted.css";

const providerIds = Object.keys(providers) as HostedProvider[];
type Task = HostedReport["tasks"][number] & {
	/** Read before the last report, and not in that report. */
	old?: boolean;
};
type Machine = HostedReport["machines"][number];
type Observation = HostedReport["providers"][number];
type Page = Extract<HostedPage, { state: "ready" }>;
/** The loaded tasks of one source; `at` is the report they came with. */
type Loaded = {
	nextCursor?: Page["nextCursor"];
	tasks: Map<string, Page["tasks"][number] & { at: number }>;
};

const sourceKey = (source: Observation) =>
	`${source.provider}:${source.machineId}`;

/** A new task pushes another one off the first page: keep what was there. */
function keepRecent(
	loaded: Loaded["tasks"],
	report: HostedReport | undefined,
	key: string,
) {
	const tasks = new Map(loaded);
	for (const task of report?.tasks ?? [])
		if (task.sources.some((s) => `${task.provider}:${s.machineId}` === key))
			tasks.set(task.id, { ...task, at: 0 });
	return tasks;
}

function withOlderTasks(
	recent: Task[],
	sources: Observation[],
	machines: Map<string, Machine>,
	pages: Map<string, Loaded>,
	reportAt: number,
): Task[] {
	const tasks = new Map(recent.map((task) => [task.id, task]));
	for (const source of sources) {
		const { provider, machineId } = source;
		const state = machines.get(machineId)?.state;
		const origin = {
			machineId,
			state:
				state === "reachable" && source.state !== "ready"
					? ("stale" as const)
					: (state ?? "offline"),
		};
		for (const { at, ...task } of pages
			.get(sourceKey(source))
			?.tasks.values() ?? []) {
			const existing = tasks.get(task.id);
			if (!existing)
				tasks.set(task.id, {
					...task,
					provider,
					sources: [origin],
					old: at < reportAt,
				});
			else if (!existing.sources.some((s) => s.machineId === machineId))
				tasks.set(task.id, {
					...existing,
					sources: [...existing.sources, origin],
				});
		}
	}
	return [...tasks.values()].sort(
		(a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0),
	);
}

function timestamp(ms: number | null) {
	if (ms === null || !Number.isFinite(new Date(ms).getTime())) return null;
	const date = new Date(ms);
	return (
		<time dateTime={date.toISOString()}>
			{date.toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}
		</time>
	);
}

function taskStatus(status: string) {
	return sentence(
		(/^[A-Z_]+$/.test(status) ? status.toLowerCase() : status).replaceAll(
			"_",
			" ",
		),
	);
}

function taskTone(status: string) {
	if (/^(completed?|finished|succeeded|success)$/i.test(status)) return "ready";
	if (/^(failed|error|cancelled|canceled)$/i.test(status)) return "issue";
	if (/^(running|queued|in[_ -]?progress|creating)$/i.test(status))
		return "active";
	return "neutral";
}

const BADGE_CLS =
	"px-(--ds-space-2) py-(--ds-space-1) rounded-[var(--ds-radius-sm)] bg-(--ds-surface-2) text-(--ds-text-2) text-(length:--ds-text-caption)";

function TaskRow({
	expanded,
	task,
	machines,
	available,
	refresh,
	hidden,
	canWrite,
}: {
	task: Task;
	machines: Map<string, Machine>;
	available: Machine[];
	refresh: () => void;
	expanded: boolean;
	hidden: boolean;
	canWrite: boolean;
}) {
	const [hasOpened, setHasOpened] = useState(expanded);
	const [open, setOpen] = useState(expanded);
	const href = taskUrl(task.url, task.provider);
	const current =
		canWrite &&
		task.sources.some(
			(s) =>
				s.state === "reachable" &&
				machines.get(s.machineId)?.state === "reachable",
		);
	const origins = available.filter((m) =>
		task.sources.some(
			(s) => s.machineId === m.machineId && s.state === "reachable",
		),
	);
	return (
		<li className="border-t border-(--ds-border)" hidden={hidden}>
			<details
				open={open}
				onToggle={(event) => {
					setOpen(event.currentTarget.open);
					if (event.currentTarget.open) setHasOpened(true);
				}}
			>
				<summary className="flex flex-wrap items-center gap-x-(--ds-space-3) gap-y-(--ds-space-2) min-h-(--ds-hit) px-(--ds-space-1) py-(--ds-space-3) hover:bg-(--ds-surface-hover)">
					<span className="grid flex-1 basis-36 gap-(--ds-space-1) min-w-0">
						<strong className="font-[620]">{task.title}</strong>
						{task.context && (
							<span className="text-(--ds-text-2) text-(length:--ds-text-secondary)">
								{task.context}
							</span>
						)}
					</span>
					<span className="flex flex-wrap gap-(--ds-space-1) min-w-0">
						{task.status && (
							<span
								className={`${BADGE_CLS}${taskTone(task.status) === "active" ? " text-(--ds-busy-text)" : ""}`}
								data-tone={taskTone(task.status)}
							>
								{taskStatus(task.status)}
							</span>
						)}
						{(!current || task.old) && (
							<span className={BADGE_CLS} data-tone="issue">
								Last known
							</span>
						)}
					</span>
					<ChevronDownIcon className="hosted-chevron" aria-hidden="true" />
				</summary>
				<div className="grid justify-items-start gap-(--ds-space-2) p-(--ds-space-3) mb-2 rounded-[var(--ds-radius-md)] bg-(--ds-surface-2) [&_dl]:m-0 [&_dl]:grid [&_dl]:gap-(--ds-space-2) [&_dl]:w-full [&_dd]:m-0 [&_dd]:min-w-0">
					<dl>
						{task.updatedAt !== null && (
							<div>
								<dt>Updated</dt>
								<dd>{timestamp(task.updatedAt)}</dd>
							</div>
						)}
						<div>
							<dt>Observed by</dt>
							<dd>
								<ul className="m-0 p-0 list-none">
									{task.sources.map((s) => (
										<li key={s.machineId}>
											{machines.get(s.machineId)?.name ?? s.machineId}{" "}
											<span className="text-(--ds-text-2) text-(length:--ds-text-secondary)">
												·{" "}
												{
													{
														reachable: "Up to date",
														stale: "Last known",
														offline: "Offline",
														unavailable: "Unavailable",
													}[
														task.old && s.state === "reachable"
															? "stale"
															: s.state
													]
												}
											</span>
										</li>
									))}
								</ul>
							</dd>
						</div>
					</dl>
					{href && <OpenTaskLink href={href} provider={task.provider} />}
					{hasOpened && (
						<HostedTaskDetail
							provider={task.provider}
							id={task.id}
							listedUrl={href}
							sources={canWrite ? origins : []}
							onAccepted={refresh}
							active={open && !hidden}
						/>
					)}
				</div>
			</details>
		</li>
	);
}

function ProviderSources({
	observations,
	machines,
}: {
	observations: HostedReport["providers"];
	machines: Map<string, Machine>;
}) {
	return (
		<details className="mt-(--ds-space-2) border-t border-(--ds-border)">
			<summary className="flex items-center gap-(--ds-space-2) min-h-(--ds-hit) font-semibold">
				Connections{" "}
				<ChevronDownIcon className="hosted-chevron" aria-hidden="true" />
			</summary>
			<ul className="m-0 p-0 list-none grid gap-(--ds-space-2)">
				{[...machines.values()].map((m) => {
					const o = observations.find(
						(observation) => observation.machineId === m.machineId,
					);
					const label =
						m.state === "offline"
							? "Machine offline"
							: m.state !== "reachable"
								? "Hosted status unavailable"
								: o?.state === "ready"
									? "Connected"
									: o?.state === "stale"
										? "Showing last available results"
										: o?.detail === "not-configured"
											? "Connection not set up"
											: o?.detail === "read-failed"
												? "Could not read tasks"
												: "No provider status";
					return (
						<li
							key={m.machineId}
							className="grid gap-(--ds-space-1) p-(--ds-space-2) rounded-[var(--ds-radius-md)] bg-(--ds-surface-2) [&_:is(span,small)]:text-(--ds-text-2)"
						>
							<strong>{m.name}</strong>
							<span>{label}</span>
							{o?.observedAt != null && (
								<small>Last successful read {timestamp(o.observedAt)}</small>
							)}
						</li>
					);
				})}
				{!machines.size && (
					<li className="grid gap-(--ds-space-1) p-(--ds-space-2) rounded-[var(--ds-radius-md)] bg-(--ds-surface-2)">
						No machines reported hosted status.
					</li>
				)}
			</ul>
		</details>
	);
}

export function HostedView({ params }: Pick<PageProps, "params">) {
	const [filter, setFilter] = useState<HostedProvider | "all">("all");
	const [search, setSearch] = useState(params.task ?? "");
	const [pages, setPages] = useState(new Map<string, Loaded>());
	const [loading, setLoading] = useState("");
	const [pageError, setPageError] = useState("");
	const forceRefresh = useRef(false);
	const query = useQuery(
		{
			queryKey: ["hosted"],
			queryFn: ({ signal }) => {
				const path = forceRefresh.current ? "/hosted?refresh=1" : "/hosted";
				forceRefresh.current = false;
				return request<HostedReport>(path, { signal });
			},
			refetchInterval: 30_000,
			retry: false,
		},
		queryClient,
	);
	const report = query.data;
	useEffect(() => {
		setPages((previous) =>
			previous.size
				? new Map(
						[...previous].map(([key, page]) => [
							key,
							{ ...page, tasks: keepRecent(page.tasks, report, key) },
						]),
					)
				: previous,
		);
	}, [report]);
	const refresh = () => {
		void query.refetch();
	};
	const reload = () => {
		forceRefresh.current = true;
		void queryClient.refetchQueries({
			queryKey: ["hosted-task"],
			type: "active",
		});
		return query.refetch();
	};
	const machines = new Map(report?.machines.map((m) => [m.machineId, m]));
	const canWrite = !!report && !query.isError;
	const needle = search.trim().toLowerCase();

	async function older(source: Observation, cursor: string) {
		const key = sourceKey(source);
		setLoading(key);
		setPageError("");
		try {
			const query = new URLSearchParams({ machine: source.machineId, cursor });
			const page = await request<HostedPage>(
				`/hosted/${source.provider}/older?${query}`,
			);
			if (page.state !== "ready") throw new Error();
			const now = queryClient.getQueryState<HostedReport>(["hosted"]);
			setPages((previous) => {
				// `report` is the one the cursor came from.
				const tasks = keepRecent(
					keepRecent(previous.get(key)?.tasks ?? new Map(), report, key),
					now?.data,
					key,
				);
				for (const task of page.tasks)
					tasks.set(task.id, { ...task, at: now?.dataUpdatedAt ?? 0 });
				return new Map(previous).set(key, {
					nextCursor: page.nextCursor,
					tasks,
				});
			});
		} catch {
			setPageError(key);
		} finally {
			setLoading("");
		}
	}

	return (
		<div className="hosted-view grid grid-cols-[minmax(0,1fr)] min-w-0 content-start gap-(--ds-space-4) max-w-[75rem] mx-auto px-[clamp(0.75rem,3vw,1.25rem)] pt-4 pb-6 text-(--ds-text) text-(length:--ds-text-body)">
			{report && (
				<div className="hosted-toolbar flex flex-wrap gap-(--ds-space-2) items-center">
					<label className="flex flex-1 basis-56 max-[480px]:basis-full items-center gap-(--ds-space-2) min-w-0 ps-(--ds-space-3) bg-(--ds-surface) border border-(--ds-border) rounded-[var(--ds-radius-lg)]">
						<SearchIcon aria-hidden="true" />
						<input
							className="w-full border-0 bg-transparent text-inherit [font:inherit] py-(--ds-space-2) pe-(--ds-space-2) ps-0"
							type="search"
							aria-label="Search hosted tasks"
							placeholder="Search tasks"
							value={search}
							onChange={(event) => setSearch(event.target.value)}
						/>
					</label>
					<Select
						wrapClassName="max-[480px]:flex-1 min-w-0"
						aria-label="Filter by provider"
						value={filter}
						onChange={(event) =>
							setFilter(event.currentTarget.value as typeof filter)
						}
						options={[
							{ value: "all", label: "All providers" },
							...providerIds.map((id) => ({
								value: id,
								label: providers[id].name,
							})),
						]}
					/>
					<Btn
						cls="ds-btn"
						onClick={() => void reload()}
						disabled={query.isFetching}
					>
						<RefreshCwIcon aria-hidden="true" />{" "}
						{query.isFetching ? "Refreshing…" : "Refresh"}
					</Btn>
				</div>
			)}
			<HostedReceipts />
			{query.isPending && <LoadingRows rows={4} label="Loading hosted tasks" />}
			{query.isError &&
				(report ? (
					<HostedNote tone="issue">
						Couldn’t refresh hosted tasks. These are saved tasks. Actions are
						paused until a refresh works.
					</HostedNote>
				) : (
					<>
						<ErrorState
							what="load hosted tasks"
							error={query.error}
							onRetry={reload}
						/>
						<p className="hosted-about">
							This page shows cloud tasks from{" "}
							{providerIds.map((id) => providers[id].name).join(", ")} that your
							machines can read.
						</p>
					</>
				))}
			{report &&
				providerIds.map((provider) => {
					const observations = report.providers.filter(
						(o) => o.provider === provider,
					);
					const items = withOlderTasks(
						report.tasks.filter((task) => task.provider === provider),
						observations,
						machines,
						pages,
						query.dataUpdatedAt,
					);
					const available = observations.flatMap((o) => {
						const machine = machines.get(o.machineId);
						return machine?.state === "reachable" && o.state === "ready"
							? [machine]
							: [];
					});
					const matching = new Set(
						items
							.filter((task) =>
								[
									task.title,
									taskStatus(task.status),
									task.context,
									task.id,
								].some((value) => value?.toLowerCase().includes(needle)),
							)
							.map((task) => task.id),
					);
					const stale = observations.some((o) => o.state === "stale");
					return (
						<section
							className="min-w-0 px-4 py-(--ds-space-4) border border-(--ds-border) rounded-[var(--ds-radius-lg)] bg-(--ds-surface) shadow-(--ds-shadow-xs,0_1px_2px_rgba(0,0,0,0.04)) [overflow-wrap:anywhere]"
							key={provider}
							hidden={filter !== "all" && filter !== provider}
							aria-label={providers[provider].name}
						>
							<header className="flex items-center gap-(--ds-space-2) mb-(--ds-space-3) min-w-0">
								<CloudIcon
									className="box-content w-[1.1rem] h-[1.1rem] p-(--ds-space-2) rounded-[var(--ds-radius-md)] text-(--ds-text-2) bg-(--ds-surface-2)"
									aria-hidden="true"
								/>
								<div className="min-w-0">
									<h2 className="m-0 text-(length:--ds-text-title3) font-[650]">
										{providers[provider].name}
									</h2>
									<p className="m-0 text-(--ds-text-2) text-(length:--ds-text-secondary)">
										{canWrite && available.length
											? `${available.length} connected`
											: stale || items.length
												? "Last known results"
												: "No live connection"}{" "}
										· {items.length} {items.length === 1 ? "task" : "tasks"}
									</p>
								</div>
							</header>
							<HostedAction
								provider={provider}
								machines={canWrite ? available : []}
								onAccepted={refresh}
							/>
							<ul className="m-0 p-0 list-none not-empty:mt-(--ds-space-3)">
								{items.map((task) => (
									<TaskRow
										expanded={
											params.task === task.id && params.provider === provider
										}
										key={task.id}
										task={task}
										machines={machines}
										available={available}
										refresh={refresh}
										hidden={!matching.has(task.id)}
										canWrite={canWrite}
									/>
								))}
							</ul>
							{!matching.size && (
								<p className={NOTE_CLS}>
									{items.length
										? "No tasks match your search."
										: available.length
											? "No recent tasks."
											: `No machine is connected to ${providers[provider].name}. Connect it on a machine to see its tasks here.`}
								</p>
							)}
							{canWrite &&
								observations.map((source) => {
									const key = sourceKey(source);
									const machine = available.find(
										(m) => m.machineId === source.machineId,
									);
									const cursor = pages.has(key)
										? pages.get(key)?.nextCursor
										: source.nextCursor;
									if (!machine || !cursor) return null;
									return (
										<div key={key}>
											<Btn
												cls="ds-btn"
												disabled={!!loading}
												onClick={() => void older(source, cursor)}
											>
												{loading === key
													? "Loading…"
													: `Load older tasks from ${machine.name}`}
											</Btn>
											{pageError === key && (
												<p role="alert">
													Couldn’t load older tasks. Try again.
												</p>
											)}
										</div>
									);
								})}
							<ProviderSources
								observations={observations}
								machines={machines}
							/>
						</section>
					);
				})}
		</div>
	);
}

export function HostedDesktop({ params }: PageProps) {
	return (
		<main className="min-h-0 min-w-0 overflow-x-hidden overflow-y-auto [container-type:inline-size]">
			<PageHeader title="Hosted tasks" className="hosted-head" />
			<HostedView key={JSON.stringify(params)} params={params} />
		</main>
	);
}
