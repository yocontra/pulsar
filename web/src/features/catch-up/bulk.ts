/** Above this count a bulk "mark read" asks first. A toast offers Undo after. */
export const CONFIRM_ABOVE = 20;
export const CHUNK = 20;
/** Rows of one project shown before "Show more". */
export const GROUP_ROWS = 3;
export const SOLO_ROWS = 20;
export const MORE_ROWS = 50;

/** What `unread` needs to put one read mark back. */
export interface ReadUndo {
	id: string;
	at: number;
	/** The read position from before; null when nothing was read. */
	prev: number | null;
	/** The update that was shown, when the read went past it to later ones. */
	shown?: number;
}

/**
 * Runs `save` for every item, `size` at a time, so a large batch is not one
 * burst of requests. Returns what `save` gave for the items that worked, and
 * the items that failed.
 */
export async function runInChunks<T, R>(
	items: readonly T[],
	save: (item: T) => Promise<R>,
	onProgress?: (done: number, total: number) => void,
	size = CHUNK,
): Promise<{ done: R[]; failed: T[] }> {
	const done: R[] = [];
	const failed: T[] = [];
	for (let i = 0; i < items.length; i += size) {
		const part = items.slice(i, i + size);
		const settled = await Promise.allSettled(part.map(save));
		settled.forEach((r, j) => {
			if (r.status === "rejected") failed.push(part[j] as T);
			else done.push(r.value);
		});
		onProgress?.(Math.min(i + size, items.length), items.length);
	}
	return { done, failed };
}

/** As `runInChunks`; returns only the items that failed. */
export async function saveInChunks<T>(
	items: readonly T[],
	save: (item: T) => Promise<unknown>,
	onProgress?: (done: number, total: number) => void,
	size = CHUNK,
): Promise<T[]> {
	return (await runInChunks(items, save, onProgress, size)).failed;
}

/**
 * After a "mark read": shows a toast with Undo. Undo puts all the marks back
 * in one request and loads the list again. Does nothing for an empty list.
 */
export function offerUndo(
	done: readonly ReadUndo[],
	deps: {
		undoToast: (message: string, undo: () => void) => unknown;
		unread: (items: readonly ReadUndo[]) => Promise<unknown>;
		reload: () => unknown;
		failed: (message: string) => unknown;
	},
): void {
	if (!done.length) return;
	deps.undoToast(
		done.length === 1
			? "Update marked read"
			: `${done.length.toLocaleString("en-US")} updates marked read`,
		() =>
			void deps.unread(done).then(
				() => deps.reload(),
				() => deps.failed("Couldn't undo. The updates are still marked read."),
			),
	);
}
