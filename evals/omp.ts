import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Daemon } from "../src/daemon.ts";
import { socketPathFor } from "../src/paths.ts";

export const DEEPSEEK_MODEL = "opencode-go/deepseek-v4.1-flash";
const REPO_ROOT = resolve(import.meta.dir, "..");
const EXTENSION_PATH = join(REPO_ROOT, "dist", "extension.js");

export interface ToolCallTrace {
	name: string;
	isError: boolean;
	argsPreview: string;
	resultPreview: string;
}

export interface OmpRunOptions {
	cwd: string;
	prompt: string;
	pulsarHome?: string;
	maxTimeSec?: number;
	model?: string;
	agentName?: string;
	env?: Record<string, string>;
}

export interface OmpRunResult {
	exitCode: number;
	wallTimeMs: number;
	turns: number;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	totalTokens: number;
	costUsd: number;
	toolCalls: number;
	pulsarToolCalls: number;
	finalText: string;
	stderr: string;
	trace: ToolCallTrace[];
}

export interface IsolatedPulsar {
	home: string;
	socket: string;
	daemon: Daemon;
	stop: () => Promise<void>;
}

/**
 * Starts a private temp Pulsar daemon with scanning and remote sync disabled.
 */
export async function startIsolatedPulsar(): Promise<IsolatedPulsar> {
	const home = mkdtempSync(join(tmpdir(), "pulsar-eval-home-"));
	const socket = socketPathFor(home);
	const daemon = new Daemon({
		socket,
		db: join(home, "pulsar.db"),
		scan: false,
		remote: { mode: "off" },
	});
	const started = await daemon.start();
	if (!started) {
		rmSync(home, { recursive: true, force: true });
		throw new Error("Isolated Pulsar daemon failed to start");
	}
	let stopped = false;
	const stop = async () => {
		if (stopped) return;
		stopped = true;
		try {
			await daemon.stop();
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	};
	return { home, socket, daemon, stop };
}

function num(v: unknown): number {
	return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

/**
 * Runs headless `omp` strictly using DeepSeek on all model roles.
 */
export async function runOmp(opts: OmpRunOptions): Promise<OmpRunResult> {
	const model = opts.model ?? DEEPSEEK_MODEL;
	if (!model.toLowerCase().includes("deepseek")) {
		throw new Error(`Refusing non-DeepSeek model "${model}" in eval runner.`);
	}
	const args = [
		"omp",
		`--model=${model}`,
		`--smol=${model}`,
		`--slow=${model}`,
		`--plan=${model}`,
		"--no-session",
		"--no-lsp",
		"--no-title",
		"--no-rules",
		"--no-context-files",
		"--no-extensions",
		"--no-skills",
		"--no-pty",
		"--thinking=low",
		"--only-mcp=none",
		"--approval-mode=yolo",
		"--mode=json",
		`--max-time=${opts.maxTimeSec ?? 240}`,
	];
	if (opts.pulsarHome) {
		args.push("-e", EXTENSION_PATH);
	}
	args.push("-p", opts.prompt);

	const env: Record<string, string | undefined> = {
		...process.env,
		...opts.env,
	};
	if (opts.pulsarHome) {
		env.PULSAR_HOME = opts.pulsarHome;
		env.PULSAR_AGENT_NAME = opts.agentName;
	} else {
		delete env.PULSAR_HOME;
		delete env.PULSAR_SOCKET;
	}

	const start = performance.now();
	const proc = Bun.spawn(args, {
		cwd: opts.cwd,
		env,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	const wallTimeMs = Math.round(performance.now() - start);
	const maxMs = (opts.maxTimeSec ?? 240) * 1000;
	if (exitCode !== 0 || wallTimeMs >= maxMs - 1000) {
		console.warn(
			`[omp warn] ${opts.agentName ?? "agent"} exit=${exitCode} wall=${(wallTimeMs / 1000).toFixed(1)}s`,
		);
	}

	let turns = 0;
	let inputTokens = 0;
	let outputTokens = 0;
	let cacheReadTokens = 0;
	let cacheWriteTokens = 0;
	let totalTokens = 0;
	let costUsd = 0;
	let finalText = "";
	const pendingArgs = new Map<string, string>();
	const trace: ToolCallTrace[] = [];

	for (const line of stdout.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed.startsWith("{")) continue;
		let ev: Record<string, unknown>;
		try {
			ev = JSON.parse(trimmed) as Record<string, unknown>;
		} catch {
			continue;
		}
		if (ev.type === "turn_end") {
			turns++;
			const msg = ev.message as Record<string, unknown> | undefined;
			const usage = msg?.usage as Record<string, unknown> | undefined;
			if (usage) {
				inputTokens += num(usage.input);
				outputTokens += num(usage.output);
				cacheReadTokens += num(usage.cacheRead);
				cacheWriteTokens += num(usage.cacheWrite);
				const tot = num(usage.totalTokens);
				totalTokens += tot || num(usage.input) + num(usage.output);
				const cost = usage.cost as Record<string, unknown> | undefined;
				costUsd += num(cost?.total);
			}
			const content = msg?.content as
				| Array<Record<string, unknown>>
				| undefined;
			if (Array.isArray(content)) {
				const texts = content
					.filter((c) => c.type === "text" && typeof c.text === "string")
					.map((c) => c.text as string);
				if (texts.length) finalText = texts.join("\n");
			}
		} else if (ev.type === "tool_execution_start") {
			const id = String(ev.toolCallId ?? "");
			pendingArgs.set(id, JSON.stringify(ev.args ?? {}).slice(0, 160));
		} else if (ev.type === "tool_execution_end") {
			const id = String(ev.toolCallId ?? "");
			const name = String(ev.toolName ?? "unknown");
			const result = ev.result as
				| { content?: Array<{ text?: string }> }
				| undefined;
			const text = result?.content?.map((c) => c.text ?? "").join(" ") ?? "";
			trace.push({
				name,
				isError: Boolean(ev.isError),
				argsPreview: pendingArgs.get(id) ?? "",
				resultPreview: text.slice(0, 200),
			});
		}
	}

	const pulsarToolCalls = trace.filter((t) =>
		t.name.startsWith("pulsar_"),
	).length;

	return {
		exitCode,
		wallTimeMs,
		turns,
		inputTokens,
		outputTokens,
		cacheReadTokens,
		cacheWriteTokens,
		totalTokens,
		costUsd,
		toolCalls: trace.length,
		pulsarToolCalls,
		finalText,
		stderr: stderr.slice(0, 1500),
		trace,
	};
}
