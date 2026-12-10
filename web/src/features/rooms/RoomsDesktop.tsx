import { MessagesSquareIcon } from "lucide-react";
import { Layer } from "../../components/desktop/Layer.tsx";
import { plural } from "../../ds/index.ts";
import type { PageProps } from "../../lib/registry.tsx";
import { navigate } from "../../lib/router.ts";
import { observer } from "../../lib/signals.ts";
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
		<main
			className="rooms-page ds-page overflow-hidden"
			aria-label="Rooms and Swarm Boards"
		>
			<header className="flex-none flex flex-col gap-2 px-4 py-3 border-b border-[var(--ds-border)] bg-[var(--ds-surface)] min-w-0">
				<div className="rooms-head-top flex items-center justify-between gap-3 flex-wrap">
					<div className="flex items-center gap-2 min-w-0">
						<h1 className="m-0 text-[length:var(--ds-text-title2)] leading-[1.25] font-semibold tracking-[var(--ds-tracking-title)] text-[var(--ds-text)]">
							Rooms &amp; Swarm Boards
						</h1>
						<span className="ds-pill h-[22px] border border-[var(--ds-border)] bg-[var(--ds-surface-2)] text-[var(--ds-text-2)] font-medium">
							{plural(data.filteredRooms.length, "room")}
						</span>
					</div>
					<div className="rooms-head-actions flex items-center gap-2 flex-wrap">
						<RoomActionButtons newLabel="New Room" onModal={data.setModal} />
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
					aria-label="Rooms list"
				>
					<RoomListPane
						loading={data.loadingRooms}
						error={data.roomsError}
						rooms={data.filteredRooms}
						activeSlug={data.activeSlug}
						onOpen={openRoom}
						onCreate={() => data.setModal("create")}
					/>
				</section>

				<section
					className="ds-stack flex-1 min-h-0 bg-[var(--ds-bg)]"
					aria-label="Selected room"
				>
					{!data.activeSlug ? (
						<div className="flex flex-col items-center justify-center gap-2 p-6 text-center text-[var(--ds-text-2)]">
							<MessagesSquareIcon className="size-8" aria-hidden="true" />
							<h2 className="m-0 text-[length:var(--ds-text-title3)] text-[var(--ds-text)]">
								Select a room or start a swarm board
							</h2>
							<p>
								Coordinate multi-agent tasks with pinned briefs, live @mentions,
								committees, and advisors.
							</p>
						</div>
					) : data.loadingDetail && !data.detail ? (
						<div
							className="flex flex-col items-center justify-center gap-2 p-6 text-center text-[var(--ds-text-2)]"
							role="status"
						>
							Loading room:{data.activeSlug}…
						</div>
					) : data.detailError ? (
						<p className="ds-alert" role="alert">
							{data.detailError}
						</p>
					) : data.detail ? (
						<RoomWorkspace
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
