/** Above this count a bulk "mark read" asks first: it cannot be undone. */
export const CONFIRM_ABOVE = 20;
export const CHUNK = 20;
/** Rows of one project shown before "Show more". */
export const GROUP_ROWS = 3;
export const SOLO_ROWS = 20;
export const MORE_ROWS = 50;

/**
 * Runs `save` for every item, `size` at a time, so a large batch is not one
 * burst of requests. Returns the items that failed.
 */
export async function saveInChunks<T>(
	items: readonly T[],
	save: (item: T) => Promise<unknown>,
	onProgress?: (done: number, total: number) => void,
	size = CHUNK,
): Promise<T[]> {
	const failed: T[] = [];
	for (let i = 0; i < items.length; i += size) {
		const part = items.slice(i, i + size);
		const settled = await Promise.allSettled(part.map(save));
		settled.forEach((r, j) => {
			if (r.status === "rejected") failed.push(part[j] as T);
		});
		onProgress?.(Math.min(i + size, items.length), items.length);
	}
	return failed;
}
