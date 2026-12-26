import { constants } from "node:fs";
import { access, mkdtemp, rm, stat } from "node:fs/promises";
import { platform, tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { exec } from "../exec.ts";
import { defined } from "../util.ts";
import { resolveCommandAsync } from "../win-command.ts";
import {
	type HostedPage,
	type HostedProvider,
	type HostedTask,
	type HostedWrite,
	type HostedWriteReceipt,
	hostedCursor,
	hostedId,
} from "./wire.ts";

const TIMEOUT = 8_000;
const MAX_BODY = 512 * 1024;
const FIELDS = "id,name,state,repository,pullRequestUrl,updatedAt";

type Data = Record<string, unknown>;
const object = (v: unknown): Data | null =>
	v && typeof v === "object" && !Array.isArray(v) ? (v as Data) : null;

const str = (v: unknown, max = 500): string | null =>
	typeof v === "string"
		? v
				.replace(/\p{Cc}/gu, " ")
				.trim()
				.slice(0, max) || null
		: null;

function safeUrl(v: unknown, host: string, prefix: string): string | null {
	if (typeof v !== "string" || v.length > 2048) return null;
	try {
		const u = new URL(v);
		if (
			u.origin !== `https://${host}` ||
			u.username ||
			u.password ||
			!u.pathname.startsWith(prefix)
		)
			return null;
		return `${u.origin}${u.pathname}`;
	} catch {
		return null;
	}
}

async function which(cmd: string) {
	if (process.platform === "win32")
		return (await resolveCommandAsync(cmd, process.env)) ?? null;
	for (const dir of (process.env.PATH ?? "").split(delimiter).filter(Boolean)) {
		const file = resolve(dir, cmd);
		if (
			await access(file, constants.X_OK)
				.then(() => stat(file))
				.then(
					(info) => info.isFile(),
					() => false,
				)
		)
			return file;
	}
	return null;
}

async function cliEnvironment(): Promise<NodeJS.ProcessEnv> {
	const env: NodeJS.ProcessEnv = {
		...process.env,
		GH_PROMPT_DISABLED: "1",
		NO_COLOR: "1",
		...(platform() === "darwin" &&
		!process.env.SSL_CERT_FILE &&
		(await access("/etc/ssl/cert.pem", constants.R_OK).then(
			() => true,
			() => false,
		))
			? { SSL_CERT_FILE: "/etc/ssl/cert.pem" }
			: {}),
	};
	for (const name of [
		"CURSOR_API_KEY",
		"ANTHROPIC_MANAGED_AGENTS_API_KEY",
		"ANTHROPIC_API_KEY",
	])
		delete env[name];
	return env;
}

async function runCli(bin: string, args: string[], stdin?: string) {
	const cwd = await mkdtemp(join(tmpdir(), "pulsar-hosted-"));
	try {
		return await exec(bin, args, {
			cwd,
			env: await cliEnvironment(),
			timeoutMs: stdin === undefined ? TIMEOUT : 30_000,
			maxBuffer: MAX_BODY,
			...(stdin === undefined ? {} : { stdin }),
		});
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
}

class HostedHttpError extends Error {
	readonly provider: HostedProvider;
	readonly status: number;

	constructor(provider: HostedProvider, status: number) {
		super(`${provider} request failed`);
		this.provider = provider;
		this.status = status;
	}
}

const HTTP_REJECTION_CODES = new Set([400, 401, 403, 404, 409, 422, 429]);

async function readJsonApi(
	provider: HostedProvider,
	url: string,
	{
		headers,
		body,
		signal = AbortSignal.timeout(TIMEOUT),
	}: {
		headers: Record<string, string>;
		body?: object;
		signal?: AbortSignal;
	},
): Promise<unknown> {
	const response = await fetch(url, {
		headers: {
			...headers,
			...(body ? { "Content-Type": "application/json" } : {}),
		},
		...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
		signal,
		redirect: "error",
	});
	if (!response.ok) {
		await response.body?.cancel();
		throw new HostedHttpError(provider, response.status);
	}
	if (!response.body) return {};
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let bytes = 0;
	let text = "";
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			bytes += value.byteLength;
			if (bytes > MAX_BODY)
				throw new Error(`${provider} response exceeded limit`);
			text += decoder.decode(value, { stream: true });
		}
		const full = text + decoder.decode();
		return full.trim() ? JSON.parse(full) : {};
	} finally {
		await reader.cancel();
	}
}

function readCursor(
	path: string,
	key: string,
	body?: object,
	signal?: AbortSignal,
): Promise<unknown> {
	return readJsonApi("cursor", `https://api.cursor.com/v1/agents${path}`, {
		headers: { Authorization: `Bearer ${key}` },
		...(body ? { body } : {}),
		...(signal ? { signal } : {}),
	});
}

function rejectionReceipt(error: unknown): HostedWriteReceipt | null {
	if (
		error instanceof HostedHttpError &&
		HTTP_REJECTION_CODES.has(error.status)
	)
		return { state: "rejected", status: error.status };
	return null;
}

function parseTimestamp(updated: unknown): number | null {
	if (typeof updated === "number" && Number.isFinite(updated) && updated >= 0) {
		const ms = updated < 1e12 ? updated * 1000 : updated;
		return Math.trunc(ms);
	}
	if (typeof updated === "string") {
		const timestamp = Date.parse(updated);
		return Number.isFinite(timestamp) && timestamp >= 0 ? timestamp : null;
	}
	return null;
}

function claudeManagedHeaders(key: string): Record<string, string> {
	return {
		"x-api-key": key,
		"anthropic-version": "2023-06-01",
		"anthropic-beta": "managed-agents-2026-04-01",
	};
}

function cursorRepository(value: unknown): string | null {
	if (typeof value !== "string") return null;
	return (
		/^(?:https:\/\/)?github\.com\/([\w.-]+\/[\w.-]+)\/?$/i.exec(value)?.[1] ??
		null
	);
}

function cursorRepositories(entries: unknown, field: string): string | null {
	if (!Array.isArray(entries)) return null;
	const names = new Set<string>();
	for (const entry of entries) {
		const name = cursorRepository(object(entry)?.[field]);
		if (name) names.add(name);
	}
	return str([...names].join(", "));
}

const CURSOR_TERMINAL = new Set(["FINISHED", "ERROR", "CANCELLED", "EXPIRED"]);
const CURSOR_RUN_STATUSES = new Set([
	"CREATING",
	"RUNNING",
	"WAITING_FOR_BACKGROUND_WORK",
	...CURSOR_TERMINAL,
]);

async function cursorWithLatestRun(
	task: HostedTask,
	agent: Data,
	key: string,
	signal: AbortSignal,
) {
	if (agent.status !== "ACTIVE" || signal.aborted) return task;
	const runId = hostedId.safeParse(agent.latestRunId);
	if (!runId.success) return task;
	try {
		const run = object(
			await readCursor(
				`/${encodeURIComponent(task.id)}/runs/${encodeURIComponent(runId.data)}`,
				key,
				undefined,
				signal,
			),
		);
		if (run?.id !== runId.data || run.agentId !== task.id) return task;
		const updatedAt =
			typeof run.updatedAt === "string" ? Date.parse(run.updatedAt) : NaN;
		const status =
			typeof run.status === "string" && CURSOR_RUN_STATUSES.has(run.status)
				? run.status
				: task.status;
		return {
			...task,
			status,
			canFollowUp: !agent.parentAgentId && CURSOR_TERMINAL.has(status),
			updatedAt: updatedAt >= 0 ? updatedAt : task.updatedAt,
			context:
				task.context ??
				cursorRepositories(object(run.git)?.branches, "repoUrl"),
		};
	} catch {
		return task;
	}
}

type WriteFor<P extends HostedProvider> = Extract<HostedWrite, { provider: P }>;
interface TaskNormalization {
	updatedAt: string;
	normalize(row: Data, id: string): Omit<HostedTask, "id" | "updatedAt">;
}

interface ProviderDefinition<P extends HostedProvider>
	extends TaskNormalization {
	credential(): string | null | Promise<string | null>;
	list(credential: string, cursor?: string): Promise<unknown>;
	listItems(value: unknown): unknown;
	nextCursor?(value: unknown): unknown;
	view(
		this: TaskNormalization,
		credential: string,
		id: string,
	): Promise<HostedTask | string | null>;
	write(
		credential: string,
		write: WriteFor<P>,
	): Promise<HostedWriteReceipt | null>;
}

type Registration = ProviderDefinition<HostedProvider>;

function matchesProvider<P extends HostedProvider>(
	write: HostedWrite,
	provider: P,
): write is WriteFor<P> {
	return write.provider === provider;
}

function register<P extends HostedProvider>(
	provider: P,
	definition: ProviderDefinition<P>,
): Registration {
	return {
		...definition,
		async write(credential, write) {
			if (!matchesProvider(write, provider))
				throw new Error("wrong hosted provider");
			return definition.write(credential, write);
		},
	};
}

async function cliOutput(bin: string, args: string[]): Promise<string> {
	const result = await runCli(bin, args);
	if (!result.ok) throw new Error("Hosted command failed");
	return result.stdout;
}

function codexUrl(value: unknown) {
	const url = safeUrl(value, "chatgpt.com", "/codex/");
	if (
		!url ||
		!/^https:\/\/chatgpt\.com\/codex\/(?:cloud\/)?tasks\/[\w.:-]+$/.test(url)
	)
		return undefined;
	return url.replace("/codex/tasks/", "/codex/cloud/tasks/");
}

const providers = {
	copilot: register("copilot", {
		credential: () => which("gh"),
		async list(bin) {
			return JSON.parse(
				await cliOutput(bin, [
					"agent-task",
					"list",
					"-L",
					"20",
					"--json",
					FIELDS,
				]),
			);
		},
		listItems: (value) => value,
		updatedAt: "updatedAt",
		normalize(row, id) {
			const pr = safeUrl(row.pullRequestUrl, "github.com", "/");
			return {
				title: str(row.name) ?? id,
				status: str(row.state, 80) ?? "Unknown",
				context: str(row.repository),
				url:
					pr && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.test(pr)
						? `${pr}/agent-sessions/${encodeURIComponent(id)}`
						: null,
			};
		},
		async view(bin, id) {
			const output = await cliOutput(bin, [
				"agent-task",
				"view",
				id,
				"--json",
				FIELDS,
			]);
			return normalize(this, JSON.parse(output));
		},
		async write(bin, write) {
			const args = [
				"agent-task",
				"create",
				"-R",
				`github.com/${write.repo}`,
				"-F",
				"-",
				...(write.ref ? ["--base", write.ref] : []),
			];
			const result = await runCli(bin, args, write.prompt);
			if (!result.ok) return null;
			for (const line of result.stdout.trim().split("\n")) {
				const url = safeUrl(line, "github.com", "/");
				const id = url?.split("/").at(-1);
				if (
					url &&
					id &&
					hostedId.safeParse(id).success &&
					new URL(url).pathname
						.toLowerCase()
						.startsWith(`/${write.repo.toLowerCase()}/pull/`) &&
					/\/pull\/\d+\/agent-sessions\/[^/]+$/.test(url)
				)
					return { state: "accepted", id, url };
			}
			const job = /^job ([\w-]+) queued\./m.exec(result.stdout);
			return job ? { state: "accepted", id: null } : null;
		},
	}),
	codex: register("codex", {
		credential: () => which("codex"),
		async list(bin, cursor) {
			return JSON.parse(
				await cliOutput(bin, [
					"cloud",
					"list",
					"--limit",
					"20",
					"--json",
					...(cursor ? [`--cursor=${cursor}`] : []),
				]),
			);
		},
		listItems: (value) => object(value)?.tasks,
		nextCursor: (value) => object(value)?.cursor,
		updatedAt: "updated_at",
		normalize(row, id) {
			return {
				title: str(row.title) ?? id,
				status: str(row.status, 80) ?? "Unknown",
				context: str(row.environment_label),
				url: codexUrl(row.url) ?? null,
			};
		},
		async view(bin, id) {
			return (await cliOutput(bin, ["cloud", "status", id])).trim();
		},
		async write(bin, write) {
			const result = await runCli(
				bin,
				[
					"cloud",
					"exec",
					"--env",
					write.environment,
					"--branch",
					write.ref,
					"-",
				],
				write.prompt,
			);
			if (!result.ok) return null;
			const url = codexUrl(result.stdout.trim());
			const id = url?.split("/").at(-1);
			return url && id && hostedId.safeParse(id).success
				? { state: "accepted", id, url }
				: null;
		},
	}),
	cursor: register("cursor", {
		credential: () => process.env.CURSOR_API_KEY ?? null,
		list: (key, cursor) =>
			readCursor(
				`?${new URLSearchParams({ limit: "20", ...defined({ cursor }) })}`,
				key,
			),
		listItems: (value) => object(value)?.items,
		nextCursor: (value) => object(value)?.nextCursor,
		updatedAt: "updatedAt",
		normalize(row, id) {
			const url = safeUrl(row.url, "cursor.com", "/agents/");
			return {
				title: str(row.name) ?? id,
				status:
					row.status === "ACTIVE"
						? row.latestRunId == null
							? "No run yet"
							: "Run status unavailable"
						: (str(row.status, 80) ?? "Unknown"),
				context: cursorRepositories(row.repos, "url"),
				url:
					url === `https://cursor.com/agents/${encodeURIComponent(id)}`
						? url
						: null,
			};
		},
		async view(key, id) {
			const signal = AbortSignal.timeout(TIMEOUT);
			const row = object(
				await readCursor(`/${encodeURIComponent(id)}`, key, undefined, signal),
			);
			if (row?.id !== id) return null;
			const task = normalize(this, row);
			return task && cursorWithLatestRun(task, row, key, signal);
		},
		async write(key, write) {
			const prompt = { text: write.prompt };
			let value: unknown;
			try {
				value =
					write.action === "create"
						? await readCursor("", key, {
								prompt,
								repos: [
									{
										url: `https://github.com/${write.repo}`,
										startingRef: write.ref,
									},
								],
								autoCreatePR: false,
							})
						: await readCursor(`/${encodeURIComponent(write.id)}/runs`, key, {
								prompt,
							});
			} catch (error) {
				const rejected = rejectionReceipt(error);
				if (rejected) return rejected;
				throw error;
			}
			const response = object(value);
			const agent = object(response?.agent);
			const run = object(response?.run);
			const id = hostedId.safeParse(
				write.action === "create" ? agent?.id : write.id,
			);
			const runId = hostedId.safeParse(run?.id);
			const url = safeUrl(agent?.url, "cursor.com", "/agents/");
			return id.success && runId.success && run?.agentId === id.data
				? {
						state: "accepted",
						id: id.data,
						runId: runId.data,
						...defined({ url: url ?? undefined }),
					}
				: null;
		},
	}),
	"claude-managed": register("claude-managed", {
		credential() {
			return (
				process.env.ANTHROPIC_MANAGED_AGENTS_API_KEY?.trim() ||
				(process.env.PULSAR_CLAUDE_MANAGED === "1"
					? process.env.ANTHROPIC_API_KEY?.trim()
					: null) ||
				null
			);
		},
		list(key, cursor) {
			const query = new URLSearchParams({
				limit: "20",
				...defined({ page: cursor }),
			});
			return readJsonApi(
				"claude-managed",
				`https://api.anthropic.com/v1/sessions?${query}`,
				{ headers: claudeManagedHeaders(key) },
			);
		},
		listItems: (value) => object(value)?.data,
		nextCursor: (value) => object(value)?.next_page,
		updatedAt: "updated_at",
		normalize(row, id) {
			const agentId =
				typeof row.agent === "string" ? row.agent : object(row.agent)?.id;
			return {
				title: str(row.title) ?? id,
				status: str(row.status, 80) ?? "Unknown",
				context: str(agentId) ?? str(row.environment_id),
				url: null,
			};
		},
		async view(key, id) {
			const row = object(
				await readJsonApi(
					"claude-managed",
					`https://api.anthropic.com/v1/sessions/${encodeURIComponent(id)}`,
					{ headers: claudeManagedHeaders(key) },
				),
			);
			if (row?.id !== id) return null;
			const task = normalize(this, row);
			if (!task) return null;
			return {
				...task,
				canFollowUp: row.status === "idle" || row.status === "running",
			};
		},
		async write(key, write) {
			try {
				if (write.action === "follow-up") {
					await readJsonApi(
						"claude-managed",
						`https://api.anthropic.com/v1/sessions/${encodeURIComponent(write.id)}/events`,
						{
							headers: claudeManagedHeaders(key),
							body: {
								events: [
									{
										type: "user.message",
										content: [{ type: "text", text: write.prompt }],
									},
								],
							},
						},
					);
					return { state: "accepted", id: write.id };
				}
				const value = object(
					await readJsonApi(
						"claude-managed",
						"https://api.anthropic.com/v1/sessions",
						{
							headers: claudeManagedHeaders(key),
							body: {
								agent: write.agent,
								environment_id: write.environment,
								initial_events: [
									{
										type: "user.message",
										content: [{ type: "text", text: write.prompt }],
									},
								],
							},
						},
					),
				);
				const id = hostedId.safeParse(value?.id);
				return id.success ? { state: "accepted", id: id.data } : null;
			} catch (error) {
				const rejected = rejectionReceipt(error);
				if (rejected) return rejected;
				throw error;
			}
		},
	}),
} satisfies Record<HostedProvider, Registration>;

function normalize(
	registration: TaskNormalization,
	value: unknown,
): HostedTask | null {
	const row = object(value);
	const id = hostedId.safeParse(row?.id);
	if (!row || !id.success) return null;
	return {
		id: id.data,
		updatedAt: parseTimestamp(row[registration.updatedAt]),
		...registration.normalize(row, id.data),
	};
}

export function decodeHosted(
	provider: HostedProvider,
	value: unknown,
): HostedTask[] | null {
	const registration = providers[provider];
	const rows = registration.listItems(value);
	if (!Array.isArray(rows)) return null;
	const tasks: HostedTask[] = [];
	for (const row of rows.slice(0, 30)) {
		const task = normalize(registration, row);
		if (!task) return null;
		tasks.push(task);
	}
	return tasks;
}

export async function readHosted(
	provider: HostedProvider,
	cursor?: string,
): Promise<HostedPage> {
	const registration = providers[provider];
	const credential = await registration.credential();
	if (!credential) return { state: "unavailable", detail: "not-configured" };
	try {
		const raw = await registration.list(credential, cursor);
		const tasks = decodeHosted(provider, raw);
		if (tasks) {
			const next = hostedCursor.safeParse(registration.nextCursor?.(raw));
			return {
				state: "ready",
				tasks,
				...defined({
					nextCursor:
						next.success && next.data !== cursor ? next.data : undefined,
				}),
			};
		}
	} catch {}
	return { state: "unavailable", detail: "read-failed" };
}

export async function viewHosted(
	provider: HostedProvider,
	id: string,
): Promise<HostedTask | string | null> {
	if (!hostedId.safeParse(id).success) return null;
	try {
		const registration = providers[provider];
		const credential = await registration.credential();
		return credential ? await registration.view(credential, id) : null;
	} catch {
		return null;
	}
}

export async function hostedWriter(provider: HostedProvider) {
	const registration = providers[provider];
	const credential = await registration.credential();
	return credential
		? (write: HostedWrite) => registration.write(credential, write)
		: null;
}
