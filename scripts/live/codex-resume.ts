import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { codex } from "../../src/harnesses/codex.ts";
import { steeringFixture } from "./codex-acp-steering.ts";

const exec = promisify(execFile);
const root = await mkdtemp(join(tmpdir(), "pulsar-codex-resume-"));
const [cwd, home] = [join(root, "work"), join(root, "home")];
const codexHome = join(home, ".codex");
let host:
	| Awaited<ReturnType<typeof import("./resume-host.ts").resumeHost>>
	| undefined;
const env = {
	HOME: home,
	CODEX_HOME: codexHome,
	PATH: process.env.PATH,
	TERM: "xterm-256color",
	SHELL: "/bin/sh",
	TMUX_TMPDIR: root,
};

async function run(cmd: string, args: string[]) {
	const result = exec(cmd, args, {
		env,
		cwd,
		timeout: 45_000,
		maxBuffer: 4 * 1024 * 1024,
	});
	result.child.stdin?.end();
	return (await result).stdout;
}

const [first, decoy, followup, reply, resumedReply] = [
	"PULSAR_SELECTED_CONVERSATION",
	"PULSAR_OTHER_CONVERSATION",
	"PULSAR_CONTINUATION",
	"PULSAR_MODEL_ANSWER",
	"PULSAR_CONFIRMED_RESUME",
];
const requests: {
	selected: boolean;
	other: boolean;
	previousReply: boolean;
	followup: boolean;
}[] = [];
let count = 0;
const NativeResponse = globalThis.Response;
const steering = steeringFixture();
const server = Bun.serve({
	idleTimeout: 60,
	hostname: "127.0.0.1",
	port: 0,
	async fetch(req) {
		if (
			req.method !== "POST" ||
			!new URL(req.url).pathname.endsWith("/responses")
		)
			return new NativeResponse(null, { status: 404 });
		const turns = JSON.stringify(
			((await req.json()) as { input: unknown }).input,
		);
		const ev = {
			selected: turns.includes(first),
			other: turns.includes(decoy),
			previousReply: turns.includes(reply),
			followup: turns.includes(followup),
		};
		requests.push(ev);
		const id = `resp_${++count}`;
		const item = (await steering.intercept(turns)) ?? {
			type: "message",
			id: `msg_${count}`,
			role: "assistant",
			status: "completed",
			content: [
				{
					type: "output_text",
					text:
						ev.followup && ev.selected && ev.previousReply && !ev.other
							? resumedReply
							: reply,
					annotations: [],
				},
			],
		};
		const events = [
			{ type: "response.created", response: { id } },
			{ type: "response.output_item.done", item },
			{
				type: "response.completed",
				response: {
					id,
					status: "completed",
					output: [item],
					usage: { input_tokens: 8, output_tokens: 3, total_tokens: 11 },
				},
			},
		];
		return new NativeResponse(
			events
				.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
				.join(""),
			{
				headers: { "Content-Type": "text/event-stream" },
			},
		);
	},
});

async function qualify() {
	await mkdir(codexHome, { recursive: true });
	await mkdir(cwd);
	await run("git", ["init", "-q"]);
	await writeFile(
		join(codexHome, "config.toml"),
		`model_provider = "fixture"\nmodel = "gpt-5.5"\n[model_providers.fixture]\nname = "Local fixture"\nbase_url = "http://127.0.0.1:${server.port}/v1"\nwire_api = "responses"\nrequires_openai_auth = false\n[projects.${JSON.stringify(cwd)}]\ntrust_level = "trusted"\n[analytics]\nenabled = false\n`,
	);
	Object.assign(process.env, env, {
		PULSAR_HOME: join(root, "state"),
		PULSAR_NO_SCAN: "1",
		PULSAR_NO_SEARCH: "1",
		PULSAR_NO_MESH: "1",
	});
	await mkdir(process.env.PULSAR_HOME!);
	if (process.argv.includes("--acp")) {
		host = await (await import("./resume-host.ts")).resumeHost(root);
		const { checkCodexAcp } = await import("./codex-acp.ts");
		await checkCodexAcp(
			host.service,
			cwd,
			`http://127.0.0.1:${server.port}/v1`,
			{ first, reply, followup, resumedReply },
			steering,
		);
		return;
	}
	const start = async (prompt: string) => {
		const output = await run("codex", [
			"exec",
			"--json",
			"--sandbox",
			"read-only",
			prompt,
		]);
		const id = output
			.trim()
			.split("\n")
			.map((s) => JSON.parse(s))
			.find((e) => e.type === "thread.started")?.thread_id;
		if (typeof id !== "string" || !output.includes(reply))
			throw new Error("Codex did not save the fixture turn");
		return id;
	};
	const selected = await start(first);
	if ((await start(decoy)) === selected)
		throw new Error("Codex reused a thread ID");
	await writeFile(
		join(home, ".profile"),
		`export PATH='${(env.PATH ?? "").replaceAll("'", "'\\''")}'\n`,
	);
	if ((await codex.readSession?.(selected))?.cwd !== cwd)
		throw new Error(
			"Pulsar did not find the selected session in its original workspace",
		);
	host = await (await import("./resume-host.ts")).resumeHost(root);
	const launch = await host.launch("codex", cwd, selected);
	if (!launch.session) throw Error("Missing resume session name");
	const tmux = (...args: string[]) =>
		run("tmux", ["-L", "qualification", ...args]);
	const pane = `${launch.session}:`;
	let screen = "";
	let lastPickerInput = 0;
	for (const deadline = Date.now() + 30_000; Date.now() < deadline; ) {
		screen = await tmux("capture-pane", "-pJ", "-S", "-1000", "-t", pane).catch(
			() => "",
		);
		if (screen.includes(first) && screen.includes(reply)) break;
		if (
			screen.includes("2. Use existing model") &&
			Date.now() - lastPickerInput >= 500
		) {
			if (/›\s+1\. Try new model/.test(screen))
				await tmux("send-keys", "-t", pane, "Down");
			else if (/›\s+2\. Use existing model/.test(screen))
				await tmux("send-keys", "-t", pane, "Enter");
			lastPickerInput = Date.now();
		}
		await delay(150);
	}
	if (
		!screen.includes(first) ||
		!screen.includes(reply) ||
		screen.includes(decoy)
	)
		throw new Error(
			`Resumed terminal did not show selected history: ${screen.slice(-2500)}`,
		);
	const readyBy = Date.now() + 46_000;
	let state = host.service.launches.get(launch.id);
	while (
		state &&
		state.step !== "done" &&
		state.step !== "failed" &&
		Date.now() < readyBy
	) {
		await delay(150);
		state = host.service.launches.get(launch.id);
	}
	if (state?.step !== "done" || state.agentId !== `codex:${selected}`)
		throw Error(
			`Pulsar did not confirm the resumed thread: ${JSON.stringify(state)}`,
		);
	await tmux("send-keys", "-t", pane, "-l", followup);
	for (
		const typedUntil = Date.now() + 5000;
		!(await tmux("capture-pane", "-p", "-t", pane)).includes(followup) &&
		Date.now() < typedUntil;
	)
		await delay(100);
	await tmux("send-keys", "-t", pane, "Enter");
	for (const until = Date.now() + 20_000; Date.now() < until; ) {
		screen = await tmux("capture-pane", "-pJ", "-t", pane);
		if (screen.includes(resumedReply)) break;
		await delay(150);
	}
	if (!screen.includes(resumedReply))
		throw new Error(
			`Incomplete continuation: ${JSON.stringify(requests)}\n${screen.trim().slice(-2200)}`,
		);
	console.log(
		"Codex reopened the selected thread and continued it with its own history.",
	);
}
try {
	await qualify();
} finally {
	await run("tmux", ["-L", "qualification", "kill-server"]).catch(() => {});
	await host?.close();
	steering.release();
	server.stop(true);
	await rm(root, { recursive: true, force: true });
}
