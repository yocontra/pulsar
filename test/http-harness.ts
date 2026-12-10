import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { readSse } from "../src/federation/sse.ts";
import { type IdentityProvider, StaticIdentity } from "../src/http/identity.ts";
import type {
	AttachmentManifest,
	AttachmentUpload,
	SessionOptionsResponse,
	SessionVerifyResponse,
} from "../src/http/wire.ts";
import type { Caller } from "../src/service/caller.ts";
import { PulsarService, type ServiceOptions } from "../src/service/index.ts";
import { Store } from "../src/store.ts";
import { type HttpOptions, HttpTransport } from "../src/transport/http.ts";
import type { Agent, DeliveredMessage, Registration } from "../src/types.ts";
import { type FakeGhState, fakeGh } from "./fake-gh.ts";
import { cleanupRepos } from "./git-repo.ts";
import { registration, until } from "./helpers.ts";
import { SoftAuthenticator } from "./webauthn.ts";

export const DEFAULT_OWNER = "me@example.com";
export const DEFAULT_VERIFIED = {
	kind: "human" as const,
	login: DEFAULT_OWNER,
	node: "phone",
	verified: true as const,
};

export interface ServiceRigOptions {
	prefix?: string;
	tempDir?: boolean;
	db?: string;
	store?: Store;
	machine?: string;
	service?:
		| Partial<ServiceOptions>
		| ((dir: string | null) => Partial<ServiceOptions>);
}

export interface HttpRigOptions extends ServiceRigOptions {
	owner?: string;
	node?: string;
	identity?: IdentityProvider;
	http?: Partial<HttpOptions> | ((dir: string | null) => Partial<HttpOptions>);
	listen?: boolean;
}

export interface SseEvent {
	id?: string;
	event: string;
	data: Record<string, unknown>;
}

/** Attaches an extension (or mcp) caller on `service` and registers an agent. */
export function attachExtension(
	service: PulsarService,
	reg: Partial<Registration> = {},
	onEmit?: (
		event: string,
		data: unknown,
		ctx: { caller: Caller; id: () => string },
	) => void,
) {
	const controller = new AbortController();
	const pushes: Array<{ message: DeliveredMessage; text: string }> = [];
	const events: Array<{ event: string; data: unknown }> = [];
	let id = "";
	const caller: Caller = {
		principal: { kind: "terminal" },
		closed: controller.signal,
		emit: (event, data) => {
			events.push({ event, data });
			if (event === "push")
				pushes.push(data as { message: DeliveredMessage; text: string });
			onEmit?.(event, data, { caller, id: () => id });
		},
	};
	const role = reg.role ?? "extension";
	service.attach(caller);
	service.setRole(caller, role);
	const agent = service.registerAgent(caller, registration({ ...reg, role }));
	id = agent.id;
	return {
		caller,
		agent,
		pushes,
		events,
		call: <T = unknown>(method: string, params: Record<string, unknown> = {}) =>
			service.handle(caller, method, params) as Promise<T>,
		close: () => controller.abort(),
	};
}

let seedCounter = 0;

/** Inserts a synthetic agent row directly into `service.registry`. */
export function seedAgent(
	service: PulsarService,
	over: Partial<Parameters<PulsarService["registry"]["upsert"]>[0]> = {},
): Agent {
	const i = seedCounter++;
	return service.registry.upsert({
		harness: "pi",
		sessionId: `seed-${i}`,
		pid: null,
		cwd: "/work/demo",
		project: "demo",
		branch: "main",
		tags: [],
		meta: {},
		registered: false,
		...over,
	});
}

/** Creates an isolated `Store` + `PulsarService` rig with automatic cleanup. */
export function createServiceRig(opts: ServiceRigOptions = {}) {
	const needsDir = opts.tempDir || (opts.db && opts.db !== ":memory:");
	const dir = needsDir
		? mkdtempSync(join(tmpdir(), `pulsar-${opts.prefix ?? "svc"}-`))
		: null;
	const ownStore = !opts.store;
	const store =
		opts.store ??
		new Store(opts.db ?? (dir ? join(dir, "pulsar.db") : ":memory:"));
	const svcOpts =
		typeof opts.service === "function" ? opts.service(dir) : opts.service;
	const service = new PulsarService({
		store,
		scan: false,
		machine: opts.machine ?? "studio",
		...(dir ? { push: { keyFile: join(dir, "vapid.json") } } : {}),
		...svcOpts,
	});
	const closers: Array<() => void> = [];

	return {
		dir,
		store,
		service,
		attachExtension: (
			reg?: Partial<Registration>,
			onEmit?: Parameters<typeof attachExtension>[2],
		) => {
			const conn = attachExtension(service, reg, onEmit);
			closers.push(conn.close);
			return conn;
		},
		seedAgent: (over?: Parameters<typeof seedAgent>[1]) =>
			seedAgent(service, over),
		enrollPasskey: async (o?: {
			origin?: string;
			rpId?: string;
			label?: string;
			owner?: string;
		}) => {
			const origin = o?.origin ?? "http://localhost:4100";
			const rpId = o?.rpId ?? "localhost";
			const owner = o?.owner ?? DEFAULT_OWNER;
			const rp = { rpId, origins: [origin] };
			const auth = new SoftAuthenticator({ origin, rpId });
			const options = await service.passkeys.registrationOptions(owner, rp, {
				label: o?.label ?? "iPhone",
			});
			await service.passkeys.verifyRegistration(
				owner,
				rp,
				auth.register(options),
			);
			return auth;
		},
		close: () => {
			for (const c of closers.splice(0)) c();
			service.stop();
			if (ownStore) store.close();
			if (dir) rmSync(dir, { recursive: true, force: true });
		},
	};
}

export function rawFetch(base: string, path: string, init: RequestInit = {}) {
	return fetch(`${base}${path}`, init);
}

export function api(base: string, path: string, init: RequestInit = {}) {
	const url = path.startsWith("http")
		? path
		: path.startsWith("/api/")
			? `${base}${path}`
			: `${base}/api/v1${path}`;
	return fetch(url, {
		...init,
		headers: {
			"X-Pulsar": "1",
			...(init.body !== undefined
				? { "Content-Type": "application/json" }
				: {}),
			...(init.headers as Record<string, string> | undefined),
		},
	});
}

export async function json<T = Record<string, unknown>>(
	base: string,
	path: string,
	init?: RequestInit,
) {
	const res = await api(base, path, init);
	return { status: res.status, body: (await res.json()) as T, res };
}

export function post<T = Record<string, unknown>>(
	base: string,
	path: string,
	body: unknown,
	headers?: Record<string, string>,
) {
	return json<T>(base, path, {
		method: "POST",
		body: JSON.stringify(body),
		...(headers ? { headers } : {}),
	});
}

export function postAs<T = Record<string, unknown>>(
	base: string,
	path: string,
	body: unknown,
	token: string,
) {
	return post<T>(base, path, body, { Authorization: `Bearer ${token}` });
}

/** Enrolls a `SoftAuthenticator` passkey over HTTP against `base`. */
export async function enrollPasskey(
	base: string,
	opts: {
		origin?: string;
		rpId?: string;
		label?: string;
	} = {},
): Promise<SoftAuthenticator> {
	const origin = opts.origin ?? base;
	const key = new SoftAuthenticator({
		origin,
		rpId: opts.rpId ?? "localhost",
	});
	const headers = { Origin: origin };
	const reg = await post<{ options: never }>(
		base,
		"/passkeys/register/options",
		{ label: opts.label ?? "MacBook" },
		headers,
	);
	expectOrThrow(reg.status === 200, `passkey options failed (${reg.status})`);
	const ver = await post(
		base,
		"/passkeys/register/verify",
		{ response: key.register(reg.body.options) },
		headers,
	);
	expectOrThrow(ver.status === 200, `passkey verify failed (${ver.status})`);
	return key;
}

/** Enrolls (if needed) and verifies a passkey session over HTTP; returns token + key. */
export async function startSession(
	base: string,
	opts: {
		origin?: string;
		rpId?: string;
		label?: string;
		key?: SoftAuthenticator;
	} = {},
): Promise<{ token: string; key: SoftAuthenticator; sessionId: string }> {
	const origin = opts.origin ?? base;
	const label = opts.label ?? "MacBook";
	const key =
		opts.key ?? (await enrollPasskey(base, { origin, rpId: opts.rpId, label }));
	const headers = { Origin: origin };
	const o = await post<SessionOptionsResponse>(
		base,
		"/session/options",
		{ device: label },
		headers,
	);
	expectOrThrow(o.status === 200, `session options failed (${o.status})`);
	const v = await post<SessionVerifyResponse & { sessionId?: string }>(
		base,
		"/session/verify",
		{
			requestId: o.body.requestId,
			assertion: key.assert(o.body.options as never),
		},
		headers,
	);
	expectOrThrow(v.status === 200, `session verify failed (${v.status})`);
	return { token: v.body.token, key, sessionId: v.body.sessionId ?? "" };
}

function expectOrThrow(ok: boolean, msg: string) {
	if (!ok) throw new Error(msg);
}

/** Opens an SSE stream using `readSse` (while tracking per-event `id:` headers). */
export async function openSse(
	base: string,
	opts: {
		path?: string;
		lastEventId?: string;
		headers?: Record<string, string>;
		waitForReady?: boolean;
	} = {},
) {
	const ac = new AbortController();
	const res = await api(base, opts.path ?? "/api/v1/events", {
		headers: {
			...(opts.lastEventId ? { "Last-Event-ID": opts.lastEventId } : {}),
			...opts.headers,
		},
		signal: ac.signal,
	});
	const events: SseEvent[] = [];
	const frameIds: Array<string | undefined> = [];
	let carry = "";
	let pendingId: string | undefined;
	const decoder = new TextDecoder();
	const body = res.body!.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				carry += decoder.decode(chunk, { stream: true });
				let end = carry.indexOf("\n\n");
				while (end !== -1) {
					const frame = carry.slice(0, end);
					carry = carry.slice(end + 2);
					let id = pendingId;
					let hasData = false;
					for (const line of frame.split("\n")) {
						if (line.startsWith("id: ")) id = line.slice(4);
						else if (line.startsWith("data:")) hasData = true;
					}
					if (hasData) {
						frameIds.push(id);
						pendingId = undefined;
					} else {
						pendingId = id;
					}
					end = carry.indexOf("\n\n");
				}
				controller.enqueue(chunk);
			},
		}),
	);
	const reading = readSse(
		body,
		(event, data) => {
			const id = frameIds.shift();
			events.push({
				...(id !== undefined ? { id } : {}),
				event,
				data: JSON.parse(data) as Record<string, unknown>,
			});
		},
		ac.signal,
	).catch(() => {});
	if (opts.waitForReady !== false)
		await until(() => events.some((e) => e.event === "ready"), 5000);
	const streamId =
		(events.find((e) => e.event === "ready")?.data.streamId as string) ?? "";
	return {
		res,
		events,
		streamId,
		subscribe: (body: unknown) =>
			api(base, `/api/v1/subscriptions/${streamId}`, {
				method: "PUT",
				body: JSON.stringify(body),
			}),
		close: async () => {
			ac.abort();
			await reading;
		},
	};
}

/** Uploads an attachment manifest and file bytes over HTTP against `base`. */
export async function uploadAttachment(
	base: string,
	service: PulsarService,
	agentId: string,
	files: Array<{ name: string; type?: string; data: Uint8Array }>,
	opts: { owner?: string; nonce?: string } = {},
) {
	const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
	const manifest: AttachmentManifest = {
		nonce:
			opts.nonce ?? `n${Math.random().toString(36).slice(2)}0000000000000000`,
		files: files.map((f) => ({
			name: f.name,
			type: f.type ?? "",
			size: f.data.length,
			sha256: sha(f.data),
		})),
	};
	const upload = (await service.acting.run(
		{
			kind: "human",
			login: opts.owner ?? DEFAULT_OWNER,
			node: "phone",
			verified: true,
		},
		"attachments.upload",
		{ agent: agentId },
		manifest,
	)) as AttachmentUpload;
	for (let i = 0; i < files.length; i++) {
		const res = await api(
			base,
			`/agents/${encodeURIComponent(agentId)}/attachments/${upload.upload}/${i}`,
			{ method: "PUT", body: Buffer.from(files[i]!.data) },
		);
		expectOrThrow(res.status === 200, `chunk upload failed (${res.status})`);
	}
	return upload;
}

/** Creates a full HTTP + PulsarService test rig with passkey & SSE helpers. */
export async function createHttpRig(opts: HttpRigOptions = {}) {
	const owner = opts.owner ?? DEFAULT_OWNER;
	const node = opts.node ?? "phone";
	const svcRig = createServiceRig(opts);
	const httpOpts =
		typeof opts.http === "function" ? opts.http(svcRig.dir) : opts.http;
	const http = new HttpTransport(svcRig.service, {
		identity: opts.identity ?? new StaticIdentity(owner, node),
		owner,
		hosts: ["127.0.0.1"],
		port: 0,
		webRoot: null,
		...httpOpts,
	});
	if (opts.listen !== false) await http.listen();
	const base = http.port ? `http://127.0.0.1:${http.port}` : "";
	const origin = http.port ? `http://localhost:${http.port}` : "";
	let sessionToken = "";

	return {
		...svcRig,
		owner,
		http,
		base,
		origin,
		get sessionToken() {
			return sessionToken;
		},
		set sessionToken(v: string) {
			sessionToken = v;
		},
		rawFetch: (path: string, init?: RequestInit) => rawFetch(base, path, init),
		api: (path: string, init?: RequestInit) => api(base, path, init),
		json: <T = Record<string, unknown>>(path: string, init?: RequestInit) =>
			json<T>(base, path, init),
		post: <T = Record<string, unknown>>(
			path: string,
			body: unknown,
			headers?: Record<string, string>,
		) => post<T>(base, path, body, headers),
		postAs: <T = Record<string, unknown>>(
			path: string,
			body: unknown,
			token?: string,
		) => postAs<T>(base, path, body, token ?? sessionToken),
		enrollPasskey: (o?: Parameters<typeof enrollPasskey>[1]) =>
			enrollPasskey(base, { origin, ...o }),
		startSession: async (o?: Parameters<typeof startSession>[1]) => {
			const s = await startSession(base, { origin, ...o });
			sessionToken = s.token;
			return s;
		},
		openSse: (o?: Parameters<typeof openSse>[1]) => openSse(base, o),
		uploadAttachment: (
			agentId: string,
			files: Parameters<typeof uploadAttachment>[3],
			o?: Parameters<typeof uploadAttachment>[4],
		) =>
			uploadAttachment(base, svcRig.service, agentId, files, { owner, ...o }),
		close: async () => {
			await http.close();
			svcRig.close();
		},
	};
}

/** Sets deterministic git env + fake `gh` on `PATH` for git/PR tests. */
export function setupFakeGh(initialGh: FakeGhState = { prs: {} }) {
	process.env.GIT_CONFIG_GLOBAL = "/dev/null";
	process.env.GIT_CONFIG_NOSYSTEM = "1";
	for (const k of ["AUTHOR", "COMMITTER"]) {
		process.env[`GIT_${k}_NAME`] = "t";
		process.env[`GIT_${k}_EMAIL`] = "t@example.com";
	}
	const gh = fakeGh(initialGh);
	process.env.FAKE_GH_DIR = gh.dir;
	process.env.PATH = `${gh.dir}${delimiter}${process.env.PATH ?? ""}`;
	return gh;
}

/** Shared HTTP + `fake-gh` + `git-repo` rig for git-actions and pr-review tests. */
export async function createGitActionRig(
	prefix: string,
	opts: { initialGh?: FakeGhState; gh?: ReturnType<typeof fakeGh> } = {},
) {
	const gh = opts.gh ?? setupFakeGh(opts.initialGh);
	const rig = await createHttpRig({
		prefix,
		tempDir: true,
		http: { hub: { coalesceMs: 60_000 } },
	});
	return {
		...rig,
		gh,
		close: async () => {
			await rig.close();
			cleanupRepos();
		},
	};
}
