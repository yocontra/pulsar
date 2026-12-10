import { lstat, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { processStart } from "../processes.ts";
import { parsePush } from "../push-frame.ts";
import { paneRoots } from "../tmux.ts";
import { toolAction } from "../transcripts/activity.ts";
import {
	DOCUMENT_MAX_BYTES,
	type ImageResult,
	type ImageType,
	type MediaType,
	type TranscriptEvent,
	type TranscriptPage,
} from "../transcripts/types.ts";
import {
	antigravityChildParents,
	antigravityChildSupport,
} from "./antigravity-children.ts";
import { antigravityTerminalWait } from "./antigravity-dialog.ts";
import {
	ANTIGRAVITY_SESSION_ID,
	antigravityConversations,
	antigravityIdent,
	antigravityProcess,
	nativeAntigravityPid,
	nativeAntigravityProcesses,
} from "./antigravity-ident.ts";
import {
	antigravityImageRef,
	antigravityImageSelector,
	antigravityImages,
	antigravityToolMedia,
} from "./antigravity-images.ts";
import {
	hasAntigravityPane,
	interruptAntigravity,
	wakeAntigravityPane,
} from "./antigravity-pane.ts";
import { fields, message, utf8 } from "./antigravity-proto.ts";
import {
	antigravitySummaries,
	savedAntigravitySummary,
} from "./antigravity-status.ts";
import {
	antigravitySpawnedChild,
	antigravityStepEvents,
} from "./antigravity-steps.ts";
import { antigravityModel } from "./antigravity-usage.ts";
import type { HarnessDriver } from "./types.ts";

const PAGE_SIZE = 100;
const MAX_PAYLOAD_BYTES = 256 * 1024;
const MAX_USER_PAYLOAD_BYTES = 12 * 1024 * 1024;
const MAX_TOOL_PAYLOAD_BYTES = DOCUMENT_MAX_BYTES + MAX_PAYLOAD_BYTES;
const MAX_MEDIA_PAGE_BYTES = 16 * 1024 * 1024;
interface Step {
	idx: number;
	step_type: number;
	step_payload: Uint8Array;
}

function antigravityEvents(
	sessionId: string,
	row: Step,
	includeImages: boolean,
): TranscriptEvent[] {
	try {
		const root = fields(row.step_payload);
		const clock = message(message(root.get(5)).get(1));
		const seconds = clock.get(1);
		if (
			typeof seconds !== "number" ||
			!Number.isSafeInteger(seconds) ||
			seconds <= 0
		)
			return [];
		const nanos = clock.get(2);
		const base = {
			id: `${sessionId}#${row.idx}`,
			ts:
				seconds * 1000 +
				(typeof nanos === "number" && nanos < 1e9
					? Math.floor(nanos / 1e6)
					: 0),
		};
		const events: TranscriptEvent[] = [];
		if (row.step_type === 14 || row.step_type === 15) {
			const user = row.step_type === 14;
			const input = root.get(user ? 19 : 20);
			const text = utf8(message(input).get(user ? 2 : 1));
			const images =
				user && includeImages
					? antigravityImages(input).map((image) =>
							antigravityImageRef(base.id, image),
						)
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
			const result = steps.find((e) => e.kind === "tool_result");
			if (result)
				for (const item of antigravityToolMedia(root)) {
					const ref = antigravityImageRef(base.id, item);
					if (ref.mediaType === "application/pdf") {
						result.documents ??= [];
						result.documents.push({ ...ref, mediaType: ref.mediaType });
					} else {
						result.images ??= [];
						result.images.push({ ...ref, mediaType: ref.mediaType });
					}
				}
		}
		return [...events, ...steps];
	} catch {
		return [];
	}
}

function openAntigravityDb(path: string) {
	const { DatabaseSync } = createRequire(import.meta.url)(
		"node:sqlite",
	) as typeof import("node:sqlite");
	return new DatabaseSync(path, { readOnly: true });
}

function exactAntigravityDb(
	db: ReturnType<typeof openAntigravityDb>,
	session: string,
) {
	try {
		const rows = db
			.prepare("SELECT DISTINCT cascade_id FROM trajectory_meta LIMIT 2")
			.all();
		return rows.length === 1 && rows[0]?.cascade_id === session;
	} catch {
		return false;
	}
}

/** Step metadata carries the call descriptor without reading binary tool results. */
function* toolResultDescriptors(
	db: ReturnType<typeof openAntigravityDb>,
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

/** Recover the native invoke receipt omitted from managed ACP tool results. */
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

	// Bound the whole request, including nested conversations. Scan complete
	// descriptors for each parent so a duplicate invocation cannot claim a link.
	const budget = { rows: 4096, bytes: 8 * 1024 * 1024 };
	let databases = 0;
	for (const [parent, children] of groups) {
		if (++databases > 32 || budget.rows <= 0 || budget.bytes <= 0) break;
		const path = join(directory, `${parent}.db`);
		if (!(await lstat(path).catch(() => null))?.isFile()) continue;
		let db: ReturnType<typeof openAntigravityDb> | undefined;
		try {
			db = openAntigravityDb(path);
			db.exec("BEGIN");
			if (!exactAntigravityDb(db, parent)) continue;
			const read = db.prepare(
				"SELECT status, CASE WHEN length(step_payload) <= ? THEN step_payload END AS payload FROM steps WHERE idx = ?",
			);
			const seen = new Set<string>();
			const duplicate = new Set<string>();
			const matches = new Map<string, string | null>();
			for (const { id: call, name, idx } of toolResultDescriptors(db, budget)) {
				if (seen.has(call)) duplicate.add(call);
				seen.add(call);
				if (name !== "invoke_subagent") continue;
				if (!ANTIGRAVITY_SESSION_ID.test(call)) continue;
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
		} catch {
			// An unavailable or incomplete native database supplies no links.
		} finally {
			db?.close();
		}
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
	const db = openAntigravityDb(path);
	try {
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
	} finally {
		db.close();
	}
}

async function antigravityImage(
	path: string,
	session: string,
	id: string,
): Promise<ImageResult> {
	const missing = { ok: false, reason: "not_found" } as const;
	const selector = antigravityImageSelector(session, id);
	if (!selector || !(await lstat(path).catch(() => null))?.isFile())
		return missing;
	let db: ReturnType<typeof openAntigravityDb> | undefined;
	try {
		db = openAntigravityDb(path);
		if (!exactAntigravityDb(db, session)) return missing;
		const row = db
			.prepare(`SELECT step_type, step_payload FROM steps
			WHERE idx = ? AND step_type IN (14,132) AND step_format = 0
			AND length(step_payload) <= CASE step_type WHEN 14 THEN ? ELSE ? END`)
			.get(selector.step, MAX_USER_PAYLOAD_BYTES, MAX_TOOL_PAYLOAD_BYTES) as
			| Step
			| undefined;
		if (!row) return missing;
		const root = fields(row.step_payload);
		const media =
			row.step_type === 14
				? antigravityImages(root.get(19))
				: antigravityToolMedia(root);
		const content = media.find((image) => image.ordinal === selector.ordinal);
		if (
			!content ||
			antigravityImageRef(`${session}#${selector.step}`, content).id !== id
		)
			return missing;
		return {
			ok: true,
			mediaType: content.mediaType,
			data: Buffer.from(content.bytes),
		};
	} catch {
		return missing;
	} finally {
		db?.close();
	}
}

type EnvelopeImages = {
	text: string;
	images: Array<{ data: Buffer; mediaType: ImageType }>;
};

/** Match complete Pulsar frames against user steps in the same native session. */
export async function antigravityImagesByEnvelope(
	session: string,
	messageIds: ReadonlySet<string>,
	directory = antigravityConversations(),
): Promise<Map<string, EnvelopeImages>> {
	const none = new Map<string, EnvelopeImages>();
	if (!messageIds.size || !ANTIGRAVITY_SESSION_ID.test(session)) return none;
	const path = join(directory, `${session}.db`);
	if (!(await lstat(path).catch(() => null))?.isFile()) return none;
	const maxRows = 4096;
	const maxScanBytes = 64 * 1024 * 1024;
	const maxImageBytes = 16 * 1024 * 1024;
	let db: ReturnType<typeof openAntigravityDb> | undefined;
	try {
		db = openAntigravityDb(path);
		db.exec("BEGIN");
		if (!exactAntigravityDb(db, session)) return none;
		// Check the entire supported user history fits before reading any rows.
		// If the scan ends early, an unseen duplicate could claim the same ID.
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
			const images = antigravityImages(input).map(({ bytes, mediaType }) => ({
				data: Buffer.from(bytes),
				mediaType,
			}));
			imageBytes += images.reduce((sum, image) => sum + image.data.length, 0);
			if (imageBytes > maxImageBytes) return none;
			if (images.length) matches.set(id, { text, images });
		}
		return matches;
	} catch {
		return none;
	} finally {
		db?.close();
	}
}

interface ToolMediaMatch {
	name: string;
	output: string;
	media: Array<{ data: Buffer; mediaType: MediaType; name?: string }>;
}

/** Find exact native tool calls without reading every tool's result bytes. */
export async function antigravityToolMediaByCall(
	session: string,
	callIds: ReadonlySet<string>,
	directory = antigravityConversations(),
): Promise<Map<string, ToolMediaMatch>> {
	const none = new Map<string, ToolMediaMatch>();
	if (
		!callIds.size ||
		callIds.size > 256 ||
		!ANTIGRAVITY_SESSION_ID.test(session)
	)
		return none;
	const path = join(directory, `${session}.db`);
	if (!(await lstat(path).catch(() => null))?.isFile()) return none;
	let db: ReturnType<typeof openAntigravityDb> | undefined;
	try {
		db = openAntigravityDb(path);
		db.exec("BEGIN");
		if (!exactAntigravityDb(db, session)) return none;
		// metadata mirrors step field 5 and has no output media. Reject incomplete
		// histories so an unread duplicate can never claim another tool's bytes.
		const matches = new Map<string, ToolMediaMatch>();
		const seen = new Set<string>();
		const select = db.prepare(
			"SELECT step_payload FROM steps WHERE idx = ? AND length(step_payload) <= ?",
		);
		let payloadBytes = 0;
		for (const { idx, id, name: descriptorName } of toolResultDescriptors(db, {
			rows: 4096,
			bytes: 8 * 1024 * 1024,
		})) {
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
			const media = antigravityToolMedia(root);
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
	} catch {
		return none;
	} finally {
		db?.close();
	}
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
			// Use the stamps taken before the read so a concurrent commit is
			// still detected on the next poll.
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
	let db: ReturnType<typeof openAntigravityDb> | undefined;
	try {
		db = openAntigravityDb(path);
		if (!exactAntigravityDb(db, sessionId)) return null;
	} catch {
		return null;
	} finally {
		db?.close();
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
		const db = openAntigravityDb(
			join(dirname(antigravityConversations()), "conversation_summaries.db"),
		);
		try {
			return db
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
				);
		} finally {
			db.close();
		}
	},
	push: {
		canPush: hasAntigravityPane,
		deliver: (agent, text) => wakeAntigravityPane(agent, text),
	},
	canInterrupt: (agent) => hasAntigravityPane(agent) && agent.status === "busy",
	interrupt: (agent) => interruptAntigravity(agent),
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
		if (!native) return null;
		const actual = presence.sessionId
			? presence
			: await antigravityProcess(pid, false, "user");
		if (actual.sessionId === sessionId) return { cwd: actual.cwd };
		if (actual.sessionId) {
			const { antigravityChildOf } = await import("./antigravity-children.ts");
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
			const sessions = await Promise.all(
				matches.map(async ({ pid, presence }) => {
					const [{ cwd, sessionId, foreignStore }, birth] = presence
						? ([
								{
									cwd: savedAntigravitySummary(
										antigravityConversations(),
										presence.sessionId,
									).cwd,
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
			const summaries = antigravitySummaries(
				join(dirname(antigravityConversations()), "conversation_summaries.db"),
				verified
					.map((s) => s.sessionId)
					.filter((id) => ANTIGRAVITY_SESSION_ID.test(id)),
			);
			const results = verified.map((s) => {
				const info = summaries.get(s.sessionId);
				if (info?.title) {
					s.meta.harnessName = info.title;
					s.meta.harnessNameSource = "auto";
				}
				return {
					...s,
					model: antigravityModel(s.sessionId),
					status: info?.status ?? "unknown",
					waitingFor:
						s.meta.processStart && !s.meta.foreignAntigravityStore
							? antigravityTerminalWait(s.sessionId)
							: null,
				};
			});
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
