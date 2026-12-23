import { useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
import type {
	HostedTaskDetail as Detail,
	HostedProvider,
	HostedReport,
} from "../../../../src/hosted/wire.ts";
import { request } from "../../api/client.ts";
import { Btn } from "../../components/ui/kit.tsx";
import { queryClient } from "../../data/hooks.ts";
import { Select } from "../../ds/index.ts";
import { HostedAction, HostedNote, OpenTaskLink } from "./HostedAction.tsx";
import { taskUrl } from "./providers.ts";

const BOX_CLS =
	"max-w-full m-0 p-(--ds-space-3) border border-[var(--ds-border)] rounded-[var(--ds-radius-md)] bg-[var(--ds-surface)] text-[var(--ds-text)]";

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
	const field = useId();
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
			? "That machine cannot be reached. Choose a connected machine, or try again."
			: "Only the task information above is available.";

	function load() {
		setRequested(machine);
		void queryClient.fetchQuery(detailQuery(machine)).catch(() => {});
	}

	return (
		<div className="grid grid-cols-[minmax(0,1fr)] gap-(--ds-space-2) w-full min-w-0 text-[var(--ds-text-2)]">
			{!sources.length && !requested ? (
				<p>No connected machine can load more details now.</p>
			) : (
				<div className="flex flex-wrap items-end gap-(--ds-space-2)">
					<label className="grid gap-(--ds-space-1) min-w-0" htmlFor={field}>
						Details from
						<Select
							id={field}
							value={machine}
							onChange={(event) => setMachine(event.currentTarget.value)}
						>
							{!online && (
								<option value={machine}>
									{machine
										? "Previous machine unavailable"
										: "Choose a machine"}
								</option>
							)}
							{sources.map((source) => (
								<option key={source.machineId} value={source.machineId}>
									{source.name}
								</option>
							))}
						</Select>
					</label>
					<Btn
						cls="ds-btn"
						disabled={!online || query.isFetching}
						onClick={load}
					>
						{shown && query.isFetching ? "Loading…" : "Load provider details"}
					</Btn>
				</div>
			)}
			{sourceLost && (
				<HostedNote tone="issue">
					Choose a connected machine to load current details.
				</HostedNote>
			)}
			{shown && (query.isError || detail?.state === "unavailable") && (
				<HostedNote tone="issue">{unavailable}</HostedNote>
			)}
			{shown &&
				!query.isError &&
				detail?.state === "ready" &&
				(detail.detail.kind === "text" ? (
					<div
						className={`${BOX_CLS} max-h-80 overflow-auto [&_pre]:m-0 [&_pre]:whitespace-pre-wrap [&_pre]:break-words`}
						role="region"
						aria-label="Provider output"
						// biome-ignore lint/a11y/noNoninteractiveTabindex: Keyboard access to the scrollable output.
						tabIndex={0}
					>
						<pre>{detail.detail.text}</pre>
					</div>
				) : (
					<div className={BOX_CLS}>
						<strong>{detail.detail.task.title}</strong>
						<p>
							{[detail.detail.task.status, detail.detail.task.context]
								.filter(Boolean)
								.join(" · ")}
						</p>
						{href && href !== listedUrl && (
							<OpenTaskLink href={href} provider={provider} />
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
