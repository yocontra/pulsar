import { readFile } from "node:fs/promises";
import { isIP } from "node:net";
import { dirname, join } from "node:path";

export {
	isLocalModel,
	LOCAL_TAG,
	modelName,
	tagLocal,
} from "../usage-prices.ts";

const LOCAL_NAMES = new Set([
	"ollama",
	"lmstudio",
	"lm-studio",
	"llama.cpp",
	"llamacpp",
	"llama-cpp",
	"mlx",
	"mlx-lm",
	"vllm",
	"local",
	"oss",
]);

const CLOUD_ID = /[:-]cloud$/i;

function privateV4(ip: string) {
	const [a = -1, b = -1] = ip.split(".").map(Number);
	return (
		a === 127 ||
		a === 10 ||
		a === 0 ||
		(a === 172 && b >= 16 && b <= 31) ||
		(a === 192 && b === 168) ||
		(a === 169 && b === 254) ||
		(a === 100 && b >= 64 && b <= 127)
	);
}

export function isLocalUrl(url: string): boolean {
	let host: string;
	try {
		host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, "");
	} catch {
		return false;
	}
	if (!host) return false;
	if (
		host === "localhost" ||
		host.endsWith(".localhost") ||
		/\.(local|lan|home\.arpa|ts\.net)$/.test(host)
	)
		return true;
	const v = isIP(host);
	if (v === 4) return privateV4(host);
	if (v === 6) {
		if (host === "::1" || host === "::") return true;
		const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
		if (mapped) {
			const hi = Number.parseInt(mapped[1]!, 16);
			const lo = Number.parseInt(mapped[2]!, 16);
			return privateV4(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
		}
		return /^f[cd]/.test(host) || /^fe[89ab]/.test(host);
	}
	return false;
}

export type Providers = Map<
	string,
	{ baseUrl: string | null; models: string[] }
>;

export function isLocalProvider(
	provider: string,
	model: string,
	providers: Providers,
) {
	if (CLOUD_ID.test(model)) return false;
	const p = provider.trim().toLowerCase();
	const url = providers.get(p)?.baseUrl;
	return url ? isLocalUrl(url) : LOCAL_NAMES.has(p);
}

export function localOnlyModels(providers: Providers): Set<string> {
	const local = new Set<string>();
	const remote = new Set<string>();
	for (const [name, p] of providers)
		for (const m of p.models)
			(isLocalProvider(name, m, providers) ? local : remote).add(m);
	for (const m of remote) local.delete(m);
	return local;
}

const unquote = (v: string) =>
	v
		.replace(/\s+#.*$/, "")
		.trim()
		.replace(/^(["'])(.*)\1$/, "$2");

export function providersFromJson(text: string): Providers {
	const out: Providers = new Map();
	let d: unknown;
	try {
		d = JSON.parse(text);
	} catch {
		return out;
	}
	const ps = (d as { providers?: unknown })?.providers;
	if (!ps || typeof ps !== "object" || Array.isArray(ps)) return out;
	for (const [name, v] of Object.entries(ps as Record<string, unknown>)) {
		if (!v || typeof v !== "object") continue;
		const p = v as { baseUrl?: unknown; models?: unknown };
		const models = Array.isArray(p.models)
			? p.models
					.map((m) => (m as { id?: unknown })?.id)
					.filter((id): id is string => typeof id === "string" && !!id)
			: [];
		out.set(name.toLowerCase(), {
			baseUrl: typeof p.baseUrl === "string" ? p.baseUrl : null,
			models,
		});
	}
	return out;
}

export function providersFromYaml(text: string): Providers {
	const out: Providers = new Map();
	let rootIndent = -1;
	let nameIndent = -1;
	let current: { baseUrl: string | null; models: string[] } | null = null;
	let keyIndent = -1;
	let inModels = false;
	for (const raw of text.split(/\r?\n/)) {
		const line = raw.trim();
		if (!line || line.startsWith("#")) continue;
		const indent = raw.length - raw.trimStart().length;
		if (rootIndent < 0) {
			if (/^providers:\s*(#.*)?$/.test(line)) rootIndent = indent;
			continue;
		}
		if (indent <= rootIndent) break;
		if (nameIndent < 0) nameIndent = indent;
		if (indent === nameIndent) {
			const m = /^("[^"]+"|'[^']+'|[^:\s][^:]*):\s*(#.*)?$/.exec(line);
			current = null;
			keyIndent = -1;
			if (!m) continue;
			current = { baseUrl: null, models: [] };
			out.set(unquote(m[1]!).toLowerCase(), current);
			continue;
		}
		if (!current || indent < nameIndent) continue;
		if (keyIndent < 0) keyIndent = indent;
		const id = /^(?:-\s+)?id:\s*(.+)$/.exec(line);
		// YAML permits list items at the same indent as their key.
		const item = /^-(\s|$)/.test(line);
		if (indent === keyIndent && !item) {
			inModels = /^models:/.test(line);
			const b = /^baseUrl:\s*(.+)$/.exec(line);
			if (b) current.baseUrl = unquote(b[1]!) || null;
			continue;
		}
		if (id && (indent > keyIndent || inModels)) {
			const v = unquote(id[1]!);
			if (v) current.models.push(v);
		}
	}
	return out;
}

export function providersFromToml(text: string): Providers {
	const out: Providers = new Map();
	let current: { baseUrl: string | null; models: string[] } | null = null;
	for (const raw of text.split(/\r?\n/)) {
		const line = raw.trim();
		const t = /^\[\s*model_providers\.("?)([^"\]]+)\1\s*\]/.exec(line);
		if (t) {
			current = { baseUrl: null, models: [] };
			out.set(t[2]!.trim().toLowerCase(), current);
			continue;
		}
		if (line.startsWith("[")) current = null;
		else if (current) {
			const b = /^base_url\s*=\s*(.+)$/.exec(line);
			if (b) current.baseUrl = unquote(b[1]!) || null;
		}
	}
	return out;
}

const read = (path: string) =>
	readFile(path, "utf8").catch(() => null as string | null);

export async function readProviders(
	harness: "codex" | "pi" | "omp",
	sessionsRoot: string,
): Promise<Providers> {
	const dir = dirname(sessionsRoot);
	if (harness === "codex") {
		const t = await read(join(dir, "config.toml"));
		return t ? providersFromToml(t) : new Map();
	}
	const out: Providers = new Map();
	const json = await read(join(dir, "models.json"));
	if (json) for (const [k, v] of providersFromJson(json)) out.set(k, v);
	for (const f of ["models.yaml", "models.yml"]) {
		const y = await read(join(dir, f));
		if (y) for (const [k, v] of providersFromYaml(y)) out.set(k, v);
	}
	return out;
}
