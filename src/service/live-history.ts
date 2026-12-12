import { fail } from "../rpc.ts";
import type { TranscriptEvent, TranscriptPage } from "../transcripts/types.ts";

// The bridge retains a second bounded window for reconnects. Replace streamed
// chunks by event ID so reconnects and replay cannot duplicate a turn.
export class LiveHistory {
	private readonly rows = new Map<
		string,
		{ row: TranscriptEvent; size: number }
	>();
	private bytes = 0;
	append(row: TranscriptEvent) {
		if (
			!row ||
			typeof row.id !== "string" ||
			typeof row.text !== "string" ||
			!Number.isFinite(row.ts) ||
			!["user", "assistant", "system", "tool", "peer"].includes(row.role)
		)
			fail("bad_request", "Invalid transcript row");
		const size = Buffer.byteLength(JSON.stringify(row));
		if (size > 512 * 1024) return;
		this.bytes += size - (this.rows.get(row.id)?.size ?? 0);
		this.rows.set(row.id, { row, size });
		while (this.bytes > 4 * 1024 * 1024 || this.rows.size > 2000) {
			const oldest = this.rows.entries().next().value;
			if (!oldest) break;
			this.bytes -= oldest[1].size;
			this.rows.delete(oldest[0]);
		}
	}
	values() {
		return Array.from(this.rows.values(), (e) => e.row);
	}
	page(cursor: string | null): TranscriptPage {
		const events = this.values();
		const end =
			cursor === null
				? events.length
				: events.findIndex((e) => e.id === cursor);
		if (end < 0) fail("bad_cursor", "Earlier events are no longer buffered");
		const start = Math.max(0, end - 100);
		return {
			events: events.slice(start, end),
			cursor: start ? events[start]!.id : null,
		};
	}
}
