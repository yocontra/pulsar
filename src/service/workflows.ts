import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	chmod,
	mkdir,
	readdir,
	readFile,
	realpath,
	rename,
	stat,
	unlink,
	writeFile,
} from "node:fs/promises";
import { join, sep } from "node:path";
import { SLUG_RE } from "../address.ts";
import type { WorkflowInfo, WorkflowRunInfo } from "../http/wire.ts";
import { workflowsDir } from "../paths.ts";
import { RpcError } from "../rpc.ts";
import type { Store } from "../store.ts";

/**
 * Durable user-owned workflow scripts living outside project repositories in
 * `<stateDir()>/workflows/` (typically `~/.local/state/pulsar/workflows/`).
 * All FS and subprocess calls are strictly async to honor `sync-guard.test.ts`.
 */

const EXTS = [".ts", ".mts", ".js", ".mjs"] as const;
const MAX_OUTPUT_BYTES = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 120_000;

export class WorkflowsService {
	private readonly store: Store;
	private readonly now: () => number;

	constructor(opts: { store: Store; now?: () => number }) {
		this.store = opts.store;
		this.now = opts.now ?? Date.now;
	}

	async list(): Promise<WorkflowInfo[]> {
		const dir = workflowsDir();
		let names: string[];
		try {
			names = await readdir(dir);
		} catch {
			return [];
		}
		const out: WorkflowInfo[] = [];
		for (const entry of names.sort()) {
			const ext = EXTS.find((e) => entry.endsWith(e));
			if (!ext) continue;
			const slug = entry.slice(0, -ext.length);
			if (!SLUG_RE.test(slug)) continue;
			const full = join(dir, entry);
			try {
				const st = await stat(full);
				if (!st.isFile()) continue;
				const src = await readFile(full, "utf8");
				const descMatch = /@description\s+([^\r\n*]+)/.exec(src.slice(0, 2000));
				out.push({
					name: slug,
					path: full,
					description: descMatch ? descMatch[1]!.trim() : null,
					size: st.size,
					updatedAt: Math.round(st.mtimeMs),
				});
			} catch {}
		}
		return out;
	}

	async save(name: string, code: string): Promise<WorkflowInfo> {
		const clean = name.trim().toLowerCase();
		if (!SLUG_RE.test(clean)) {
			throw new RpcError(
				"bad_request",
				`Invalid workflow name "${name}": use lowercase letters, digits, hyphens, or underscores.`,
			);
		}
		if (!code.trim()) {
			throw new RpcError(
				"bad_request",
				"Workflow script body cannot be empty.",
			);
		}
		const dir = workflowsDir();
		await mkdir(dir, { recursive: true, mode: 0o700 });
		const target = join(dir, `${clean}.ts`);
		const tmp = join(dir, `.${clean}-${randomUUID()}.tmp`);
		try {
			await writeFile(tmp, code, { encoding: "utf8", mode: 0o600 });
			await chmod(tmp, 0o600).catch(() => {});
			await rename(tmp, target);
		} catch (e) {
			await unlink(tmp).catch(() => {});
			throw e;
		}
		const items = await this.list();
		return (
			items.find((w) => w.name === clean) ?? {
				name: clean,
				path: target,
				description: null,
				size: Buffer.byteLength(code, "utf8"),
				updatedAt: this.now(),
			}
		);
	}

	async run(
		name: string,
		args: Record<string, unknown> = {},
		opts: { triggeredBy?: string | null; timeoutMs?: number } = {},
	): Promise<WorkflowRunInfo> {
		const clean = name.trim().toLowerCase();
		if (!SLUG_RE.test(clean)) {
			throw new RpcError("bad_request", `Invalid workflow name "${name}".`);
		}
		const dir = workflowsDir();
		const realDir = await realpath(dir).catch(() => null);
		if (!realDir) {
			throw new RpcError("not_found", `Workflow "${clean}" not found.`);
		}
		let scriptPath: string | null = null;
		for (const ext of EXTS) {
			const candidate = join(dir, `${clean}${ext}`);
			try {
				const resolved = await realpath(candidate);
				if (resolved === realDir || resolved.startsWith(`${realDir}${sep}`)) {
					const st = await stat(resolved);
					if (st.isFile()) {
						scriptPath = resolved;
						break;
					}
				}
			} catch {}
		}
		if (!scriptPath) {
			throw new RpcError("not_found", `Workflow "${clean}" not found.`);
		}

		const id = `wf_${randomUUID().slice(0, 12)}`;
		const startedAt = this.now();
		this.store.recordWorkflowRun({
			id,
			name: clean,
			args,
			status: "running",
			exitCode: null,
			stdout: "",
			stderr: "",
			startedAt,
			finishedAt: null,
			triggeredBy: opts.triggeredBy ?? null,
		});

		const timeoutMs = Math.min(
			Math.max(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, 1000),
			600_000,
		);
		const runner = process.execPath;
		const cmdArgs = runner.endsWith("bun") ? ["run", scriptPath] : [scriptPath];

		return await new Promise<WorkflowRunInfo>((resolve) => {
			let stdout = "";
			let stderr = "";
			let timedOut = false;
			let settled = false;

			const child = spawn(runner, cmdArgs, {
				cwd: dir,
				env: {
					...process.env,
					PULSAR_WORKFLOW_NAME: clean,
					PULSAR_WORKFLOW_RUN_ID: id,
					PULSAR_WORKFLOW_ARGS: JSON.stringify(args),
				},
				stdio: ["ignore", "pipe", "pipe"],
			});

			const append = (cur: string, chunk: Buffer) => {
				if (cur.length >= MAX_OUTPUT_BYTES) return cur;
				return (cur + chunk.toString("utf8")).slice(0, MAX_OUTPUT_BYTES);
			};
			child.stdout.on("data", (d: Buffer) => {
				stdout = append(stdout, d);
			});
			child.stderr.on("data", (d: Buffer) => {
				stderr = append(stderr, d);
			});

			const timer = setTimeout(() => {
				timedOut = true;
				child.kill("SIGKILL");
			}, timeoutMs);
			timer.unref?.();

			const finish = (
				status: WorkflowRunInfo["status"],
				exitCode: number | null,
			) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				const updated = this.store.updateWorkflowRun(id, {
					status,
					exitCode,
					stdout,
					stderr,
					finishedAt: this.now(),
				});
				resolve(
					updated ?? {
						id,
						name: clean,
						args,
						status,
						exitCode,
						stdout,
						stderr,
						startedAt,
						finishedAt: this.now(),
						triggeredBy: opts.triggeredBy ?? null,
					},
				);
			};

			child.on("error", (err) => {
				stderr = append(stderr, Buffer.from(err.message));
				finish("error", null);
			});
			child.on("close", (code) => {
				finish(
					timedOut ? "timeout" : code === 0 ? "ok" : "error",
					code ?? null,
				);
			});
		});
	}

	runs(name?: string, limit = 25): WorkflowRunInfo[] {
		return this.store.listWorkflowRuns(name?.trim().toLowerCase(), limit);
	}
}
