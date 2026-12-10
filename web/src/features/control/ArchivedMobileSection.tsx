import { ArrowUpRightIcon, ChevronRightIcon } from "lucide-react";
import { useState } from "react";
import { AgentAvatar } from "../../ds/index.ts";
import { navigate } from "../../lib/router.ts";
import { observer } from "../../lib/signals.ts";
import { IonItem } from "../../mobile/ionic.ts";
import {
	archivedOpen,
	fetchArchivedAgents,
	unarchiveRow,
	useFilteredArchived,
} from "./ArchiveTray.tsx";

export const ArchivedMobileSection = observer(function ArchivedMobileSection() {
	const shown = useFilteredArchived();
	const open = archivedOpen.value;
	const [busyId, setBusyId] = useState<string | null>(null);
	if (shown.length === 0) return null;
	return (
		<section className="p-list mt-2" aria-label="Archived agents">
			<div className="p-section" role="presentation">
				<button
					type="button"
					className="flex min-h-[44px] w-full items-center justify-between border-0 bg-transparent p-0 text-left"
					aria-expanded={open}
					onClick={() => {
						const next = !open;
						archivedOpen.value = next;
						if (next) void fetchArchivedAgents();
					}}
				>
					<h2>Archived ({shown.length})</h2>
					<ChevronRightIcon
						className={`p-sa-chev${open ? " is-open" : ""}`}
						aria-hidden="true"
					/>
				</button>
			</div>
			{open &&
				shown.map((a, i) => {
					const gf = i === 0;
					const gl = i === shown.length - 1;
					return (
						<div
							key={a.id}
							className={`p-vrow is-node${gf ? " gf" : ""}${gl ? " gl" : ""}`}
						>
							<div className="p-cell">
								<IonItem
									button
									detail={false}
									lines={gl ? "none" : "inset"}
									data-agent={a.id}
									onClick={() => navigate({ view: "agent", id: a.id })}
								>
									<span className="flex min-w-0 flex-1 items-center gap-2.5 py-1.5">
										<AgentAvatar harness={a.harness} size="list" />
										<span className="flex min-w-0 flex-1 flex-col">
											<span className="truncate font-medium text-[var(--ds-text)]">
												{a.name}
											</span>
											<span className="truncate text-xs text-[var(--ds-text-3)]">
												{a.project ? `${a.machine} · ${a.project}` : a.machine}
											</span>
										</span>
									</span>
									<button
										slot="end"
										type="button"
										className="inline-flex min-h-[36px] shrink-0 items-center gap-1 rounded-full border border-[var(--ds-control-border)] bg-[var(--ds-control)] px-3 text-xs font-medium text-[var(--ds-text)]"
										disabled={busyId === a.id}
										aria-label={`Unarchive ${a.name}`}
										onClick={(e) => {
											e.stopPropagation();
											if (!busyId) void unarchiveRow(a, setBusyId);
										}}
									>
										<ArrowUpRightIcon className="size-3.5" aria-hidden="true" />
										{busyId === a.id ? "…" : "Unarchive"}
									</button>
								</IonItem>
							</div>
						</div>
					);
				})}
		</section>
	);
});
