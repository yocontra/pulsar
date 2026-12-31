import { randomUUID } from "node:crypto";
import { chmod, readdir, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import type {
	HitlAnswer,
	HitlChoiceOption,
	HitlPayload,
	HitlRequestInfo,
	HitlStatus,
	ServerEvents,
} from "../http/wire.ts";
import { secretsDir } from "../paths.ts";
import { fail } from "../rpc.ts";
import type { Store } from "../store.ts";
import { writeFileAtomic } from "../util.ts";
import { clampInt, defined } from "./util.ts";

const MAX_VISUAL_BYTES = 128 * 1024;
const MIN_SECRET_TTL = 30;
const MAX_SECRET_TTL = 900;
const DEFAULT_SECRET_TTL = 300;
const ENV_VAR_RE = /^[A-Z_][A-Z0-9_]*$/;

const SECRET_FILE_RE = /^sec_(\d+)_[0-9a-f]+\.secret$/;

export class HitlService {
	private readonly store: Store;
	private readonly now: () => number;
	private readonly onEvent?: (ev: ServerEvents["hitl"]) => void;
	private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

	constructor(opts: {
		store: Store;
		now?: () => number;
		onEvent?: (ev: ServerEvents["hitl"]) => void;
	}) {
		this.store = opts.store;
		this.now = opts.now ?? Date.now;
		this.onEvent = opts.onEvent;
	}

	validatePayload(raw: unknown): HitlPayload {
		if (!raw || typeof raw !== "object" || Array.isArray(raw))
			fail("bad_request", "HITL payload must be an object.");
		const p = raw as Record<string, unknown>;
		const title =
			typeof p.title === "string" && p.title.trim()
				? p.title.trim().slice(0, 200)
				: undefined;

		if (p.kind === "choices") {
			if (!Array.isArray(p.options) || p.options.length === 0)
				fail("bad_request", "HITL choices payload requires 1 to 20 options.");
			if (p.options.length > 20)
				fail(
					"bad_request",
					"HITL choices payload supports at most 20 options.",
				);
			const seen = new Set<string>();
			const options: HitlChoiceOption[] = p.options.map((item, idx) => {
				if (!item || typeof item !== "object")
					fail("bad_request", `Invalid option #${idx + 1}.`);
				const o = item as Record<string, unknown>;
				const id = String(o.id ?? `opt_${idx + 1}`).trim();
				const label = String(o.label ?? "").trim();
				if (!id || !label)
					fail("bad_request", `Option #${idx + 1} needs id and label.`);
				if (seen.has(id))
					fail("bad_request", `Duplicate choice option id "${id}".`);
				seen.add(id);
				return {
					id: id.slice(0, 80),
					label: label.slice(0, 200),
					...defined({
						description:
							typeof o.description === "string" && o.description.trim()
								? o.description.trim().slice(0, 400)
								: undefined,
						recommended: o.recommended === true ? true : undefined,
					}),
				};
			});
			return {
				kind: "choices",
				options,
				...defined({
					title,
					multi: p.multi === true ? true : undefined,
					allowCustom: p.allowCustom !== false ? true : undefined,
				}),
			};
		}

		if (p.kind === "visual") {
			const fmt = p.format;
			if (fmt !== "html" && fmt !== "svg" && fmt !== "markdown")
				fail(
					"bad_request",
					'HITL visual format must be "html", "svg", or "markdown".',
				);
			const content = typeof p.content === "string" ? p.content.trim() : "";
			if (!content) fail("bad_request", "HITL visual content is empty.");
			if (Buffer.byteLength(content, "utf8") > MAX_VISUAL_BYTES)
				fail(
					"bad_request",
					`HITL visual content exceeds ${MAX_VISUAL_BYTES / 1024} KB.`,
				);
			return {
				kind: "visual",
				format: fmt,
				content,
				...defined({ title }),
			};
		}

		if (p.kind === "secret") {
			const name = typeof p.name === "string" ? p.name.trim() : "";
			if (!name) fail("bad_request", "HITL secret request needs name.");
			const envVar =
				typeof p.envVar === "string" && p.envVar.trim()
					? p.envVar.trim()
					: undefined;
			if (envVar && !ENV_VAR_RE.test(envVar))
				fail(
					"bad_request",
					`Invalid envVar "${envVar}": use uppercase POSIX identifier.`,
				);
			const ttlSec = clampInt(
				p.ttlSec,
				DEFAULT_SECRET_TTL,
				MIN_SECRET_TTL,
				MAX_SECRET_TTL,
			);
			return {
				kind: "secret",
				name: name.slice(0, 120),
				ttlSec,
				...defined({
					title,
					reason:
						typeof p.reason === "string" && p.reason.trim()
							? p.reason.trim().slice(0, 400)
							: undefined,
					envVar,
				}),
			};
		}

		fail(
			"bad_request",
			'Unsupported HITL payload kind (expected "choices", "visual", or "secret").',
		);
	}

	createRequest(input: {
		messageId: string;
		agentId: string;
		agentName: string;
		body: string;
		payload: HitlPayload;
	}): HitlRequestInfo {
		const id = `hitl_${randomUUID().slice(0, 10)}`;
		const title =
			input.payload.title?.trim() ||
			(input.payload.kind === "secret"
				? `Secret: ${input.payload.name}`
				: input.payload.kind === "visual"
					? "Visual Review"
					: "Choose an option");
		const created = this.store.createHitlRequest({
			id,
			messageId: input.messageId,
			agentId: input.agentId,
			agentName: input.agentName,
			kind: input.payload.kind,
			title,
			body: input.body,
			payload: input.payload,
			createdAt: this.now(),
		});
		this.onEvent?.({
			id: created.id,
			agentId: created.agentId,
			action: "created",
		});
		return created;
	}

	get(id: string): HitlRequestInfo | null {
		return this.store.getHitlRequest(id);
	}

	byMessage(messageId: string): HitlRequestInfo | null {
		return this.store.getHitlByMessage(messageId);
	}

	list(
		opts: { status?: HitlStatus; agentId?: string; limit?: number } = {},
	): HitlRequestInfo[] {
		return this.store.listHitlRequests(opts);
	}

	latestPendingForAgent(agentId: string): HitlRequestInfo | null {
		return this.store.latestPendingHitlForAgent(agentId);
	}

	requirePending(req: HitlRequestInfo) {
		if (req.status !== "pending")
			fail("conflict", `HITL request ${req.id} is already ${req.status}.`);
	}

	resolve(
		id: string,
		status: Exclude<HitlStatus, "pending">,
		answer: HitlAnswer | null,
	): HitlRequestInfo {
		const cur = this.store.getHitlRequest(id);
		if (!cur) fail("not_found", `No HITL request ${id}.`);
		this.requirePending(cur);
		const updated = this.store.resolveHitlRequest(
			id,
			status,
			answer,
			this.now(),
		);
		if (!updated) fail("conflict", `HITL request ${id} is already resolved.`);
		this.onEvent?.({
			id: updated.id,
			agentId: updated.agentId,
			action: status === "dismissed" ? "dismissed" : "answered",
		});
		return updated;
	}

	renderVisualHtml(req: HitlRequestInfo): string {
		if (req.payload.kind !== "visual")
			fail("bad_request", `HITL request ${req.id} is not a visual payload.`);
		const { format, content, title } = req.payload;
		const trimmed = content.trim();
		if (
			format === "html" &&
			(/^<!doctype\s+html/i.test(trimmed) || /^<html[\s>]/i.test(trimmed))
		) {
			return trimmed;
		}
		const body =
			format === "html"
				? trimmed
				: format === "svg"
					? `<div class="svg-wrap">${trimmed}</div>`
					: renderSafeMarkdown(trimmed);
		return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title ?? "Visual")}</title>
<style>
:root { color-scheme: light dark; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
body { margin: 0; padding: 14px; line-height: 1.5; background: #ffffff; color: #111827; font-size: 14px; }
@media (prefers-color-scheme: dark) {
  body { background: #0f172a; color: #e2e8f0; }
  pre, code { background: #1e293b; border-color: #334155; }
}
h1, h2, h3 { margin: 0 0 8px; line-height: 1.25; }
p { margin: 0 0 10px; }
ul { margin: 0 0 10px; padding-left: 20px; }
pre { padding: 10px; border-radius: 8px; border: 1px solid #e5e7eb; overflow-x: auto; }
code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px; padding: 1px 4px; border-radius: 4px; }
.svg-wrap { display: flex; justify-content: center; align-items: center; }
.svg-wrap svg { max-width: 100%; height: auto; }
</style>
</head>
<body>${body}</body>
</html>`;
	}

	async releaseSecretToFile(
		_secretName: string,
		value: string,
		ttlSec = DEFAULT_SECRET_TTL,
	): Promise<{ path: string; expiresAt: number }> {
		if (!value) fail("bad_request", "Secret value cannot be empty.");
		const sec = clampInt(
			ttlSec,
			DEFAULT_SECRET_TTL,
			MIN_SECRET_TTL,
			MAX_SECRET_TTL,
		);
		const dir = secretsDir();
		const id = randomUUID().replaceAll("-", "");
		const expiresAt = this.now() + sec * 1000;
		// The name keeps the expiry, so that a restart after a crash can apply it.
		const target = join(dir, `sec_${expiresAt}_${id}.secret`);
		await writeFileAtomic(target, value, { mode: 0o600, dirMode: 0o700 });
		await chmod(dir, 0o700).catch(() => {});
		this.unlinkAfter(target, sec * 1000);
		return { path: target, expiresAt };
	}

	async discardSecretFile(target: string): Promise<void> {
		clearTimeout(this.timers.get(target));
		this.timers.delete(target);
		await unlink(target).catch(() => {});
	}

	private unlinkAfter(target: string, ms: number) {
		const timer = setTimeout(() => {
			this.timers.delete(target);
			void unlink(target).catch(() => {});
		}, ms);
		timer.unref?.();
		this.timers.set(target, timer);
	}

	async sweepExpired(maxAgeMs = MAX_SECRET_TTL * 1000): Promise<void> {
		const dir = secretsDir();
		let entries: string[];
		try {
			entries = await readdir(dir);
		} catch {
			return;
		}
		const cutoff = this.now() - maxAgeMs;
		for (const name of entries) {
			if (!name.startsWith("sec_") && !name.startsWith(".sec_")) continue;
			const full = join(dir, name);
			const expiresAt = Number(SECRET_FILE_RE.exec(name)?.[1]);
			if (expiresAt) {
				const ms = Math.min(expiresAt - this.now(), maxAgeMs);
				if (ms <= 0) await unlink(full).catch(() => {});
				else if (!this.timers.has(full)) this.unlinkAfter(full, ms);
				continue;
			}
			try {
				const st = await stat(full);
				if (st.mtimeMs < cutoff) {
					await unlink(full).catch(() => {});
				}
			} catch {}
		}
	}

	stop(): void {
		for (const [path, timer] of this.timers) {
			clearTimeout(timer);
			void unlink(path).catch(() => {});
		}
		this.timers.clear();
	}
}

function escapeHtml(s: string): string {
	return s
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
}

function inlineMd(escaped: string): string {
	return escaped
		.replace(/`([^`]+)`/g, "<code>$1</code>")
		.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
}

function renderSafeMarkdown(raw: string): string {
	const lines = raw.replaceAll("\r\n", "\n").split("\n");
	const out: string[] = [];
	let inCode = false;
	let inList = false;
	const closeList = () => {
		if (inList) {
			out.push("</ul>");
			inList = false;
		}
	};
	for (const line of lines) {
		if (line.trimStart().startsWith("```")) {
			closeList();
			if (inCode) {
				out.push("</code></pre>");
				inCode = false;
			} else {
				out.push("<pre><code>");
				inCode = true;
			}
			continue;
		}
		if (inCode) {
			out.push(`${escapeHtml(line)}\n`);
			continue;
		}
		const h = /^(#{1,3})\s+(.+)$/.exec(line);
		if (h) {
			closeList();
			const lvl = h[1]!.length;
			out.push(`<h${lvl}>${inlineMd(escapeHtml(h[2]!))}</h${lvl}>`);
			continue;
		}
		const li = /^[-*]\s+(.+)$/.exec(line.trim());
		if (li) {
			if (!inList) {
				out.push("<ul>");
				inList = true;
			}
			out.push(`<li>${inlineMd(escapeHtml(li[1]!))}</li>`);
			continue;
		}
		closeList();
		if (line.trim()) {
			out.push(`<p>${inlineMd(escapeHtml(line))}</p>`);
		}
	}
	if (inCode) out.push("</code></pre>");
	closeList();
	return out.join("\n");
}
