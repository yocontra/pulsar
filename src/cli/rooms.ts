import type { RoomDetail, RoomMessageInfo, RoomSummary } from "../http/wire.ts";
import { neutralizeHumanTag } from "../human-tag.ts";
import type { Receipt } from "../types.ts";
import {
	BOOL,
	cliParse,
	defined,
	failUsage,
	loadFormat,
	outJson,
	STR,
	style,
	withOperatorClient,
} from "./shared.ts";

export async function runRoomsCommand(rest: string[]) {
	const { values } = cliParse(rest, { all: BOOL, json: BOOL });
	await withOperatorClient(async (client) => {
		const r = await client.call<{ items: RoomSummary[] }>("rooms.list", {
			includeArchived: values.all === true,
		});
		outJson(
			r.items,
			values.json,
			(await loadFormat()).roomsText(r.items, style),
		);
	});
}

export async function runRoomCommand(rest: string[]) {
	const { values, positionals } = cliParse(rest, {
		title: STR,
		goal: STR,
		kind: STR,
		members: STR,
		pin: BOOL,
		limit: STR,
		json: BOOL,
	});
	const [rawSlug, ...words] = positionals;
	if (!rawSlug) failUsage("room");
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
				roomMessage: RoomMessageInfo;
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
			const fmt = await loadFormat();
			const txt = `Posted #${res.roomMessage.seq} (${res.roomMessage.id}) to room:${slug}${res.receipts.length ? `\n${fmt.receiptsText(res.receipts, style)}` : ""}`;
			return outJson(res, values.json, txt);
		}
		const lim = values.limit ? Number(values.limit) : undefined;
		const d = await client.call<RoomDetail>("rooms.get", {
			slug,
			...defined({ limit: lim && Number.isFinite(lim) ? lim : undefined }),
		});
		const fmt = await loadFormat();
		const roster =
			d.room.members
				.map((m) => `${neutralizeHumanTag(m.memberName)} (${m.role})`)
				.join(", ") || "none";
		const msgs = d.messages.length
			? d.messages
					.map(
						(m) =>
							`- #${m.seq} ${style.bold(neutralizeHumanTag(m.fromName))} ${style.dim(fmt.ago(m.createdAt))}${m.pinned ? " [pinned]" : ""}: ${neutralizeHumanTag(m.body)}`,
					)
					.join("\n")
			: style.dim("No messages yet.");
		const txt = `${style.bold(`room:${d.room.slug}`)} · ${neutralizeHumanTag(d.room.title)} [${d.room.kind}]${d.room.goal ? `\nGoal: ${neutralizeHumanTag(d.room.goal)}` : ""}\nRoster: ${roster}\n${msgs}`;
		outJson(d, values.json, txt);
	});
}
