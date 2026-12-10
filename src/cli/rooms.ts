import { parseArgs } from "node:util";
import type { Receipt } from "../types.ts";
import { fail, loadFormat, operatorClient, style } from "./shared.ts";

export async function runRoomsCommand(rest: string[]) {
	const { values } = parseArgs({
		args: rest,
		options: {
			all: { type: "boolean" },
			json: { type: "boolean" },
		},
		allowPositionals: true,
	});
	const client = await operatorClient();
	try {
		const r = await client.call<{
			items: import("../http/wire.ts").RoomSummary[];
		}>("rooms.list", { includeArchived: values.all === true });
		if (values.json) {
			console.log(JSON.stringify(r.items, null, 2));
		} else {
			const fmt = await loadFormat();
			console.log(fmt.roomsText(r.items, style));
		}
	} finally {
		client.close();
	}
}

export async function runRoomCommand(rest: string[]) {
	const { values, positionals } = parseArgs({
		args: rest,
		options: {
			title: { type: "string" },
			goal: { type: "string" },
			kind: { type: "string" },
			members: { type: "string" },
			pin: { type: "boolean" },
			limit: { type: "string" },
			json: { type: "boolean" },
		},
		allowPositionals: true,
	});
	const [rawSlug, ...words] = positionals;
	if (!rawSlug) {
		fail(
			"usage: pulsar room <slug> [message...] [--title ...] [--goal ...] [--kind room|swarm|committee] [--members a,b] [--pin]",
		);
	}
	const slug = rawSlug.startsWith("room:") ? rawSlug.slice(5) : rawSlug;
	const kind =
		values.kind === "swarm" ||
		values.kind === "committee" ||
		values.kind === "room"
			? values.kind
			: undefined;
	const members = values.members
		? values.members
				.split(",")
				.map((m) => m.trim())
				.filter(Boolean)
		: undefined;
	const client = await operatorClient();
	try {
		if (words.length > 0) {
			const res = await client.call<{
				roomMessage: import("../http/wire.ts").RoomMessageInfo;
				receipts: Receipt[];
			}>("rooms.post", {
				slug,
				body: words.join(" "),
				...(values.title !== undefined ? { title: values.title } : {}),
				...(values.goal !== undefined ? { goal: values.goal } : {}),
				...(kind ? { kind } : {}),
				...(members?.length ? { members } : {}),
				...(values.pin ? { pinned: true } : {}),
			});
			if (values.json) {
				console.log(JSON.stringify(res, null, 2));
			} else {
				const fmt = await loadFormat();
				console.log(
					`Posted #${res.roomMessage.seq} (${res.roomMessage.id}) to room:${slug}${
						res.receipts.length
							? `\n${fmt.receiptsText(res.receipts, style)}`
							: ""
					}`,
				);
			}
			return;
		}
		const limitN = values.limit ? Number(values.limit) : undefined;
		const detail = await client.call<import("../http/wire.ts").RoomDetail>(
			"rooms.get",
			{
				slug,
				...(limitN && Number.isFinite(limitN) ? { limit: limitN } : {}),
			},
		);
		if (values.json) {
			console.log(JSON.stringify(detail, null, 2));
		} else {
			const fmt = await loadFormat();
			console.log(
				`${style.bold(`room:${detail.room.slug}`)} · ${detail.room.title} [${detail.room.kind}]${detail.room.goal ? `\nGoal: ${detail.room.goal}` : ""}\nRoster: ${
					detail.room.members
						.map((m) => `${m.memberName} (${m.role})`)
						.join(", ") || "none"
				}\n${
					detail.messages.length
						? detail.messages
								.map(
									(m) =>
										`- #${m.seq} ${style.bold(m.fromName)} ${style.dim(fmt.ago(m.createdAt))}${m.pinned ? " [pinned]" : ""}: ${m.body}`,
								)
								.join("\n")
						: style.dim("No messages yet.")
				}`,
			);
		}
	} finally {
		client.close();
	}
}
