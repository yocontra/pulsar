import { randomUUID } from "node:crypto";
import {
	chmod,
	mkdir,
	readdir,
	rename,
	stat,
	unlink,
	writeFile,
} from "node:fs/promises";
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
import { RpcError } from "../rpc.ts";
import type { Store } from "../store.ts";

/**
 * Universal structured HITL requests (`choices`, sandboxed `visual`, and
 * passkey-gated `secret` release to 0600 TTL files). Strictly async FS calls
 * to satisfy `test/sync-guard.test.ts`; plaintext secret values are NEVER
 * written to SQLite, logs, or SSE events.
 */

const MAX_VISUAL_BYTES = 128 * 1024;
const MIN_SECRET_TTL = 30;
const MAX_SECRET_TTL = 900;
const DEFAULT_SECRET_TTL = 300;
const ENV_VAR_RE = /^[A-Z_][A-Z0-9_]*$/;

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
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
			throw new RpcError("bad_request", "HITL payload must be an object.");
		}
		const p = raw as Record<string, unknown>;
		const title =
			typeof p.title === "string" && p.title.trim()
				? p.title.trim().slice(0, 200)
				: undefined;

		if (p.kind === "choices") {
			if (!Array.isArray(p.options) || p.options.length === 0) {
				throw new RpcError(
					"bad_request",
					"HITL choices payload requires 1 to 20 options.",
				);
			}
			if (p.options.length > 20) {
				throw new RpcError(
					"bad_request",
					"HITL choices payload supports at most 20 options.",
				);
			}
			const seen = new Set<string>();
			const options: HitlChoiceOption[] = p.options.map((item, idx) => {
				if (!item || typeof item !== "object") {
					throw new RpcError("bad_request", `Invalid option #${idx + 1}.`);
				}
				const o = item as Record<string, unknown>;
				const id = String(o.id ?? `opt_${idx + 1}`).trim();
				const label = String(o.label ?? "").trim();
				if (!id || !label) {
					throw new RpcError(
						"bad_request",
						`Option #${idx + 1} needs id and label.`,
					);
				}
				if (seen.has(id)) {
					throw new RpcError(
						"bad_request",
						`Duplicate choice option id "${id}".`,
					);
				}
				seen.add(id);
				return {
					id: id.slice(0, 80),
					label: label.slice(0, 200),
					...(typeof o.description === "string" && o.description.trim()
						? { description: o.description.trim().slice(0, 400) }
						: {}),
					...(o.recommended === true ? { recommended: true } : {}),
				};
			});
			return {
				kind: "choices",
				...(title ? { title } : {}),
				options,
				...(p.multi === true ? { multi: true } : {}),
				...(p.allowCustom !== false ? { allowCustom: true } : {}),
			};
		}

		if (p.kind === "visual") {
			const fmt = p.format;
			if (fmt !== "html" && fmt !== "svg" && fmt !== "markdown") {
				throw new RpcError(
					"bad_request",
					'HITL visual format must be "html", "svg", or "markdown".',
				);
			}
			const content = typeof p.content === "string" ? p.content.trim() : "";
			if (!content) {
				throw new RpcError("bad_request", "HITL visual content is empty.");
			}
			if (Buffer.byteLength(content, "utf8") > MAX_VISUAL_BYTES) {
				throw new RpcError(
					"bad_request",
					`HITL visual content exceeds ${MAX_VISUAL_BYTES / 1024} KB.`,
				);
			}
			return {
				kind: "visual",
				...(title ? { title } : {}),
				format: fmt,
				content,
			};
		}

		if (p.kind === "secret") {
			const name = typeof p.name === "string" ? p.name.trim() : "";
			if (!name) {
				throw new RpcError("bad_request", "HITL secret request needs name.");
			}
			const envVar =
				typeof p.envVar === "string" && p.envVar.trim()
					? p.envVar.trim()
					: undefined;
			if (envVar && !ENV_VAR_RE.test(envVar)) {
				throw new RpcError(
					"bad_request",
					`Invalid envVar "${envVar}": use uppercase POSIX identifier.`,
				);
			}
			const rawTtl =
				typeof p.ttlSec === "number" && Number.isFinite(p.ttlSec)
					? Math.round(p.ttlSec)
					: DEFAULT_SECRET_TTL;
			const ttlSec = Math.min(Math.max(rawTtl, MIN_SECRET_TTL), MAX_SECRET_TTL);
			return {
				kind: "secret",
				...(title ? { title } : {}),
				name: name.slice(0, 120),
				...(typeof p.reason === "string" && p.reason.trim()
					? { reason: p.reason.trim().slice(0, 400) }
					: {}),
				...(envVar ? { envVar } : {}),
				ttlSec,
			};
		}

		throw new RpcError(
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

	resolve(
		id: string,
		status: Exclude<HitlStatus, "pending">,
		answer: HitlAnswer | null,
	): HitlRequestInfo {
		const cur = this.store.getHitlRequest(id);
		if (!cur) throw new RpcError("not_found", `No HITL request ${id}.`);
		if (cur.status !== "pending") {
			throw new RpcError(
				"conflict",
				`HITL request ${id} is already ${cur.status}.`,
			);
		}
		const updated = this.store.resolveHitlRequest(
			id,
			status,
			answer,
			this.now(),
		);
		if (!updated) {
			throw new RpcError("conflict", `HITL request ${id} is already resolved.`);
		}
		this.onEvent?.({
			id: updated.id,
			agentId: updated.agentId,
			action: status === "dismissed" ? "dismissed" : "answered",
		});
		return updated;
	}

	/**
	 * Renders a self-contained HTML document for `/api/v1/hitl/:id/visual`
	 * served with a strict `sandbox allow-scripts; default-src 'none'` CSP.
	 */
	renderVisualHtml(req: HitlRequestInfo): string {
		if (req.payload.kind !== "visual") {
			throw new RpcError(
				"bad_request",
				`HITL request ${req.id} is not a visual payload.`,
			);
		}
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

	/**
	 * Writes a secret value strictly to `<stateDir()>/secrets/` with 0600 permissions
	 * and schedules automatic deletion after `ttlSec`. Never persists value in SQLite.
	 */
	async releaseSecretToFile(
		_secretName: string,
		value: string,
		ttlSec = DEFAULT_SECRET_TTL,
	): Promise<{ path: string; expiresAt: number }> {
		if (!value) {
			throw new RpcError("bad_request", "Secret value cannot be empty.");
		}
		const sec = Math.min(
			Math.max(Math.round(ttlSec), MIN_SECRET_TTL),
			MAX_SECRET_TTL,
		);
		const dir = secretsDir();
		await mkdir(dir, { recursive: true, mode: 0o700 });
		await chmod(dir, 0o700).catch(() => {});
		const id = randomUUID().replaceAll("-", "");
		const target = join(dir, `sec_${id}.secret`);
		const tmp = join(dir, `.sec_${id}.tmp`);
		try {
			await writeFile(tmp, value, { encoding: "utf8", mode: 0o600 });
			await chmod(tmp, 0o600).catch(() => {});
			await rename(tmp, target);
		} catch (e) {
			await unlink(tmp).catch(() => {});
			throw e;
		}
		const expiresAt = this.now() + sec * 1000;
		const timer = setTimeout(() => {
			this.timers.delete(target);
			void unlink(target).catch(() => {});
		}, sec * 1000);
		timer.unref?.();
		this.timers.set(target, timer);
		return { path: target, expiresAt };
	}

	/** Removes stale ephemeral secret files on daemon startup. */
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
