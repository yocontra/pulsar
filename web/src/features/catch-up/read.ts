import { queryClient } from "../../data/runtime.ts";
import { toast, undoToast } from "../../lib/toast.ts";
import { offerUndo, type ReadUndo } from "./bulk.ts";
import { saveUnread } from "./navigation.ts";

/** Shows "marked read" with Undo for the read marks that were saved. */
export function readDone(done: readonly ReadUndo[]) {
	offerUndo(done, {
		undoToast,
		unread: saveUnread,
		reload: () => queryClient.invalidateQueries({ queryKey: ["catch-up"] }),
		failed: (message) => toast(message, { tone: "error" }),
	});
}
