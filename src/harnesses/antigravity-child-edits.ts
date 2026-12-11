import { constants } from "node:fs";
import { open, stat } from "node:fs/promises";
import { join } from "node:path";
import { acpImageDirectory } from "../transcripts/acp-images.ts";
import type {
	TranscriptEvent,
	TranscriptPage,
	TranscriptSource,
} from "../transcripts/types.ts";
import { ANTIGRAVITY_SESSION_ID } from "./antigravity-ident.ts";

export function namespacedChild(
	root: string | undefined,
	callId: string | undefined,
) {
	if (
		!root ||
		!callId ||
		callId.length !== 73 ||
		!ANTIGRAVITY_SESSION_ID.test(root)
	)
		return;
	const [child, call] = callId.split(":");
	if (
		child &&
		call &&
		child.toLowerCase() !== root.toLowerCase() &&
		ANTIGRAVITY_SESSION_ID.test(child) &&
		ANTIGRAVITY_SESSION_ID.test(call)
	)
		return { child, call };
}

export function childEditDirectory(archive: string, child: string) {
	return join(acpImageDirectory(archive), "child-edits", child);
}

export function nativeChildEdits(
	source: Extract<TranscriptSource, { kind: "poll" }>,
	archive: string,
	root: string,
	child: string,
): typeof source {
	const directory = childEditDirectory(archive, child);
	let lastStamp: string | undefined;
	const attach = async (page: TranscriptPage) => {
		const candidates = page.events.filter(
			(e) =>
				e.id.startsWith(`${child}#`) &&
				e.kind === "tool_result" &&
				e.tool &&
				!e.tool.isError &&
				!e.tool.detail?.interrupted &&
				["edit_file", "write_file"].includes(e.tool.name) &&
				ANTIGRAVITY_SESSION_ID.test(e.tool.callId),
		);
		if (!candidates.length) return page;
		const fd = await open(archive, "r").catch(() => null);
		if (!fd) return page;
		try {
			const events = [...page.events];
			for (const event of candidates) {
				const tool = event.tool!;
				try {
					const path = join(directory, tool.callId);
					const marker = await open(
						path,
						constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
					);
					let location: string;
					try {
						const meta = await marker.stat();
						if (!meta.isFile() || meta.size > 64) continue;
						const data = Buffer.alloc(64);
						const read = await marker.read(data, 0, 64, 0);
						location = data.subarray(0, read.bytesRead).toString("utf8");
					} finally {
						await marker.close();
					}
					const m = /^(\d{1,16}):(\d{1,7})$/.exec(location);
					if (!m) continue;
					const offset = Number(m[1]),
						length = Number(m[2]);
					if (
						!Number.isSafeInteger(offset) ||
						length <= 0 ||
						length > 256 * 1024
					)
						continue;
					const data = Buffer.allocUnsafe(length);
					const { bytesRead } = await fd.read(data, 0, length, offset);
					if (bytesRead !== length) continue;
					const receipt = JSON.parse(data.toString("utf8")) as TranscriptEvent;
					const scope = namespacedChild(root, receipt.tool?.callId);
					if (
						scope?.child !== child ||
						scope.call !== tool.callId ||
						receipt.sidechain !== child ||
						receipt.kind !== "tool_result" ||
						receipt.tool?.isError !== false ||
						!Array.isArray(receipt.tool.detail?.edits)
					)
						continue;
					events[events.indexOf(event)] = {
						...event,
						tool: {
							...tool,
							detail: { ...tool.detail, edits: receipt.tool.detail.edits },
						},
					};
				} catch {}
			}
			return { ...page, events };
		} finally {
			await fd.close();
		}
	};
	return {
		...source,
		fetch: async (cursor) => attach(await source.fetch(cursor)),
		poll: async () => {
			const stamp = await stat(directory)
				.then((s) => String(s.mtimeMs))
				.catch(() => undefined);
			const changed = stamp !== lastStamp;
			lastStamp = stamp;
			const page =
				(await source.poll?.()) ??
				(changed || !source.poll ? await source.fetch(null) : null);
			return page ? attach(page) : null;
		},
	};
}
