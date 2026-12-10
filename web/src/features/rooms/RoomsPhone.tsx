import {
	ArrowUpRightIcon,
	EyeIcon,
	FolderIcon,
	PlusIcon,
	UsersIcon,
} from "lucide-react";
import { useState } from "react";
import { api, errorText } from "../../api/client.ts";
import type { PageProps } from "../../lib/registry.tsx";
import { navigate } from "../../lib/router.ts";
import { observer } from "../../lib/signals.ts";
import { showToast } from "../../lib/store.ts";
import { IonButton } from "../../mobile/ionic.ts";
import { PageShell } from "../../mobile/ui/PageShell.tsx";
import { SheetShell } from "../../mobile/ui/SheetShell.tsx";
import { modalTitle, RoomModalBody } from "./RoomModals.tsx";
import {
	RoomFilterBar,
	RoomListItem,
	RoomWorkspace,
} from "./RoomWorkspace.tsx";
import { useRoomsData } from "./useRooms.ts";

export const RoomsPhone = observer(function RoomsPhone({
	arg,
	params,
}: PageProps) {
	const data = useRoomsData(arg, params, true);
	const [archiving, setArchiving] = useState(false);

	const openRoom = (slug: string) =>
		navigate({ view: "page", name: "rooms", arg: slug });

	const detailRoom = data.detail?.room;

	async function togglePhoneArchive() {
		if (!detailRoom || archiving) return;
		setArchiving(true);
		try {
			await api.archiveRoom(detailRoom.slug, !detailRoom.archived);
			showToast(
				detailRoom.archived
					? `Restored room:${detailRoom.slug}`
					: `Archived room:${detailRoom.slug}`,
			);
			await data.refreshNow(detailRoom.slug);
		} catch (err) {
			showToast(errorText(err, "Could not update archive status."), "warn");
		} finally {
			setArchiving(false);
		}
	}

	if (arg) {
		return (
			<PageShell
				title={detailRoom?.title ?? arg}
				subtitle={`room:${arg}`}
				route={{ view: "page", name: "rooms", arg }}
				large={false}
				scrollY={false}
				className="rooms-phone-detail"
				testId="rooms-detail-phone"
				end={
					detailRoom ? (
						<IonButton
							aria-label={detailRoom.archived ? "Restore room" : "Archive room"}
							title={detailRoom.archived ? "Restore room" : "Archive room"}
							disabled={archiving}
							onClick={() => void togglePhoneArchive()}
						>
							{detailRoom.archived ? (
								<ArrowUpRightIcon aria-hidden="true" />
							) : (
								<FolderIcon aria-hidden="true" />
							)}
						</IonButton>
					) : undefined
				}
			>
				{data.loadingDetail && !data.detail ? (
					<div className="rooms-status" role="status">
						Loading room:{arg}…
					</div>
				) : data.detailError ? (
					<div className="p-4">
						<p className="ctrl-alert" role="alert">
							{data.detailError}
						</p>
					</div>
				) : data.detail ? (
					<RoomWorkspace
						detail={data.detail}
						agents={data.agents}
						onRefresh={data.refreshNow}
						mobile
						showHeader={false}
					/>
				) : null}
			</PageShell>
		);
	}

	return (
		<>
			<PageShell
				title="Rooms"
				route={{ view: "page", name: "rooms" }}
				className="rooms-phone-list"
				testId="rooms-list-phone"
				end={
					<IonButton
						aria-label="New Room"
						title="Create new room"
						onClick={() => data.setModal("create")}
					>
						<PlusIcon aria-hidden="true" />
					</IonButton>
				}
			>
				<div className="rooms-phone-body">
					<div className="rooms-phone-actions">
						<button
							type="button"
							className="ctrl-btn is-sm is-primary"
							title="Create a new room or swarm board"
							onClick={() => data.setModal("create")}
						>
							<PlusIcon className="size-3.5" aria-hidden="true" />
							<span>New</span>
						</button>
						<button
							type="button"
							className="ctrl-btn is-sm"
							title="Start a read-only committee debate"
							onClick={() => data.setModal("committee")}
						>
							<UsersIcon className="size-3.5" aria-hidden="true" />
							<span>Committee</span>
						</button>
						<button
							type="button"
							className="ctrl-btn is-sm"
							title="Ask a contrasting harness advisor"
							onClick={() => data.setModal("advisor")}
						>
							<EyeIcon className="size-3.5" aria-hidden="true" />
							<span>Advisor</span>
						</button>
						<button
							type="button"
							className="ctrl-btn is-sm"
							title="Open Flight Deck (Lanes, Schedules & Workflows)"
							onClick={() => navigate({ view: "page", name: "flightdeck" })}
						>
							<span>Flight Deck</span>
						</button>
					</div>

					<RoomFilterBar
						kindFilter={data.kindFilter}
						setKindFilter={data.setKindFilter}
						showArchived={data.showArchived}
						setShowArchived={data.setShowArchived}
						compact
					/>

					{data.loadingRooms && data.rooms.length === 0 ? (
						<div className="rooms-status" role="status">
							Loading rooms…
						</div>
					) : data.roomsError ? (
						<p className="ctrl-alert" role="alert">
							{data.roomsError}
						</p>
					) : data.filteredRooms.length === 0 ? (
						<div className="rooms-empty-list">
							<p>No rooms match this filter.</p>
						</div>
					) : (
						<div className="rooms-list">
							{data.filteredRooms.map((r) => (
								<RoomListItem
									key={r.slug}
									room={r}
									selected={false}
									onOpen={openRoom}
								/>
							))}
						</div>
					)}
				</div>
			</PageShell>

			{data.modal && (
				<SheetShell
					open
					onClose={data.closeModal}
					title={modalTitle(data.modal)}
					detents={[0, 0.85, 1]}
					initial={0.85}
					scrollBody
					testId={`rooms-${data.modal}-sheet`}
				>
					<div className="ctrl-sheet-pad">
						<RoomModalBody
							mode={data.modal}
							agents={data.agents}
							onClose={data.closeModal}
							onCreated={(slug) => {
								data.closeModal();
								void data.refreshNow(slug);
								openRoom(slug);
							}}
							mobile
						/>
					</div>
				</SheetShell>
			)}
		</>
	);
});

export default RoomsPhone;
