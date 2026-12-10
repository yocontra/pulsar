import { ArrowUpRightIcon, ChevronRightIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { ApiError, api, ProveCancelled, request } from "../../api/client.ts";
import type { AgentRow, ManageAgentResult } from "../../api/types.ts";
import { AgentAvatar } from "../../ds/index.ts";
import { navigate } from "../../lib/router.ts";
import { observer, signal } from "../../lib/signals.ts";
import { filter, hello, refreshAll, showToast } from "../../lib/store.ts";

const enc = encodeURIComponent;

function unarchiveAgent(agentId: string) {
	return api.acting<ManageAgentResult>(
		"agents.archive",
		{ agent: agentId },
		{ unarchive: true },
		(assertion) =>
			request<ManageAgentResult>(`/agents/${enc(agentId)}/unarchive`, {
				method: "POST",
				body: assertion === undefined ? {} : { assertion },
			}),
		"control",
	);
}

const archivedOpen = signal(false);
const archivedItems = signal<AgentRow[]>([]);
let archiveInit = false;
let archiveInFlight = false;
let archiveQueued = false;

export { archivedOpen };

export async function fetchArchivedAgents() {
	if (!hello.peek()) return;
	if (archiveInFlight) {
		archiveQueued = true;
		return;
	}
	archiveInFlight = true;
	try {
		const res = await api.agents({ archived: "only", limit: 50 });
		archivedItems.value = res.items;
	} catch {
		// Keep existing items on transient failure.
	} finally {
		archiveInFlight = false;
		if (archiveQueued) {
			archiveQueued = false;
			void fetchArchivedAgents();
		}
	}
}

function useArchivedSync() {
	useEffect(() => {
		if (!hello.value) return;
		if (!archiveInit) {
			archiveInit = true;
			void fetchArchivedAgents();
			addEventListener(
				"pulsar:archive-changed",
				() => void fetchArchivedAgents(),
			);
			void import("../../data/runtime.ts").then((r) => {
				r.live.on("ready", () => void fetchArchivedAgents());
			});
		}
	}, [hello.value]);
}

export function useFilteredArchived() {
	useArchivedSync();
	const items = archivedItems.value;
	const q = filter.value.trim().toLowerCase();
	return q
		? items.filter((a) =>
				`${a.name} ${a.project ?? ""} ${a.machine} ${a.branch ?? ""}`
					.toLowerCase()
					.includes(q),
			)
		: items;
}

export async function unarchiveRow(
	a: AgentRow,
	setBusyId: (id: string | null) => void,
) {
	setBusyId(a.id);
	try {
		await unarchiveAgent(a.id);
		archivedItems.value = archivedItems.peek().filter((x) => x.id !== a.id);
		showToast(`Unarchived ${a.name}`);
		dispatchEvent(new Event("pulsar:archive-changed"));
		void fetchArchivedAgents();
		void refreshAll();
	} catch (e) {
		if (!(e instanceof ProveCancelled))
			showToast(
				e instanceof ApiError ? e.message : `Could not unarchive ${a.name}`,
				"warn",
			);
	} finally {
		setBusyId(null);
	}
}

export const ArchivedTreeSection = observer(function ArchivedTreeSection({
	currentId,
}: {
	currentId: string | null;
}) {
	const shown = useFilteredArchived();
	const open = archivedOpen.value;
	const [busyId, setBusyId] = useState<string | null>(null);
	if (shown.length === 0) return null;
	return (
		<div className="mt-2 border-t border-[var(--ds-hairline)] pt-2">
			<button
				type="button"
				className="d-section w-full cursor-pointer border-0 bg-transparent text-left"
				aria-expanded={open}
				onClick={() => {
					const next = !open;
					archivedOpen.value = next;
					if (next) void fetchArchivedAgents();
				}}
			>
				<ChevronRightIcon
					className={`size-3.5 transition-transform ${open ? "rotate-90" : ""}`}
					aria-hidden="true"
				/>
				<span>Archived ({shown.length})</span>
			</button>
			{open && (
				<div className="flex flex-col gap-0.5 pb-2">
					{shown.map((a) => (
						<div
							key={a.id}
							className={`d-row d-two agent${currentId === a.id ? " current" : ""}`}
							style={{ paddingLeft: 10, height: 50 }}
						>
							<button
								type="button"
								className="row-main min-w-0 flex-1"
								onClick={() => navigate({ view: "agent", id: a.id })}
							>
								<AgentAvatar harness={a.harness} size="md" />
								<span className="d-lines min-w-0 flex-1">
									<span className="d-line1">
										<span
											className="d-name"
											title={`${a.name} on ${a.machine}`}
										>
											{a.name}
										</span>
									</span>
									<span className="d-line2">
										{a.project ? `${a.machine} · ${a.project}` : a.machine}
									</span>
								</span>
							</button>
							<button
								type="button"
								className="d-btn sm shrink-0"
								disabled={busyId === a.id}
								aria-label={`Unarchive ${a.name}`}
								onClick={() => !busyId && void unarchiveRow(a, setBusyId)}
							>
								<ArrowUpRightIcon className="size-3.5" aria-hidden="true" />
								<span>{busyId === a.id ? "…" : "Unarchive"}</span>
							</button>
						</div>
					))}
				</div>
			)}
		</div>
	);
});
