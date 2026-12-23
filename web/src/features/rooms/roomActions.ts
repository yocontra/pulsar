import { api } from "../../api/client.ts";
import type { RoomSummary } from "../../api/types.ts";
import { apiErrorText, confirmAction } from "../../ds/index.ts";
import { showToast } from "../../lib/store.ts";

type Refresh = (slug?: string) => Promise<void>;

/** Archive asks first; restore does not. Resolves true when the group changed. */
export async function setGroupArchived(
	room: RoomSummary,
	onRefresh: Refresh,
): Promise<boolean> {
	if (
		!room.archived &&
		!(await confirmAction({
			title: `Archive “${room.title}”?`,
			body: "It leaves the list. Turn on “Show archived” to restore it.",
			confirmLabel: "Archive group",
			destructive: true,
		}))
	)
		return false;
	try {
		await api.archiveRoom(room.slug, !room.archived);
		showToast(
			room.archived ? `Restored ${room.title}` : `Archived ${room.title}`,
		);
		await onRefresh(room.slug);
		return true;
	} catch (err) {
		showToast(
			apiErrorText(
				err,
				room.archived ? "restore the group" : "archive the group",
			),
			"warn",
		);
		return false;
	}
}

/** `goal: null` clears the goal, after a confirm. */
export async function saveGroupGoal(
	room: RoomSummary,
	goal: string | null,
	onRefresh: Refresh,
): Promise<boolean> {
	if (
		!goal &&
		room.goal &&
		!(await confirmAction({
			title: `Clear the goal of “${room.title}”?`,
			body: "The goal text is removed for every member.",
			confirmLabel: "Clear goal",
			destructive: true,
		}))
	)
		return false;
	try {
		await api.createRoom({
			slug: room.slug,
			title: room.title,
			kind: room.kind,
			goal,
		});
		showToast(goal ? "Updated the group goal" : "Cleared the group goal");
		await onRefresh(room.slug);
		return true;
	} catch (err) {
		showToast(apiErrorText(err, "update the goal"), "warn");
		return false;
	}
}
