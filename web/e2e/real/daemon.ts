/** Real pulsar daemon for `@real`: dev HTTP + isolated temp HOME/PULSAR_HOME + fake socket agents. */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
	appendFileSync,
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import {
	createServer,
	type IncomingMessage,
	type ServerResponse,
} from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SAMPLE_PDF, SCREENSHOT } from "../../mock/images.ts";

const PORT = Number(process.env.PULSAR_REAL_PORT ?? 47392);
export const LOGIN = "you@example.com";
const FIXTURE = resolve(
	import.meta.dir,
	"../../../test/fixtures/transcripts/claude/session.jsonl",
);
const [SESSION, CWD] = ["0000aaaa-1111-4222-8333-444455556666", "/work/demo"];
const root = mkdtempSync(join(tmpdir(), "pulsar-real-e2e-"));
const home = join(root, "home");
process.env.HOME = home;
process.env.PULSAR_HOME = join(root, "state");
process.env.CLAUDE_CONFIG_DIR = join(home, ".claude");
delete process.env.XDG_STATE_HOME;
mkdirSync(process.env.PULSAR_HOME, { recursive: true });

const claudeProj = (cwd: string) =>
	join(home, ".claude", "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
const projectDir = claudeProj(CWD);
mkdirSync(projectDir, { recursive: true });
const transcript = join(projectDir, `${SESSION}.jsonl`);
copyFileSync(FIXTURE, transcript);
const subagents = join(projectDir, SESSION, "subagents");
mkdirSync(subagents, { recursive: true });
const subAt = new Date(Date.now() - 5 * 60_000).toISOString();
const subRec = (o: object) =>
	`${JSON.stringify({ isSidechain: true, agentId: "a0demo0subagent", timestamp: subAt, ...o })}\n`;
writeFileSync(
	join(subagents, "agent-a0demo0subagent.jsonl"),
	subRec({
		type: "user",
		uuid: "sub-u1",
		message: { role: "user", content: "List every caller of refresh()." },
	}) +
		subRec({
			type: "assistant",
			uuid: "sub-a1",
			message: {
				id: "msg_sub_1",
				role: "assistant",
				content: [{ type: "text", text: "Found 3 callers of refresh()." }],
			},
		}),
);
writeFileSync(
	join(subagents, "agent-a0demo0subagent.meta.json"),
	JSON.stringify({
		agentType: "Explore",
		description: "Find refresh callers",
		toolUseId: "toolu_demo_task",
		finished: true,
	}),
);

const { Daemon } = await import("../../../src/daemon.ts");
const { DaemonClient } = await import("../../../src/client.ts");
const { socketPath } = await import("../../../src/paths.ts");
const { PROTOCOL_VERSION } = await import("../../../src/types.ts");
const { HttpTransport } = await import("../../../src/transport/http.ts");
const { StaticIdentity } = await import("../../../src/http/identity.ts");
type Registration = import("../../../src/types.ts").Registration;
type DeliveredMessage = import("../../../src/types.ts").DeliveredMessage;

const daemon = new Daemon({
	scan: false,
	machine: "studio",
	remote: { mode: "dev", login: LOGIN, port: PORT },
	presence: { native: null },
});
if (!(await daemon.start())) throw new Error("daemon did not start");

const teammate = new HttpTransport(daemon.service, {
	owner: LOGIN,
	hosts: ["127.0.0.1"],
	port: 0,
	identity: {
		identify: async () => ({
			login: "teammate@example.com",
			node: "teammate-phone",
			nodeId: "teammate-device",
			sharedOperator: "team/test-user",
		}),
	},
});
await teammate.listen();

async function agent(reg: Partial<Registration> & { name: string }) {
	const client = new DaemonClient();
	await client.connect(false);
	const [project, harness] = [reg.project ?? "demo", reg.harness ?? "pi"];
	const r = await client.call<{ agent: { id: string } }>("hello", {
		protocol: PROTOCOL_VERSION,
		registration: {
			harness,
			sessionId: `${reg.name}-session`,
			pid: null,
			cwd: `/work/${project}`,
			project,
			branch: "main",
			tags: [`harness:${harness}`, `project:${project}`, "branch:main"],
			role: "mcp",
			...reg,
		} satisfies Registration,
	});
	return { client, id: r.agent.id };
}

const fixer = await agent({
	name: "fixer",
	harness: "claude",
	sessionId: SESSION,
	cwd: CWD,
	model: "claude-fable-5-2",
});
const reviewer = await agent({
	name: "reviewer",
	role: "extension",
	capabilities: ["steer"],
});
const pushTexts = new Map<string, string>();
const pushBodies: string[] = [];
reviewer.client.on("push", (d) => {
	const { message, text } = d as { message: DeliveredMessage; text: string };
	pushTexts.set(message.id, text);
	pushBodies.push(message.body);
	void reviewer.client.call("reply", {
		messageId: message.id,
		body: `reviewer got: ${message.body}`,
	});
});
let reviewerBusy = true;
await reviewer.client.call("set_status", { status: "busy" });
reviewer.client.on("interrupt", (d) => {
	const { requestId } = d as { requestId: string };
	const result = reviewerBusy ? "interrupted" : "not-running";
	reviewerBusy = false;
	void reviewer.client.call("interrupt_result", { requestId, result });
	void reviewer.client.call("set_status", { status: "idle" });
});

const repo = join(root, "repo");
mkdirSync(join(repo, "src"), { recursive: true });
const git = (...args: string[]) =>
	execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
		cwd: repo,
		env: {
			...process.env,
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_AUTHOR_NAME: "e2e",
			GIT_AUTHOR_EMAIL: "e2e@example.com",
			GIT_COMMITTER_NAME: "e2e",
			GIT_COMMITTER_EMAIL: "e2e@example.com",
		},
	});
git("init", "-q", "-b", "main");
writeFileSync(join(repo, "src", "lock.ts"), "export const locked = false;\n");
writeFileSync(join(repo, "README.md"), "# demo\n");
git("add", "-A");
git("commit", "-q", "-m", "init");
git("checkout", "-q", "-b", "fix-lock");
writeFileSync(join(repo, "src", "lock.ts"), "export const locked = true;\n");
writeFileSync(join(repo, "NOTES.md"), "- lock first\n");
const differ = await agent({ name: "differ", cwd: repo, branch: "fix-lock" });

const others = await Promise.all([
	agent({ name: "docs-writer" }),
	agent({ name: "api-1", project: "api" }),
	agent({ name: "api-2", project: "api" }),
	agent({ name: "api-3", project: "api", harness: "codex" }),
]);
const bigLog = process.env.PULSAR_REAL_BIG_TRANSCRIPT;
const bigchat = bigLog
	? await (() => {
			const [session, cwd] = [
				"0000bbbb-1111-4222-8333-444455556666",
				"/work/big",
			];
			const dir = claudeProj(cwd);
			mkdirSync(dir, { recursive: true });
			copyFileSync(bigLog, join(dir, `${session}.jsonl`));
			return agent({
				name: "bigchat",
				harness: "claude",
				sessionId: session,
				cwd,
				project: "big",
			});
		})()
	: null;
await fixer.client.call("set_status", { status: "busy" });
await fixer.client.call("set_identity", {
	activity: "fixing the refresh race",
});
if (bigchat)
	daemon.service.registry.setNeedsYou(bigchat.id, {
		reason: "asked",
		detail: "Ready for review?",
	});
daemon.service.registry.setNeedsYou(others[0]!.id, {
	reason: "asked",
	detail: "Which README section should the lock note go in?",
});

let n = 0;
const appendLines = (records: object[]) =>
	appendFileSync(
		transcript,
		records.map((r) => `${JSON.stringify(r)}\n`).join(""),
	);

function append(text: string) {
	const uuid = `live-${++n}`;
	appendLines([
		{
			type: "assistant",
			uuid,
			parentUuid: null,
			isSidechain: false,
			timestamp: new Date().toISOString(),
			message: {
				id: `msg_live_${n}`,
				role: "assistant",
				model: "claude-fable-5-2",
				content: [{ type: "text", text }],
			},
		},
	]);
	return uuid;
}

function appendMedia() {
	n++;
	const ts = new Date().toISOString();
	const [call, shot] = [`toolu_media_${n}`, `toolu_shot_${n}`];
	const b64 = (buf: Uint8Array, type: string, media_type: string) => ({
		type,
		source: {
			type: "base64",
			media_type,
			data: Buffer.from(buf).toString("base64"),
		},
	});
	appendLines([
		{
			type: "assistant",
			uuid: `media-a-${n}`,
			timestamp: ts,
			message: {
				id: `msg_media_${n}`,
				role: "assistant",
				content: [
					{
						type: "tool_use",
						id: call,
						name: "Read",
						input: { file_path: "/work/demo/docs/refresh-flow.pdf" },
					},
					{
						type: "tool_use",
						id: shot,
						name: "mcp__browser__screenshot",
						input: { url: "http://localhost:3000" },
					},
				],
			},
		},
		{
			type: "user",
			uuid: `media-u-${n}`,
			timestamp: ts,
			message: {
				role: "user",
				content: [
					{
						type: "tool_result",
						tool_use_id: call,
						content: [
							{ type: "text", text: "PDF file read" },
							b64(SAMPLE_PDF, "document", "application/pdf"),
						],
					},
					{
						type: "tool_result",
						tool_use_id: shot,
						content: [b64(SCREENSHOT, "image", "image/png")],
					},
				],
			},
		},
	]);
}

let presence: {
	state: "pending" | "done" | "error";
	result: unknown;
	agent: string;
} | null = null;
let asker: { close: () => void } | null = null;
let askers = 0;

async function ask(login: string, asTerminal: boolean) {
	asker?.close();
	const a = asTerminal
		? null
		: await agent({
				name: "asker",
				sessionId: `asker-${++askers}`,
				project: "api",
			});
	const client = a?.client ?? new DaemonClient();
	if (!a) {
		await client.connect(false);
		await client.call("hello", {
			protocol: PROTOCOL_VERSION,
			registration: { role: "cli" },
		});
	}
	const id = a?.id ?? "cli:operator";
	asker = client;
	presence = { state: "pending", result: null, agent: id };
	client.call("pool.change", { verb: "owner", target: login }, 0).then(
		(r) => {
			if (presence?.agent === id)
				presence = { state: "done", result: r, agent: id };
		},
		(e: { code?: string; message?: string }) => {
			if (presence?.agent === id)
				presence = {
					state: "error",
					result: { code: e.code, message: e.message },
					agent: id,
				};
		},
	);
}

let archiveFixture: Awaited<ReturnType<typeof agent>> | undefined;
const json = (res: ServerResponse, body: unknown, code = 200) => {
	res.writeHead(code, { "content-type": "application/json" });
	res.end(JSON.stringify(body));
};
const readJson = async (req: IncomingMessage) => {
	const chunks: Buffer[] = [];
	for await (const c of req) chunks.push(c as Buffer);
	return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<
		string,
		unknown
	>;
};

const control = createServer(async (req, res) => {
	const url = new URL(req.url ?? "/", "http://x");
	const [p, m] = [url.pathname, req.method ?? "GET"];
	if (p === "/e2e-identity")
		return json(res, {
			token: process.env.PULSAR_E2E_TOKEN ?? null,
			machineId: daemon.service.machineId,
		});
	if (p === "/archive-fixture" && m === "POST") {
		const sessionId = randomUUID();
		const marker = "Keep this conversation after the session closes.";
		writeFileSync(
			join(projectDir, `${sessionId}.jsonl`),
			`${JSON.stringify({ type: "user", uuid: randomUUID(), sessionId, cwd: CWD, timestamp: new Date().toISOString(), message: { role: "user", content: marker } })}\n`,
		);
		const children = join(projectDir, sessionId, "subagents");
		mkdirSync(children, { recursive: true });
		writeFileSync(
			join(children, "agent-a0demo0subagent.jsonl"),
			subRec({
				type: "user",
				uuid: randomUUID(),
				sessionId,
				cwd: CWD,
				message: {
					role: "user",
					content: "Only the saved child has this message.",
				},
			}),
		);
		archiveFixture = await agent({
			name: "archive-reader",
			harness: "claude",
			sessionId,
			cwd: CWD,
		});
		return json(res, { id: archiveFixture.id, marker });
	}
	if (p === "/archive-fixture" && m === "DELETE") {
		archiveFixture?.client.close();
		archiveFixture = undefined;
		return res.writeHead(204).end();
	}
	if (p === "/presence") {
		if (m === "POST")
			await ask(
				url.searchParams.get("login") ?? "live@example.com",
				url.searchParams.get("as") === "terminal",
			);
		if (m === "DELETE") {
			asker?.close();
			asker = null;
			presence = null;
		}
		return json(res, presence ?? {});
	}
	if (m === "POST" && p === "/reviewer-approval")
		return json(
			res,
			await reviewer.client.call("interaction.ask", {
				ref: randomUUID(),
				kind: "permission",
				tool: "Bash",
				input: { command: "git status" },
				timeoutMs: 20000,
			}),
		);
	if (m === "POST" && p === "/append-media") {
		appendMedia();
		return json(res, { agent: fixer.id });
	}
	if (m === "POST" && p === "/append")
		return json(res, {
			id: append(url.searchParams.get("text") ?? "live update"),
			agent: fixer.id,
		});
	if (m === "POST" && p === "/edit") {
		const path = url.searchParams.get("path") ?? "NOTES.md";
		if (path.includes("..") || path.startsWith("/"))
			return res.writeHead(400).end();
		appendFileSync(
			join(repo, path),
			`${url.searchParams.get("text") ?? "edit"}\n`,
		);
		return json(res, { agent: differ.id });
	}
	if (p === "/pushes") {
		const body = url.searchParams.get("body") ?? "";
		return json(res, {
			count: pushBodies.filter((b) => b.includes(body)).length,
		});
	}
	if (p === "/push") {
		const id = url.searchParams.get("id") ?? "";
		const text = pushTexts.get(id) ?? null;
		if (text && m === "POST") {
			appendLines([
				{
					type: "user",
					uuid: `push-${id}`,
					timestamp: new Date().toISOString(),
					isMeta: true,
					origin: {
						kind: "peer",
						from: "unknown",
						name: "user via Pulsar",
						body: text,
					},
					message: {
						role: "user",
						content: `Another Claude session sent a message:\n<cross-session-message from-name="user via Pulsar">\n${text}\n</cross-session-message>`,
					},
				},
			]);
		}
		return json(res, { text, agent: fixer.id }, text ? 200 : 404);
	}
	if (m === "POST" && p === "/hitl") {
		try {
			const b = (await readJson(req)) as {
				agentId?: string;
				kind?: "choices" | "visual" | "secret";
				title?: string;
				body?: string;
				options?: unknown[];
				format?: "html" | "svg" | "markdown";
				content?: string;
				html?: string;
				name?: string;
			};
			const rawPayload =
				b.kind === "choices"
					? { kind: "choices", title: b.title, options: b.options ?? [] }
					: b.kind === "visual"
						? {
								kind: "visual",
								title: b.title,
								format: b.format ?? "html",
								content: b.content ?? b.html ?? "",
							}
						: { kind: "secret", title: b.title, name: b.name ?? "API_KEY" };
			const payload = daemon.service.hitl.validatePayload(rawPayload);
			const sender =
				[fixer, reviewer, differ, ...others].find((a) => a.id === b.agentId) ??
				fixer;
			const sent = await sender.client.call<{ message: { id: string } }>(
				"send",
				{
					to: "operator",
					body: b.body || b.title || "HITL request",
					expectReply: true,
					payload,
				},
			);
			return json(res, daemon.service.hitl.byMessage(sent.message.id));
		} catch (err) {
			return json(
				res,
				{ error: err instanceof Error ? err.message : String(err) },
				400,
			);
		}
	}
	if (p === "/agents")
		return json(res, {
			teammatePort: teammate.port,
			fixer: fixer.id,
			reviewer: reviewer.id,
			differ: differ.id,
			differCwd: repo,
			socketPath: socketPath(),
			others: others.map((o) => o.id),
			...(bigchat ? { bigchat: bigchat.id } : {}),
		});
	res.writeHead(404).end();
});
await new Promise<void>((ok) =>
	control.listen(
		Number(process.env.PULSAR_REAL_CONTROL_PORT ?? PORT + 1),
		"127.0.0.1",
		ok,
	),
);

const tlsPort = Number(process.env.PULSAR_REAL_TLS_PORT ?? 0);
let tlsApp: InstanceType<typeof HttpTransport> | null = null;
if (tlsPort) {
	const [cert, key] = [join(root, "tls-cert.pem"), join(root, "tls-key.pem")];
	execFileSync(
		"openssl",
		[
			"req",
			"-x509",
			"-newkey",
			"ec",
			"-pkeyopt",
			"ec_paramgen_curve:P-256",
			"-nodes",
			"-days",
			"1",
			"-subj",
			"/CN=localhost",
			"-addext",
			"subjectAltName=DNS:localhost",
			"-keyout",
			key,
			"-out",
			cert,
		],
		{ stdio: "ignore" },
	);
	tlsApp = new HttpTransport(daemon.service, {
		identity: new StaticIdentity(LOGIN, "localhost"),
		owner: LOGIN,
		hosts: ["127.0.0.1"],
		port: tlsPort,
		tls: { cert, key },
		publicName: "localhost",
		testing: {
			loopbackTls: true,
			http1: process.env.PULSAR_REAL_TLS_H1 === "1",
			extraHosts: (process.env.PULSAR_REAL_TLS_HOSTS ?? "")
				.split(",")
				.filter(Boolean),
		},
	});
	await tlsApp.listen();
}
console.log(
	`real daemon: app http://127.0.0.1:${PORT}/ control :${PORT + 1}${tlsPort ? ` tls https://localhost:${tlsPort}/` : ""}`,
);

let stopping: Promise<void> | null = null;
const stop = () => {
	stopping ??= (async () => {
		control.close();
		for (const c of [fixer, reviewer, ...others]) c.client.close();
		asker?.close();
		await teammate.close();
		await tlsApp?.close();
		await daemon.stop();
		rmSync(root, { recursive: true, force: true });
		process.exit(0);
	})();
	return stopping;
};
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, stop);
if (process.env.PULSAR_E2E_PIPE === "1") {
	process.stdin.on("close", stop);
	process.stdin.on("end", stop);
	process.stdin.resume();
}
