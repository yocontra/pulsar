import { EllipsisIcon, PlusIcon } from "lucide-react";
import { useState } from "react";
import { observer } from "../../base/signals.ts";
import { ErrorState, plural } from "../../ds/index.ts";
import { ContentSkeleton } from "../../ds/ui/ContentSkeleton.tsx";
import { showActions } from "../../lib/actions.ts";
import type { PageProps } from "../../lib/registry.tsx";
import { navigate } from "../../lib/router.ts";
import { IonButton } from "../../mobile-ui/ionic.ts";
import { PageShell } from "../../mobile-ui/PageShell.tsx";
import { SheetShell } from "../../mobile-ui/SheetShell.tsx";
import "../control/control.css";
import "./rooms.css";
import { modalTitle, RoomModalBody } from "./RoomModals.tsx";
import {
	RoomActionButtons,
	RoomFilterBar,
	RoomListPane,
	RoomWorkspace,
} from "./RoomWorkspace.tsx";
import { saveGroupGoal, setGroupArchived } from "./roomActions.ts";
import { useRoomsData } from "./useRooms.ts";

export const RoomsPhone = observer(function RoomsPhone({
	arg,
	params,
}: PageProps) {
	const data = useRoomsData(arg, params, true);
	const [busy, setBusy] = useState(false);
	const [editGoal, setEditGoal] = useState(0);

	const openRoom = (slug: string) =>
		navigate({ view: "page", name: "rooms", arg: slug });

	const detailRoom = data.detail?.room;

	// One menu for the group's actions. The destructive ones ask again.
	async function openGroupMenu() {
		const room = detailRoom;
		if (!room || busy) return;
		let pick: "edit" | "clear" | "archive" | undefined;
		await showActions({
			header: room.title,
			buttons: [
				// A goal save restores an archived group, so restore it first.
				...(room.archived
					? []
					: [
							{
								text: room.goal ? "Edit goal" : "Set goal",
								handler: () => {
									pick = "edit";
								},
							},
						]),
				...(room.goal && !room.archived
					? [
							{
								text: "Clear goal",
								role: "destructive" as const,
								handler: () => {
									pick = "clear";
								},
							},
						]
					: []),
				{
					text: room.archived ? "Restore group" : "Archive group",
					...(room.archived ? {} : { role: "destructive" as const }),
					handler: () => {
						pick = "archive";
					},
				},
				{ text: "Cancel", role: "cancel" },
			],
		});
		if (pick === "edit") return setEditGoal((n) => n + 1);
		if (!pick) return;
		setBusy(true);
		try {
			if (pick === "clear") await saveGroupGoal(room, null, data.refreshNow);
			else await setGroupArchived(room, data.refreshNow);
		} finally {
			setBusy(false);
		}
	}

	if (arg) {
		return (
			<PageShell
				title={detailRoom?.title ?? "Group"}
				subtitle={
					detailRoom ? plural(detailRoom.members.length, "member") : undefined
				}
				route={{ view: "page", name: "rooms", arg }}
				large={false}
				scrollY={false}
				className="rooms-phone-detail"
				testId="rooms-detail-phone"
				end={
					detailRoom ? (
						<IonButton
							aria-label="Group actions"
							title="Group actions"
							disabled={busy}
							onClick={() => void openGroupMenu()}
						>
							<EllipsisIcon aria-hidden="true" />
						</IonButton>
					) : undefined
				}
			>
				{data.loadingDetail && !data.detail ? (
					<ContentSkeleton label="Loading group" layout="messages" />
				) : data.detailError ? (
					<ErrorState
						what="open this group"
						error={data.detailError}
						onRetry={data.retryDetail}
					/>
				) : data.detail ? (
					<RoomWorkspace
						key={data.detail.room.slug}
						detail={data.detail}
						agents={data.agents}
						onRefresh={data.refreshNow}
						mobile
						showHeader={false}
						editGoalRequest={editGoal}
					/>
				) : null}
			</PageShell>
		);
	}

	return (
		<>
			<PageShell
				title="Groups"
				route={{ view: "page", name: "rooms" }}
				className="rooms-phone-list"
				testId="rooms-list-phone"
				end={
					<IonButton
						aria-label="New group"
						title="Create new group"
						onClick={() => data.setModal("create")}
					>
						<PlusIcon aria-hidden="true" />
					</IonButton>
				}
			>
				<div className="flex flex-col gap-3 p-3 min-w-0">
					<div className="rooms-shortcuts">
						<RoomActionButtons onModal={data.setModal} />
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
						onCreate={() => data.setModal("create")}
						onRetry={data.retryRooms}
						filtered={data.filtered}
						onShowAll={data.showAll}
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
							key={data.modal + params.subject}
							subject={params.subject}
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
