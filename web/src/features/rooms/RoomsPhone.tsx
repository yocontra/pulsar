import { ArrowUpRightIcon, FolderIcon, PlusIcon } from "lucide-react";
import { useState } from "react";
import { api, errorText } from "../../api/client.ts";
import type { PageProps } from "../../lib/registry.tsx";
import { navigate } from "../../lib/router.ts";
import { observer } from "../../lib/signals.ts";
import { showToast } from "../../lib/store.ts";
import { IonButton } from "../../mobile/ionic.ts";
import { PageShell } from "../../mobile/ui/PageShell.tsx";
import { SheetShell } from "../../mobile/ui/SheetShell.tsx";
import "../control/control.css";
import "./rooms.css";
import { modalTitle, RoomModalBody } from "./RoomModals.tsx";
import {
	RoomActionButtons,
	RoomFilterBar,
	RoomListPane,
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
					<div
						className="flex flex-col items-center justify-center gap-2 p-6 text-center text-[var(--ds-text-2)]"
						role="status"
					>
						Loading room:{arg}…
					</div>
				) : data.detailError ? (
					<div className="p-4">
						<p className="ds-alert" role="alert">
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
				<div className="flex flex-col gap-3 p-3 min-w-0">
					<div className="flex items-center gap-2 flex-wrap">
						<RoomActionButtons newLabel="New" onModal={data.setModal} />
					</div>

					<RoomFilterBar
						kindFilter={data.kindFilter}
						setKindFilter={data.setKindFilter}
						showArchived={data.showArchived}
						setShowArchived={data.setShowArchived}
						compact
					/>

					<RoomListPane
						loading={data.loadingRooms}
						error={data.roomsError}
						rooms={data.filteredRooms}
						activeSlug={null}
						onOpen={openRoom}
					/>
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
