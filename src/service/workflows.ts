import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { join, sep } from "node:path";
import { SLUG_RE } from "../address.ts";
import type { WorkflowInfo, WorkflowRunInfo } from "../http/wire.ts";
import { workflowsDir } from "../paths.ts";
import { fail } from "../rpc.ts";
import type { Store } from "../store.ts";
import { writeFileAtomic } from "../util.ts";
import { KILL_GRACE_MS, killGroup, OWN_GROUP } from "./process-group.ts";

const EXTS = [".ts", ".mts", ".js", ".mjs"] as const;
const MAX_OUTPUT_BYTES = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 120_000;
const STOPPED_DETAIL = "Pulsar stopped before this run ended.";

export class WorkflowsService {
	private readonly store: Store;
	private readonly now: () => number;
	private readonly active = new Set<() => void>();
	private stopped = false;

	constructor(opts: { store: Store; now?: () => number }) {
		this.store = opts.store;
		this.now = opts.now ?? Date.now;
	}

	/** Closes the runs that a crash left open. */
	start(): void {
		this.store.closeOpenWorkflowRuns(STOPPED_DETAIL, this.now());
	}

	stop(): void {
		this.stopped = true;
		for (const end of [...this.active]) end();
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
			fail(
				"bad_request",
				`Invalid workflow name "${name}": use lowercase letters, digits, hyphens, or underscores.`,
			);
		}
		if (!code.trim())
			fail("bad_request", "Workflow script body cannot be empty.");
		const dir = workflowsDir();
		const target = join(dir, `${clean}.ts`);
		await writeFileAtomic(target, code, { mode: 0o600, dirMode: 0o700 });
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
		if (!SLUG_RE.test(clean))
			fail("bad_request", `Invalid workflow name "${name}".`);
		const dir = workflowsDir();
		const realDir = await realpath(dir).catch(() => null);
		if (!realDir) fail("not_found", `Workflow "${clean}" not found.`);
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
		if (!scriptPath) fail("not_found", `Workflow "${clean}" not found.`);
		if (this.stopped) fail("gone", "Pulsar is stopping.");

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
				detached: OWN_GROUP,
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
				killGroup(child, "SIGKILL");
				// A subprocess outside the group can hold the pipes, and then
				// `close` does not come.
				setTimeout(() => finish("timeout", null), KILL_GRACE_MS).unref?.();
			}, timeoutMs);
			timer.unref?.();

			const finish = (
				status: WorkflowRunInfo["status"],
				exitCode: number | null,
			) => {
				if (settled) return;
				settled = true;
				this.active.delete(end);
				clearTimeout(timer);
				if (timedOut) {
					child.stdout.destroy();
					child.stderr.destroy();
				}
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

			const end = () => {
				killGroup(child, "SIGKILL");
				stderr = append(stderr, Buffer.from(STOPPED_DETAIL));
				finish("error", null);
			};
			this.active.add(end);

			child.on("error", (err) => {
				stderr = append(stderr, Buffer.from(err.message));
				finish("error", null);
			});
			child.on("exit", (code) => {
				if (timedOut) finish("timeout", code ?? null);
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
