import { useQuery } from "@tanstack/react-query";
import { ArrowUpRightIcon } from "lucide-react";
import { useState } from "react";
import type {
	HostedTaskDetail as Detail,
	HostedProvider,
	HostedReport,
} from "../../../../src/hosted/wire.ts";
import { request } from "../../api/client.ts";
import { queryClient } from "../../data/hooks.ts";
import { HostedAction } from "./HostedAction.tsx";
import { providers, taskUrl } from "./providers.ts";

export function HostedTaskDetail({
	provider,
	id,
	listedUrl,
	sources,
	onAccepted,
	active,
}: {
	provider: HostedProvider;
	id: string;
	listedUrl?: string;
	sources: HostedReport["machines"];
	onAccepted: () => void;
	active: boolean;
}) {
	const [machine, setMachine] = useState(sources[0]?.machineId ?? "");
	const [requested, setRequested] = useState("");
	const online = sources.some((s) => s.machineId === machine);
	function detailQuery(source: string) {
		return {
			queryKey: ["hosted-task", provider, id, source],
			queryFn: ({ signal }: { signal: AbortSignal }) =>
				request<Detail>(
					`/hosted/${provider}/tasks/${encodeURIComponent(id)}?${new URLSearchParams({ machine: source })}`,
					{ signal },
				),
			retry: false,
			staleTime: 0,
		};
	}

	const sourceLost =
		!!requested && !sources.some((s) => s.machineId === requested);
	const shown = !!requested && requested === machine && !sourceLost;
	const query = useQuery(
		{
			...detailQuery(requested),
			enabled: shown && active,
			refetchInterval: shown && active ? 30_000 : false,
		},
		queryClient,
	);
	const detail = query.data;
	const href =
		detail?.state === "ready" && detail.detail.kind === "task"
			? taskUrl(detail.detail.task.url, provider)
			: undefined;
	const ready =
		shown && !query.isFetching && !query.isError && detail?.state === "ready";
	const followUp =
		ready &&
		detail.detail.kind === "task" &&
		detail.detail.task.canFollowUp === true;
	const followUpSources = sources.filter(
		(source) => followUp && source.machineId === requested,
	);
	const unavailable =
		detail?.state === "unavailable" && detail.reason === "source-unreachable"
			? "This machine is no longer available. Choose another connection or try again."
			: "Could not load provider details. The task information above is still available.";

	function load() {
		setRequested(machine);
		void queryClient.fetchQuery(detailQuery(machine)).catch(() => {
			// The observer renders request errors with the listing metadata.
		});
	}

	return (
		<div className="grid gap-[0.45rem] w-full text-[var(--ds-text-2)]">
			{!sources.length && !requested ? (
				<p>No current connection to load provider details.</p>
			) : (
				<div className="flex flex-wrap items-end gap-[0.4rem]">
					<label className="grid gap-[0.2rem]">
						Details from
						<select
							className="max-w-full min-h-[2.35rem] px-[0.5rem] py-[0.35rem] border border-(--ds-border-strong) rounded-[0.45rem] bg-(--ds-surface) text-(--ds-text)"
							value={machine}
							onChange={(event) => setMachine(event.target.value)}
						>
							{!online && (
								<option value={machine}>
									{machine ? "Previous source unavailable" : "Choose a machine"}
								</option>
							)}
							{sources.map((source) => (
								<option key={source.machineId} value={source.machineId}>
									{source.name}
								</option>
							))}
						</select>
					</label>
					<button
						className="hosted-button"
						type="button"
						disabled={!online || query.isFetching}
						onClick={load}
					>
						{shown && query.isFetching ? "Loading…" : "Load provider details"}
					</button>
				</div>
			)}
			{sourceLost && (
				<p
					className="m-0 p-[0.55rem] rounded-[0.45rem] text-(--ds-text-2) bg-(--ds-surface-2)"
					data-tone="issue"
					role="status"
				>
					The selected source is no longer current. Choose a connected machine
					to load details.
				</p>
			)}
			{shown && (query.isError || detail?.state === "unavailable") && (
				<p
					className="m-0 p-[0.55rem] rounded-[0.45rem] text-(--ds-text-2) bg-(--ds-surface-2)"
					data-tone="issue"
					role="status"
				>
					{unavailable}
				</p>
			)}
			{shown &&
				!query.isError &&
				detail?.state === "ready" &&
				(detail.detail.kind === "text" ? (
					<div
						className="max-w-full m-0 p-[0.65rem] border border-[var(--ds-border)] rounded-[0.45rem] bg-[var(--ds-surface)] text-[var(--ds-text)] max-h-80 overflow-auto [&_pre]:m-0 [&_pre]:whitespace-pre-wrap [&_pre]:break-words"
						role="region"
						aria-label="Provider output"
						// biome-ignore lint/a11y/noNoninteractiveTabindex: Keyboard access to the scrollable output.
						tabIndex={0}
					>
						<pre>{detail.detail.text}</pre>
					</div>
				) : (
					<div className="max-w-full m-0 p-[0.65rem] border border-[var(--ds-border)] rounded-[0.45rem] bg-[var(--ds-surface)] text-[var(--ds-text)]">
						<strong>{detail.detail.task.title}</strong>
						<p>
							{[detail.detail.task.status, detail.detail.task.context]
								.filter(Boolean)
								.join(" · ")}
						</p>
						{href && href !== listedUrl && (
							<a
								className="hosted-button"
								href={href}
								target="_blank"
								rel="noopener noreferrer"
							>
								Open in {providers[provider].name}
								<ArrowUpRightIcon aria-hidden="true" />
							</a>
						)}
					</div>
				))}
			{provider === "cursor" && (
				<HostedAction
					provider={provider}
					id={id}
					machines={followUpSources}
					onAccepted={() => {
						onAccepted();
						void query.refetch();
					}}
					onRejected={() => void query.refetch()}
					unavailable={
						ready && !followUp
							? "Follow-up is available after an active task’s current run finishes."
							: undefined
					}
				/>
			)}
		</div>
	);
}
