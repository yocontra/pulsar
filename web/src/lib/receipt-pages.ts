import { api } from "../api/client.ts";
import type { ReceiptRow, ReceiptsPage } from "../api/types.ts";

/** Every receipt of a message: the page that is loaded, and the ones after it. */
export async function allReceipts(
	messageId: string,
	first: ReceiptsPage,
): Promise<ReceiptRow[]> {
	const rows = new Map(first.items.map((row) => [row.agentId, row]));
	for (let next = first.nextCursor; next; ) {
		const page = await api.receipts(messageId, next);
		for (const row of page.items)
			if (!rows.has(row.agentId)) rows.set(row.agentId, row);
		next = page.nextCursor;
	}
	return [...rows.values()];
}
