import {
	EyeIcon,
	MessagesSquareIcon,
	PlusIcon,
	SparklesIcon,
	UsersIcon,
} from "lucide-react";
import { Layer } from "../../components/desktop/Layer.tsx";
import { plural } from "../../ds/index.ts";
import type { PageProps } from "../../lib/registry.tsx";
import { navigate } from "../../lib/router.ts";
import { observer } from "../../lib/signals.ts";
import { modalTitle, RoomModalBody } from "./RoomModals.tsx";
import {
	RoomFilterBar,
	RoomListItem,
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
		<main className="rooms-page" aria-label="Rooms and Swarm Boards">
			<header className="rooms-head">
				<div className="rooms-head-top">
					<div className="rooms-head-id">
						<h1>Rooms &amp; Swarm Boards</h1>
						<span className="rooms-count-pill">
							{plural(data.filteredRooms.length, "room")}
						</span>
					</div>
					<div className="rooms-head-actions">
						<button
							type="button"
							className="ctrl-btn is-sm is-primary"
							title="Create a new room or swarm board"
							onClick={() => data.setModal("create")}
						>
							<PlusIcon className="size-3.5" aria-hidden="true" />
							<span>New Room</span>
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
				</div>
				<RoomFilterBar
					kindFilter={data.kindFilter}
					setKindFilter={data.setKindFilter}
					showArchived={data.showArchived}
					setShowArchived={data.setShowArchived}
				/>
			</header>

			<div className="rooms-split">
				<section className="rooms-list-pane" aria-label="Rooms list">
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
							<button
								type="button"
								className="ctrl-btn is-sm"
								title="Create a room"
								onClick={() => data.setModal("create")}
							>
								<SparklesIcon className="size-3.5" aria-hidden="true" />
								<span>New Room</span>
							</button>
						</div>
					) : (
						<div className="rooms-list">
							{data.filteredRooms.map((r) => (
								<RoomListItem
									key={r.slug}
									room={r}
									selected={r.slug === data.activeSlug}
									onOpen={openRoom}
								/>
							))}
						</div>
					)}
				</section>

				<section className="rooms-detail-pane" aria-label="Selected room">
					{!data.activeSlug ? (
						<div className="rooms-empty-detail">
							<MessagesSquareIcon className="size-8" aria-hidden="true" />
							<h2>Select a room or start a swarm board</h2>
							<p>
								Coordinate multi-agent tasks with pinned briefs, live @mentions,
								committees, and advisors.
							</p>
						</div>
					) : data.loadingDetail && !data.detail ? (
						<div className="rooms-status" role="status">
							Loading room:{data.activeSlug}…
						</div>
					) : data.detailError ? (
						<p className="ctrl-alert" role="alert">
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
