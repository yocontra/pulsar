import { MessagesSquareIcon } from "lucide-react";
import { observer } from "../../base/signals.ts";
import { ErrorState, plural } from "../../ds/index.ts";
import { Layer } from "../../ds/Layer.tsx";
import { ContentSkeleton } from "../../ds/ui/ContentSkeleton.tsx";
import type { PageProps } from "../../lib/registry.tsx";
import { navigate } from "../../lib/router.ts";
import { modalTitle, RoomModalBody } from "./RoomModals.tsx";
import "../control/control.css";
import "./rooms.css";
import {
	RoomActionButtons,
	RoomFilterBar,
	RoomListPane,
	RoomWorkspace,
} from "./RoomWorkspace.tsx";
import { useRoomsData } from "./useRooms.ts";

export const RoomsDesktop = observer(function RoomsDesktop({
	arg,
	params,
}: PageProps) {
	const data = useRoomsData(arg, params, false);

	const openRoom = (slug: string) =>
		navigate({ view: "page", name: "rooms", arg: slug });

	return (
		<main className="rooms-page ds-page overflow-hidden" aria-label="Groups">
			<header className="flex-none flex flex-col gap-2 px-4 py-3 border-b border-[var(--ds-border)] bg-[var(--ds-surface)] min-w-0">
				<div className="rooms-head-top flex items-center justify-between gap-3 flex-wrap min-w-0">
					<div className="flex items-center gap-2 min-w-0">
						<h1 className="m-0 text-[length:var(--ds-text-title2)] leading-[1.25] font-semibold tracking-[var(--ds-tracking-title)] text-[var(--ds-text)]">
							Groups
						</h1>
						<span className="ds-pill h-[22px] border border-[var(--ds-border)] bg-[var(--ds-surface-2)] text-[var(--ds-text-2)] font-medium">
							{plural(data.filteredRooms.length, "group")}
						</span>
					</div>
					<div className="rooms-head-actions flex items-center gap-2 flex-wrap">
						<RoomActionButtons newLabel="New group" onModal={data.setModal} />
					</div>
				</div>
				<RoomFilterBar
					kindFilter={data.kindFilter}
					setKindFilter={data.setKindFilter}
					showArchived={data.showArchived}
					setShowArchived={data.setShowArchived}
				/>
			</header>

			<div className="rooms-split">
				<section
					className="rooms-list-pane overflow-y-auto p-3 border-r border-[var(--ds-border)] bg-[var(--ds-bg-sunken)] min-w-0 min-h-0"
					aria-label="Groups list"
				>
					<RoomListPane
						loading={data.loadingRooms}
						error={data.roomsError}
						rooms={data.filteredRooms}
						activeSlug={data.activeSlug}
						onOpen={openRoom}
						onCreate={() => data.setModal("create")}
						onRetry={data.retryRooms}
						filtered={data.filtered}
						onShowAll={data.showAll}
					/>
				</section>

				<section
					className="ds-stack flex-1 min-h-0 min-w-0 bg-[var(--ds-bg)]"
					aria-label="Selected group"
				>
					{!data.activeSlug ? (
						<div className="flex flex-col items-center justify-center gap-2 p-6 text-center text-[var(--ds-text-2)]">
							<MessagesSquareIcon className="size-8" aria-hidden="true" />
							<h2 className="m-0 text-[length:var(--ds-text-title3)] text-[var(--ds-text)]">
								Select a group
							</h2>
							<p>Share messages and tasks with several agents.</p>
						</div>
					) : data.loadingDetail && !data.detail ? (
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
						/>
					) : null}
				</section>
			</div>

			{data.modal && (
				<Layer
					title={modalTitle(data.modal)}
					onClose={data.closeModal}
					className="ctrl-layer"
					initialFocus={() => {}}
				>
					<div className="ctrl-scroll">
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
						/>
					</div>
				</Layer>
			)}
		</main>
	);
});

export default RoomsDesktop;
