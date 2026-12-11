import type { Receipt } from "../types.ts";
import {
	cliParse,
	defined,
	fail,
	loadFormat,
	style,
	withOperatorClient,
} from "./shared.ts";

export async function runRoomsCommand(rest: string[]) {
	const { values } = cliParse(rest, {
		all: { type: "boolean" },
		json: { type: "boolean" },
	});
	await withOperatorClient(async (client) => {
		const r = await client.call<{
			items: import("../http/wire.ts").RoomSummary[];
		}>("rooms.list", { includeArchived: values.all === true });
		if (values.json) console.log(JSON.stringify(r.items, null, 2));
		else console.log((await loadFormat()).roomsText(r.items, style));
	});
}

export async function runRoomCommand(rest: string[]) {
	const { values, positionals } = cliParse(rest, {
		title: { type: "string" },
		goal: { type: "string" },
		kind: { type: "string" },
		members: { type: "string" },
		pin: { type: "boolean" },
		limit: { type: "string" },
		json: { type: "boolean" },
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
		?.split(",")
		.map((m) => m.trim())
		.filter(Boolean);
	await withOperatorClient(async (client) => {
		if (words.length > 0) {
			const res = await client.call<{
				roomMessage: import("../http/wire.ts").RoomMessageInfo;
				receipts: Receipt[];
			}>("rooms.post", {
				slug,
				body: words.join(" "),
				...defined({
					title: values.title,
					goal: values.goal,
					kind,
					members: members?.length ? members : undefined,
					pinned: values.pin ? true : undefined,
				}),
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
				...defined({
					limit: limitN && Number.isFinite(limitN) ? limitN : undefined,
				}),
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
	});
}
