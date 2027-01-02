import { createHash } from "node:crypto";
import { lstat, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { processStart } from "../processes.ts";
import { parsePush } from "../push-frame.ts";
import { paneRoots } from "../tmux.ts";
import { acpPdfName, isAcpPdf } from "../transcripts/acp-images.ts";
import { toolAction } from "../transcripts/describe.ts";
import { sniffImage } from "../transcripts/image-type.ts";
import { obj, parseArgs } from "../transcripts/summary.ts";
import {
	DOCUMENT_MAX_BYTES,
	IMAGE_MAX_BYTES,
	type ImageResult,
	type ImageType,
	type MediaType,
	type TranscriptEvent,
	type TranscriptPage,
} from "../transcripts/types.ts";
import { BoundedMap } from "../util.ts";
import {
	antigravityChildOf,
	antigravityChildParents,
	antigravityChildSupport,
} from "./antigravity-children.ts";
import {
	antigravityTerminalWaitFromDb,
	dbFileStamp,
} from "./antigravity-dialog.ts";
import {
	ANTIGRAVITY_SESSION_ID,
	antigravityConversations,
	antigravityIdent,
	antigravityProcess,
	antigravityServerPid,
	nativeAntigravityPid,
	nativeAntigravityProcesses,
	verifyAntigravityRoot,
} from "./antigravity-ident.ts";
import {
	hasAntigravityPane,
	interruptAntigravity,
	wakeAntigravityPane,
} from "./antigravity-pane.ts";
import {
	fields,
	message,
	repeated,
	utf8,
	type WireFields,
} from "./antigravity-proto.ts";
import {
	polledAntigravitySummaries,
	savedAntigravitySummary,
} from "./antigravity-status.ts";
import {
	antigravitySpawnedChild,
	antigravityStepEvents,
} from "./antigravity-steps.ts";
import {
	antigravityPendingTerminalPermissions,
	replyAntigravityTerminal,
} from "./antigravity-terminal.ts";
import { antigravityModelFromDb } from "./antigravity-usage.ts";
import { withReadOnlyDb } from "./shared.ts";
import type { HarnessDriver, TerminalCommandWait } from "./types.ts";

const scanSessionCache = new BoundedMap<
	string,
	{
		stamp: string;
		model: string | null;
		waitChecked: boolean;
		waitingFor: string | TerminalCommandWait | null;
	}
>(500);

const PAGE_SIZE = 100;
const MAX_PAYLOAD_BYTES = 256 * 1024;
const MAX_USER_PAYLOAD_BYTES = 12 * 1024 * 1024;
const MAX_TOOL_PAYLOAD_BYTES = DOCUMENT_MAX_BYTES + MAX_PAYLOAD_BYTES;
const MAX_MEDIA_PAGE_BYTES = 16 * 1024 * 1024;
const MAX_IMAGES = 32;
type Step = { idx: number; step_type: number; step_payload: Uint8Array };

const rasterType = (b: Uint8Array) =>
	b.length <= IMAGE_MAX_BYTES ? sniffImage(b) : null;

function inlineMedia<T extends MediaType>(
	payload: Uint8Array | number | undefined,
	field: number,
	identify: (bytes: Uint8Array, mime: string) => T | null,
) {
	return repeated(payload, field, MAX_IMAGES).flatMap((raw, ordinal) => {
		try {
			const m = message(raw);
			const bytes = m.get(2);
			if (!(bytes instanceof Uint8Array)) return [];
			const mime = utf8(m.get(1));
			const mediaType = identify(bytes, mime);
			return mediaType === mime ? [{ bytes, mediaType, ordinal }] : [];
		} catch {
			return [];
		}
	});
}

const agyImages = (payload: Uint8Array | number | undefined) =>
	inlineMedia(payload, 9, rasterType);

function agyToolMedia(root: WireFields): Array<{
	bytes: Uint8Array;
	mediaType: MediaType;
	ordinal: number;
	name?: string;
}> {
	if (root.get(4) !== 3) return [];
	const desc = message(message(root.get(5)).get(4));
	if (!utf8(desc.get(1)) || !utf8(desc.get(2))) return [];
	const media = inlineMedia(message(root.get(140)).get(2), 4, (b, mime) => {
		if (mime !== "application/pdf") return rasterType(b);
		if (b.length > DOCUMENT_MAX_BYTES) return null;
		const buf = Buffer.from(b.buffer, b.byteOffset, b.length);
		return isAcpPdf(buf) ? "application/pdf" : null;
	});
	const args = desc.get(3);
	if (
		media.length === 1 &&
		media[0]?.mediaType === "application/pdf" &&
		utf8(desc.get(2)) === "read_file" &&
		args instanceof Uint8Array &&
		args.length <= 8192
	) {
		const p = obj(parseArgs(utf8(args)))?.Path;
		const name =
			typeof p === "string" ? acpPdfName(p.split(/[/\\]/).at(-1)) : undefined;
		if (name) return [{ ...media[0], name }];
	}
	return media;
}

function agyImageRef<T extends MediaType>(
	eventId: string,
	img: { bytes: Uint8Array; mediaType: T; ordinal: number; name?: string },
) {
	const digest = createHash("sha256").update(img.bytes).digest("hex");
	const kind = img.mediaType === "application/pdf" ? "doc" : "img";
	return {
		id: `${eventId}#${kind}${img.ordinal}-${digest}`,
		mediaType: img.mediaType,
		bytes: img.bytes.length,
		...(img.name && { name: img.name }),
		url: "",
	};
}

function agyImageSel(session: string, id: string) {
	if (!id.startsWith(`${session}#`)) return null;
	const m = /^(\d{1,15})#(?:img|doc)(\d{1,2})-[a-f0-9]{64}$/.exec(
		id.slice(session.length + 1),
	);
	return m && Number(m[2]) < MAX_IMAGES
		? { step: Number(m[1]), ordinal: Number(m[2]) }
		: null;
}

function antigravityEvents(
	sessionId: string,
	row: Step,
	includeImages: boolean,
): TranscriptEvent[] {
	try {
		const root = fields(row.step_payload);
		const clock = message(message(root.get(5)).get(1));
		const sec = clock.get(1);
		if (typeof sec !== "number" || !Number.isSafeInteger(sec) || sec <= 0)
			return [];
		const ns = clock.get(2);
		const base = {
			id: `${sessionId}#${row.idx}`,
			ts:
				sec * 1000 +
				(typeof ns === "number" && ns < 1e9 ? Math.floor(ns / 1e6) : 0),
		};
		const events: TranscriptEvent[] = [];
		if (row.step_type === 14 || row.step_type === 15) {
			const user = row.step_type === 14;
			const input = root.get(user ? 19 : 20);
			const text = utf8(message(input).get(user ? 2 : 1));
			const images =
				user && includeImages
					? agyImages(input).map((img) => agyImageRef(base.id, img))
					: [];
			if (text || images.length)
				events.push({
					...base,
					role: user ? "user" : "assistant",
					kind: "text",
					text,
					...(images.length ? { images } : {}),
				});
		}
		const steps = antigravityStepEvents(row.step_type, root, base, sessionId);
		if (row.step_type === 132 && includeImages) {
			const res = steps.find((e) => e.kind === "tool_result");
			if (res)
				for (const item of agyToolMedia(root)) {
					const ref = agyImageRef(base.id, item);
					if (ref.mediaType === "application/pdf") {
						res.documents ??= [];
						res.documents.push(ref as never);
					} else {
						res.images ??= [];
						res.images.push(ref as never);
					}
				}
		}
		return [...events, ...steps];
	} catch {
		return [];
	}
}

function exactAntigravityDb(db: DatabaseSync, session: string) {
	try {
		const rows = db
			.prepare("SELECT DISTINCT cascade_id FROM trajectory_meta LIMIT 2")
			.all();
		return rows.length === 1 && rows[0]?.cascade_id === session;
	} catch {
		return false;
	}
}

async function withExactAntigravityDb<T>(
	session: string,
	path: string,
	fallback: T,
	fn: (db: DatabaseSync) => T,
	inTxn = true,
): Promise<T> {
	if (!ANTIGRAVITY_SESSION_ID.test(session)) return fallback;
	if (!(await lstat(path).catch(() => null))?.isFile()) return fallback;
	try {
		return withReadOnlyDb(path, (db) => {
			if (inTxn) db.exec("BEGIN");
			return exactAntigravityDb(db, session) ? fn(db) : fallback;
		});
	} catch {
		return fallback;
	}
}

function* toolResultDescriptors(
	db: DatabaseSync,
	budget: { rows: number; bytes: number },
) {
	const rows = db
		.prepare(`SELECT idx, step_format,
		CASE WHEN length(metadata) <= 65536 THEN metadata END AS descriptor
		FROM steps WHERE step_type = 132 ORDER BY idx DESC LIMIT ?`)
		.iterate(budget.rows + 1);
	for (const row of rows) {
		budget.rows--;
		if (
			budget.rows < 0 ||
			row.step_format !== 0 ||
			!(row.descriptor instanceof Uint8Array) ||
			row.descriptor.length > budget.bytes
		)
			throw new Error("Incomplete native tool history");
		budget.bytes -= row.descriptor.length;
		const descriptor = message(fields(row.descriptor).get(4));
		const id = utf8(descriptor.get(1));
		if (!id) throw new Error("Missing native tool call ID");
		yield { idx: row.idx!, id, name: utf8(descriptor.get(2)) };
	}
}

export async function antigravitySpawnCalls(
	root: string,
	expected: ReadonlyMap<string, string>,
	directory = antigravityConversations(),
) {
	const calls = new Map<string, string>();
	if (
		!ANTIGRAVITY_SESSION_ID.test(root) ||
		!expected.size ||
		expected.size > 200
	)
		return calls;
	const groups = new Map<string, Set<string>>();
	for (const [child, parent] of antigravityChildParents(directory, root)) {
		if (expected.get(child) !== parent) continue;
		const children = groups.get(parent) ?? new Set<string>();
		children.add(child);
		groups.set(parent, children);
	}

	const budget = { rows: 4096, bytes: 8 * 1024 * 1024 };
	let databases = 0;
	for (const [parent, children] of groups) {
		if (++databases > 32 || budget.rows <= 0 || budget.bytes <= 0) break;
		await withExactAntigravityDb(
			parent,
			join(directory, `${parent}.db`),
			undefined,
			(db) => {
				const read = db.prepare(
					"SELECT status, CASE WHEN length(step_payload) <= ? THEN step_payload END AS payload FROM steps WHERE idx = ?",
				);
				const seen = new Set<string>();
				const duplicate = new Set<string>();
				const matches = new Map<string, string | null>();
				for (const { id: call, name, idx } of toolResultDescriptors(
					db,
					budget,
				)) {
					if (seen.has(call)) duplicate.add(call);
					seen.add(call);
					if (name !== "invoke_subagent" || !ANTIGRAVITY_SESSION_ID.test(call))
						continue;
					const row = read.get(Math.min(budget.bytes, MAX_PAYLOAD_BYTES), idx);
					if (row?.status !== 3) continue;
					const payload = row.payload;
					if (!(payload instanceof Uint8Array))
						throw new Error("Incomplete native spawn receipt");
					budget.bytes -= payload.length;
					const step = fields(payload);
					const tool = message(message(step.get(5)).get(4));
					if (
						step.get(4) !== 3 ||
						utf8(tool.get(1)) !== call ||
						utf8(tool.get(2)) !== "invoke_subagent"
					)
						continue;
					const child = antigravitySpawnedChild(
						utf8(message(message(step.get(140)).get(2)).get(1)),
					);
					if (child && children.has(child))
						matches.set(child, matches.has(child) ? null : call);
				}
				for (const [child, call] of matches)
					if (call && !duplicate.has(call)) calls.set(child, call);
			},
		);
	}
	return calls;
}

export function antigravityPage(
	path: string,
	sessionId: string,
	cursor: string | null,
	pageSize = PAGE_SIZE,
	wantImages = false,
): TranscriptPage {
	const before = cursor === null ? Number.MAX_SAFE_INTEGER : Number(cursor);
	if (!Number.isSafeInteger(before) || before < 0)
		return { events: [], cursor: null };
	return withReadOnlyDb(path, (db) => {
		const includeImages = wantImages && exactAntigravityDb(db, sessionId);
		const rows = db
			.prepare(`SELECT idx, step_type, step_payload FROM steps
			WHERE idx < ? AND step_format = 0
			AND length(step_payload) <= CASE step_type WHEN 14 THEN ? WHEN 132 THEN ? ELSE ? END
			ORDER BY idx DESC LIMIT ?`)
			.iterate(
				before,
				includeImages ? MAX_USER_PAYLOAD_BYTES : MAX_PAYLOAD_BYTES,
				includeImages ? MAX_TOOL_PAYLOAD_BYTES : MAX_PAYLOAD_BYTES,
				MAX_PAYLOAD_BYTES,
				pageSize + 1,
			) as unknown as Iterable<Step>;
		const events: TranscriptEvent[][] = [];
		let bytes = 0;
		let last: string | null = null;
		for (const row of rows) {
			bytes += row.step_payload.byteLength;
			if (
				events.length >= pageSize ||
				(includeImages && events.length > 0 && bytes > MAX_MEDIA_PAGE_BYTES)
			)
				return { events: events.reverse().flat(), cursor: last };
			events.push(antigravityEvents(sessionId, row, includeImages));
			last = String(row.idx);
		}
		return { events: events.reverse().flat(), cursor: null };
	});
}

async function antigravityImage(
	path: string,
	session: string,
	id: string,
): Promise<ImageResult> {
	const missing = { ok: false, reason: "not_found" } as const;
	const sel = agyImageSel(session, id);
	if (!sel) return missing;
	return withExactAntigravityDb(
		session,
		path,
		missing,
		(db) => {
			const row = db
				.prepare(`SELECT step_type, step_payload FROM steps
			WHERE idx = ? AND step_type IN (14,132) AND step_format = 0
			AND length(step_payload) <= CASE step_type WHEN 14 THEN ? ELSE ? END`)
				.get(sel.step, MAX_USER_PAYLOAD_BYTES, MAX_TOOL_PAYLOAD_BYTES) as
				| Step
				| undefined;
			if (!row) return missing;
			const root = fields(row.step_payload);
			const media =
				row.step_type === 14 ? agyImages(root.get(19)) : agyToolMedia(root);
			const item = media.find((m) => m.ordinal === sel.ordinal);
			if (!item || agyImageRef(`${session}#${sel.step}`, item).id !== id)
				return missing;
			return {
				ok: true,
				mediaType: item.mediaType,
				data: Buffer.from(item.bytes),
			};
		},
		false,
	);
}

type EnvelopeImages = {
	text: string;
	images: Array<{ data: Buffer; mediaType: ImageType }>;
};

export async function antigravityImagesByEnvelope(
	session: string,
	messageIds: ReadonlySet<string>,
	directory = antigravityConversations(),
): Promise<Map<string, EnvelopeImages>> {
	const none = new Map<string, EnvelopeImages>();
	if (!messageIds.size) return none;
	const maxRows = 4096;
	const maxScanBytes = 64 * 1024 * 1024;
	const maxImageBytes = 16 * 1024 * 1024;
	return withExactAntigravityDb(
		session,
		join(directory, `${session}.db`),
		none,
		(db) => {
			const bound = db
				.prepare(`SELECT count(*) AS rows, sum(bytes) AS bytes,
			max(bytes) AS largest FROM (
				SELECT length(step_payload) AS bytes FROM steps
				WHERE step_type = 14 AND step_format = 0 ORDER BY idx DESC LIMIT ?
			)`)
				.get(maxRows + 1) as {
				rows: number;
				bytes: number | null;
				largest: number | null;
			};
			if (
				bound.rows > maxRows ||
				(bound.bytes ?? 0) > maxScanBytes ||
				(bound.largest ?? 0) > MAX_USER_PAYLOAD_BYTES
			)
				return none;
			const seen = new Set<string>();
			const matches = new Map<string, EnvelopeImages>();
			let imageBytes = 0;
			const rows = db
				.prepare(`SELECT step_payload FROM steps
			WHERE step_type = 14 AND step_format = 0
			AND instr(step_payload, CAST(' m_' AS BLOB)) > 0
			AND length(step_payload) <= ? LIMIT ?`)
				.iterate(MAX_USER_PAYLOAD_BYTES, maxRows + 1);
			for (const row of rows) {
				if (!(row.step_payload instanceof Uint8Array)) continue;
				const input = fields(row.step_payload).get(19);
				const text = utf8(message(input).get(2));
				const id = parsePush(text)?.messageId;
				if (!id || !/^m_[a-z0-9]{8,64}$/.test(id) || !messageIds.has(id))
					continue;
				if (seen.has(id)) {
					matches.delete(id);
					continue;
				}
				seen.add(id);
				const images = agyImages(input).map(({ bytes, mediaType }) => ({
					data: Buffer.from(bytes),
					mediaType,
				}));
				imageBytes += images.reduce((sum, image) => sum + image.data.length, 0);
				if (imageBytes > maxImageBytes) return none;
				if (images.length) matches.set(id, { text, images });
			}
			return matches;
		},
	);
}

interface ToolMediaMatch {
	name: string;
	output: string;
	media: Array<{ data: Buffer; mediaType: MediaType; name?: string }>;
}

export async function antigravityToolMediaByCall(
	session: string,
	callIds: ReadonlySet<string>,
	directory = antigravityConversations(),
): Promise<Map<string, ToolMediaMatch>> {
	const none = new Map<string, ToolMediaMatch>();
	if (!callIds.size || callIds.size > 256) return none;
	return withExactAntigravityDb(
		session,
		join(directory, `${session}.db`),
		none,
		(db) => {
			const matches = new Map<string, ToolMediaMatch>();
			const seen = new Set<string>();
			const select = db.prepare(
				"SELECT step_payload FROM steps WHERE idx = ? AND length(step_payload) <= ?",
			);
			let payloadBytes = 0;
			for (const { idx, id, name: descriptorName } of toolResultDescriptors(
				db,
				{
					rows: 4096,
					bytes: 8 * 1024 * 1024,
				},
			)) {
				if (!callIds.has(id)) continue;
				if (seen.has(id)) {
					matches.delete(id);
					continue;
				}
				seen.add(id);
				const payload = select.get(
					idx,
					Math.min(MAX_TOOL_PAYLOAD_BYTES, 64 * 1024 * 1024 - payloadBytes),
				)?.step_payload;
				if (!(payload instanceof Uint8Array)) continue;
				payloadBytes += payload.length;
				const root = fields(payload);
				const source = message(message(root.get(5)).get(4));
				const name = utf8(source.get(2));
				if (id !== utf8(source.get(1)) || !name || name !== descriptorName)
					continue;
				const media = agyToolMedia(root);
				if (!media.length) continue;
				const text = message(message(root.get(140)).get(2)).get(1);
				if (!(text instanceof Uint8Array) || text.length > 8192) continue;
				matches.set(id, {
					name,
					output: utf8(text),
					media: media.map(({ bytes, mediaType, name }) => ({
						...(name && { name }),
						data: Buffer.from(bytes),
						mediaType,
					})),
				});
			}
			return matches;
		},
	);
}

async function fileSignature(path: string) {
	try {
		const info = await stat(path, { bigint: true });
		return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

export function antigravitySource(path: string, sessionId: string) {
	let lastSignature: string | undefined;
	return {
		kind: "poll" as const,
		fetch: async (cursor: string | null) =>
			antigravityPage(path, sessionId, cursor, PAGE_SIZE, true),
		image: (id: string) => antigravityImage(path, sessionId, id),
		async poll() {
			const [db, wal] = await Promise.all([
				fileSignature(path),
				fileSignature(`${path}-wal`),
			]);
			if (!db) {
				lastSignature = undefined;
				return null;
			}
			const signature = `${db}|${wal ?? ""}`;
			if (signature === lastSignature) return null;
			const page = antigravityPage(path, sessionId, null, PAGE_SIZE, true);
			lastSignature = signature;
			return page;
		},
	};
}

export async function readAntigravitySession(
	sessionId: string,
	directory = antigravityConversations(),
) {
	if (!ANTIGRAVITY_SESSION_ID.test(sessionId)) return null;
	const path = join(directory, `${sessionId}.db`);
	const info = await lstat(path).catch(() => null);
	if (!info?.isFile()) return null;
	try {
		if (!withReadOnlyDb(path, (db) => exactAntigravityDb(db, sessionId)))
			return null;
	} catch {
		return null;
	}
	return {
		lastSeen: info.mtimeMs,
		...savedAntigravitySummary(directory, sessionId),
	};
}

export const antigravity: HarnessDriver = {
	...antigravityIdent,
	readSession: readAntigravitySession,
	async searchSessions(terms) {
		return withReadOnlyDb(
			join(dirname(antigravityConversations()), "conversation_summaries.db"),
			(db) =>
				db
					.prepare(`SELECT conversation_id AS id, title AS name FROM conversation_summaries WHERE coalesce(parent_conversation_id,'')='' AND NOT EXISTS(
				SELECT 1 FROM json_each(?) WHERE instr(lower(coalesce(title,'') || ' ' || coalesce(workspace_uris,'')),value)=0
			) ORDER BY last_modified_time DESC LIMIT 30`)
					.all(JSON.stringify(terms))
					.flatMap((row) =>
						typeof row.id === "string" &&
						ANTIGRAVITY_SESSION_ID.test(row.id) &&
						typeof row.name === "string"
							? [{ id: row.id, name: row.name }]
							: [],
					),
		);
	},
	push: {
		canPush: hasAntigravityPane,
		deliver: (agent, text) => wakeAntigravityPane(agent, text),
	},
	canInterrupt: (agent) => hasAntigravityPane(agent) && agent.status === "busy",
	interrupt: (agent) => interruptAntigravity(agent),
	serverInteractions: {
		intervalMs: 1_500,
		pending: (agents) => antigravityPendingTerminalPermissions(agents),
		reply: (prompt, reply) => replyAntigravityTerminal(prompt, reply),
	},
	subagents: antigravityChildSupport(
		antigravityConversations,
		async (id, path) =>
			(await readAntigravitySession(id, dirname(path)))
				? { source: antigravitySource(path, id), parse: () => [] }
				: null,
	),
	async activity({ sessionId }) {
		if (!sessionId || !ANTIGRAVITY_SESSION_ID.test(sessionId)) return null;
		const path = join(antigravityConversations(), `${sessionId}.db`);
		const { events } = antigravityPage(path, sessionId, null, 8);
		for (const e of events.reverse()) {
			if (e.tool?.isError) return "Tool returned an error";
			if (e.tool) return toolAction(e.tool.name, e.kind === "tool_result");
			if (e.notice?.summary) return e.notice.summary;
			if (e.role === "assistant") return "Sent a reply";
			if (e.role === "user") return "Received a prompt";
		}
		return null;
	},
	nativeResume: {
		valid: (id) => ANTIGRAVITY_SESSION_ID.test(id),
		args: (id) => ["agy", "--conversation", id],
	},
	async verifyWakeHost(pid, sessionId) {
		if (
			!ANTIGRAVITY_SESSION_ID.test(sessionId) ||
			!Number.isSafeInteger(pid) ||
			pid <= 1
		)
			return null;
		const [native, presence] = await Promise.all([
			nativeAntigravityPid(pid),
			antigravityProcess(pid, true, "user"),
		]);
		if (!native) {
			if (
				(await antigravityServerPid(pid)) &&
				(await verifyAntigravityRoot(pid, sessionId))
			)
				return {
					cwd:
						savedAntigravitySummary(antigravityConversations(), sessionId)
							?.cwd ?? null,
				};
			return null;
		}
		const actual = presence.sessionId
			? presence
			: await antigravityProcess(pid, false, "user");
		if (actual.sessionId === sessionId) return { cwd: actual.cwd };
		if (actual.sessionId) {
			if (
				antigravityChildOf(
					antigravityConversations(),
					sessionId,
					actual.sessionId,
				)
			)
				return { cwd: actual.cwd };
		}
		return null;
	},
	scan: {
		intervalMs: 20_000,
		tracksPid: true,
		async sessions(knownPids) {
			const { processes: matches, partial } = await nativeAntigravityProcesses(
				undefined,
				undefined,
				undefined,
				knownPids,
			);
			const panes = matches.length
				? await paneRoots()
				: new Map<number, string>();
			const conversationsDir = antigravityConversations();
			const sessions = await Promise.all(
				matches.map(async ({ pid, presence }) => {
					const [{ cwd, sessionId, foreignStore }, birth] = presence
						? ([
								{
									cwd: null,
									sessionId: presence.sessionId,
									foreignStore: false,
								},
								presence.birth,
							] as const)
						: await Promise.all([
								antigravityProcess(pid, partial === true),
								processStart(pid, "background"),
							]);
					const meta: Record<string, string> = {};
					if (birth) meta.processStart = birth;
					const pane = panes.get(pid);
					if (pane && sessionId) meta.tmux = pane;
					if (foreignStore) meta.foreignAntigravityStore = "1";
					return {
						harness: "antigravity",
						sessionId: sessionId ?? `pid:${pid}`,
						pid,
						cwd,
						meta,
					};
				}),
			);
			const verified = partial
				? sessions.filter(
						(s) =>
							ANTIGRAVITY_SESSION_ID.test(s.sessionId) && s.meta.processStart,
					)
				: sessions;
			if (partial && !verified.length)
				throw new Error(
					"Antigravity partial scan could not verify a live lock and process birth",
				);
			const validIds = verified
				.map((s) => s.sessionId)
				.filter((id) => ANTIGRAVITY_SESSION_ID.test(id));
			const [summaries, stamps] = await Promise.all([
				polledAntigravitySummaries(
					join(dirname(conversationsDir), "conversation_summaries.db"),
					validIds,
				),
				Promise.all(
					verified.map((s) =>
						ANTIGRAVITY_SESSION_ID.test(s.sessionId)
							? dbFileStamp(join(conversationsDir, `${s.sessionId}.db`))
							: Promise.resolve(null),
					),
				),
			]);
			const results = [];
			for (const [i, s] of verified.entries()) {
				const info = summaries.get(s.sessionId);
				if (info?.title) {
					s.meta.harnessName = info.title;
					s.meta.harnessNameSource = "auto";
				}
				const cwd = s.cwd ?? info?.cwd ?? null;
				const needWait =
					Boolean(s.meta.processStart) &&
					!s.meta.foreignAntigravityStore &&
					info?.status !== "idle";
				const stamp = stamps[i] ?? null;
				const file = join(conversationsDir, `${s.sessionId}.db`);
				let model: string | null = null;
				let waitingFor: string | TerminalCommandWait | null = null;
				if (stamp) {
					const cached = scanSessionCache.get(file);
					if (cached?.stamp === stamp && (!needWait || cached.waitChecked)) {
						model = cached.model;
						waitingFor = needWait ? cached.waitingFor : null;
					} else {
						await new Promise<void>((resolve) => setImmediate(resolve));
						try {
							withReadOnlyDb(file, (db) => {
								model = antigravityModelFromDb(db, s.sessionId);
								if (needWait)
									waitingFor = antigravityTerminalWaitFromDb(db, s.sessionId);
							});
							scanSessionCache.set(file, {
								stamp,
								model,
								waitChecked: needWait,
								waitingFor: needWait ? waitingFor : null,
							});
						} catch {
							// Leave uncached so a transient open error retries next scan.
						}
					}
				}
				results.push({
					...s,
					cwd,
					model,
					status: info?.status ?? "unknown",
					...(info?.betweenTurns && { betweenTurns: true }),
					waitingFor,
				});
			}
			return partial ? { sessions: results, partial } : results;
		},
	},
	transcript: {
		async locate(agent) {
			const explicit =
				agent.sessionId && ANTIGRAVITY_SESSION_ID.test(agent.sessionId)
					? agent.sessionId
					: null;
			const id =
				explicit ?? (await antigravityProcess(agent.pid ?? null)).sessionId;
			if (!id) return null;
			const path = join(antigravityConversations(), `${id}.db`);
			if (!(await lstat(path).catch(() => null))?.isFile()) return null;
			return antigravitySource(path, id);
		},
		parse: () => [],
	},
};
