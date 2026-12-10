import { afterEach, describe, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { StaticIdentity } from "../src/http/identity.ts";
import type {
	SessionOptionsResponse,
	SessionVerifyResponse,
	TerminalAttachInfo,
	TerminalSessionInfo,
} from "../src/http/wire.ts";
import type { Caller } from "../src/service/caller.ts";
import { PulsarService } from "../src/service/index.ts";
import { Store } from "../src/store.ts";
import { newSession, panePid } from "../src/tmux.ts";
import { HttpTransport } from "../src/transport/http.ts";
import { registration } from "./helpers.ts";
import { SoftAuthenticator } from "./webauthn.ts";

const execFileAsync = promisify(execFile);
const OWNER = "me@example.com";

async function hasTmux(): Promise<boolean> {
	try {
		await execFileAsync("tmux", ["-V"]);
		return true;
	} catch {
		return false;
	}
}

async function readSseUntil(
	stream: ReadableStream<Uint8Array>,
	match: (buf: string) => boolean,
	timeoutMs = 5000,
): Promise<string> {
	const reader = stream.getReader();
	const dec = new TextDecoder();
	let acc = "";
	const deadline = Date.now() + timeoutMs;
	try {
		while (Date.now() < deadline) {
			const remaining = Math.max(50, deadline - Date.now());
			const next = await Promise.race([
				reader.read(),
				new Promise<{ done: true; value: undefined }>((resolve) =>
					setTimeout(
						() => resolve({ done: true, value: undefined }),
						remaining,
					),
				),
			]);
			if (next.done || !next.value) break;
			acc += dec.decode(next.value, { stream: true });
			if (match(acc)) return acc;
		}
		return acc;
	} finally {
		try {
			await reader.cancel();
		} catch {}
	}
}

describe("Integrated PTY terminals & attach metadata", () => {
	const dirs: string[] = [];
	const cleanups: Array<() => Promise<void> | void> = [];

	afterEach(async () => {
		for (const fn of cleanups.splice(0)) await fn();
		for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
	});

	test("TerminalManager shell fallback streams SSE ready + live output, resizes, and closes cleanly", async () => {
		const workspace = mkdtempSync(join(tmpdir(), "pulsar-term-fallback-"));
		dirs.push(workspace);
		const store = new Store(":memory:");
		const service = new PulsarService({
			store,
			scan: false,
			machine: "studio",
			terminals: { useTmux: false },
		});
		cleanups.push(() => {
			service.stop();
			store.close();
		});

		const caller: Caller = {
			principal: { kind: "terminal" },
			closed: new AbortController().signal,
			emit: () => {},
		};
		service.attach(caller);
		service.setRole(caller, "extension");
		const agent = service.registerAgent(
			caller,
			registration({ sessionId: "s_term_fb", name: "term-fb", cwd: workspace }),
		);

		const { terminal } = await service.openTerminal(
			{ kind: "human", login: OWNER, node: "laptop", verified: true },
			agent.id,
			{ mode: "shell", cols: 90, rows: 24 },
		);
		expect(terminal.mode).toBe("shell");
		expect(terminal.cols).toBe(90);
		expect(terminal.rows).toBe(24);
		expect(terminal.alive).toBe(true);

		const ac = new AbortController();
		const sse = service.streamTerminal(
			{ kind: "human", login: OWNER, node: "laptop", verified: true },
			terminal.id,
			ac.signal,
		);
		const streamPromise = readSseUntil(sse, (b) => b.includes("pulsar-pty-ok"));
		await service.writeTerminal(
			{ kind: "human", login: OWNER, node: "laptop", verified: true },
			terminal.id,
			"echo pulsar-pty-ok\n",
		);
		await service.resizeTerminal(
			{ kind: "human", login: OWNER, node: "laptop", verified: true },
			terminal.id,
			120,
			36,
		);
		const sseOut = await streamPromise;
		ac.abort();

		expect(sseOut).toContain("event: ready");
		expect(sseOut).toContain("event: data");
		expect(sseOut).toContain("pulsar-pty-ok");

		const listed = await service.listTerminals({
			kind: "human",
			login: OWNER,
			node: "laptop",
			verified: true,
		});
		expect(listed.some((t) => t.id === terminal.id && t.cols === 120)).toBe(
			true,
		);

		await service.closeTerminal(
			{ kind: "human", login: OWNER, node: "laptop", verified: true },
			terminal.id,
		);
		const afterClose = await service.listTerminals({
			kind: "human",
			login: OWNER,
			node: "laptop",
			verified: true,
		});
		expect(afterClose.some((t) => t.id === terminal.id)).toBe(false);
	});

	test("tmux-backed attach & shell stream output, preserve agent pane on detach, and return attach_info", async () => {
		if (!(await hasTmux())) return;
		const workspace = mkdtempSync(join(tmpdir(), "pulsar-term-tmux-"));
		dirs.push(workspace);
		const socket = `pulsar-term-test-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

		const store = new Store(":memory:");
		const service = new PulsarService({
			store,
			scan: false,
			machine: "studio",
			launch: { tmux: { socket } },
			terminals: { tmux: { socket }, useTmux: true },
		});
		cleanups.push(async () => {
			service.stop();
			store.close();
			await execFileAsync("tmux", ["-L", socket, "kill-server"]).catch(
				() => {},
			);
		});

		const started = await newSession("agent-live", workspace, ["/bin/sh"], {
			socket,
			width: 100,
			height: 30,
		});
		expect(started.ok).toBe(true);
		if (!started.ok) return;

		const caller: Caller = {
			principal: { kind: "terminal" },
			closed: new AbortController().signal,
			emit: () => {},
		};
		service.attach(caller);
		service.setRole(caller, "extension");
		const agent = service.registerAgent(
			caller,
			registration({
				sessionId: "s_tmux_attach",
				name: "claude@tmux",
				cwd: workspace,
			}),
		);
		agent.meta.tmux = started.pane;

		// 1. agent.attach_info RPC returns local pane + session metadata
		const info = (await service.handle(caller, "agent.attach_info", {
			agent: `agent:${agent.name}`,
		})) as TerminalAttachInfo;
		expect(info).toMatchObject({
			agentId: agent.id,
			agentName: agent.name,
			local: true,
			cwd: workspace,
			tmuxPane: started.pane,
			tmuxSession: "agent-live",
		});

		// 2. Attach terminal captures + streams output, then detaches WITHOUT killing agent-live pane
		const verifiedUser = {
			kind: "human" as const,
			login: OWNER,
			node: "laptop",
			verified: true as const,
		};
		const { terminal: attached } = await service.openTerminal(
			verifiedUser,
			agent.id,
			{ mode: "attach", cols: 100, rows: 30 },
		);
		expect(attached.mode).toBe("attach");
		expect(attached.tmuxPane).toBe(started.pane);

		const sse = service.streamTerminal(verifiedUser, attached.id);
		const read = readSseUntil(sse, (b) => b.includes("tmux-attach-ok"));
		await service.writeTerminal(
			verifiedUser,
			attached.id,
			"echo tmux-attach-ok\r",
		);
		expect(await read).toContain("tmux-attach-ok");

		await service.closeTerminal(verifiedUser, attached.id);
		// Agent's original pane MUST still be alive!
		expect(await panePid(started.pane, { socket })).toBeGreaterThan(0);

		// 3. Managed tmux shell session resizes and cleans up its session on close
		const { terminal: shellTerm } = await service.openTerminal(
			verifiedUser,
			agent.id,
			{ mode: "shell", cols: 95, rows: 25 },
		);
		expect(shellTerm.mode).toBe("shell");
		expect(shellTerm.tmuxPane).toBeTruthy();
		await service.resizeTerminal(verifiedUser, shellTerm.id, 132, 42);
		await service.closeTerminal(verifiedUser, shellTerm.id);
	});

	test("HTTP terminal endpoints enforce passkey session auth & owner login and stream SSE output", async () => {
		const workspace = mkdtempSync(join(tmpdir(), "pulsar-term-http-"));
		dirs.push(workspace);
		const store = new Store(":memory:");
		const service = new PulsarService({
			store,
			scan: false,
			machine: "studio",
			terminals: { useTmux: false },
		});
		const transport = new HttpTransport(service, {
			identity: new StaticIdentity(OWNER, "mac"),
			owner: OWNER,
			hosts: ["127.0.0.1"],
			port: 0,
			webRoot: null,
		});
		await transport.listen();
		const origin = `http://127.0.0.1:${transport.port}`;
		const base = `${origin}/api/v1`;
		cleanups.push(async () => {
			await transport.close();
			service.stop();
			store.close();
		});

		const caller: Caller = {
			principal: { kind: "terminal" },
			closed: new AbortController().signal,
			emit: () => {},
		};
		service.attach(caller);
		service.setRole(caller, "extension");
		const agent = service.registerAgent(
			caller,
			registration({
				sessionId: "s_http_t",
				name: "http-term",
				cwd: workspace,
			}),
		);

		const headers = {
			Origin: origin,
			"X-Pulsar": "1",
			"Content-Type": "application/json",
		};

		// Unproven POST /agents/:id/terminals -> 401 session_required
		const unauthOpen = await fetch(
			`${base}/agents/${encodeURIComponent(agent.id)}/terminals`,
			{
				method: "POST",
				headers,
				body: JSON.stringify({ mode: "shell" }),
			},
		);
		expect(unauthOpen.status).toBe(401);

		// Register passkey + verify session
		const auth = new SoftAuthenticator({ origin, rpId: "localhost" });
		const regOpts = (await (
			await fetch(`${base}/passkeys/register/options`, {
				method: "POST",
				headers,
				body: JSON.stringify({ label: "Mac" }),
			})
		).json()) as { options: Parameters<SoftAuthenticator["register"]>[0] };
		await fetch(`${base}/passkeys/register/verify`, {
			method: "POST",
			headers,
			body: JSON.stringify({ response: auth.register(regOpts.options) }),
		});
		const sessOpts = (await (
			await fetch(`${base}/session/options`, {
				method: "POST",
				headers,
				body: JSON.stringify({ device: "Mac" }),
			})
		).json()) as SessionOptionsResponse;
		const sessVer = (await (
			await fetch(`${base}/session/verify`, {
				method: "POST",
				headers,
				body: JSON.stringify({
					requestId: sessOpts.requestId,
					assertion: auth.assert(sessOpts.options as never),
				}),
			})
		).json()) as SessionVerifyResponse;

		const authed = {
			...headers,
			Authorization: `Bearer ${sessVer.token}`,
		};

		const opened = await fetch(
			`${base}/agents/${encodeURIComponent(agent.id)}/terminals`,
			{
				method: "POST",
				headers: authed,
				body: JSON.stringify({ mode: "shell", cols: 100, rows: 28 }),
			},
		);
		expect(opened.status).toBe(200);
		const { terminal } = (await opened.json()) as {
			terminal: TerminalSessionInfo;
		};
		expect(terminal.id).toMatch(/^term_/);

		// Local write without Prove Human session token -> 401
		const unauthInput = await fetch(
			`${base}/terminals/${encodeURIComponent(terminal.id)}/input`,
			{
				method: "POST",
				headers,
				body: JSON.stringify({ data: "echo blocked\n" }),
			},
		);
		expect(unauthInput.status).toBe(401);

		// Wrong owner principal -> 403 forbidden
		await expect(
			service.writeTerminal(
				{
					kind: "human",
					login: "other@example.com",
					node: "phone",
					verified: true,
				},
				terminal.id,
				"echo nope\n",
			),
		).rejects.toMatchObject({ code: "forbidden" });

		// Stream SSE + send HTTP input + resize + delete cleanly
		const streamRes = await fetch(
			`${base}/terminals/${encodeURIComponent(terminal.id)}/stream`,
			{ headers: authed },
		);
		expect(streamRes.status).toBe(200);
		expect(streamRes.headers.get("content-type")).toContain(
			"text/event-stream",
		);
		const waitOut = readSseUntil(streamRes.body!, (b) =>
			b.includes("http-pty-ok"),
		);

		const inputRes = await fetch(
			`${base}/terminals/${encodeURIComponent(terminal.id)}/input`,
			{
				method: "POST",
				headers: authed,
				body: JSON.stringify({ data: "echo http-pty-ok\n" }),
			},
		);
		expect(inputRes.status).toBe(200);
		expect(await waitOut).toContain("http-pty-ok");

		const resizeRes = await fetch(
			`${base}/terminals/${encodeURIComponent(terminal.id)}/resize`,
			{
				method: "POST",
				headers: authed,
				body: JSON.stringify({ cols: 110, rows: 32 }),
			},
		);
		expect(resizeRes.status).toBe(200);

		const listRes = await fetch(`${base}/terminals`, { headers: authed });
		expect(listRes.status).toBe(200);
		const listJson = (await listRes.json()) as { items: TerminalSessionInfo[] };
		expect(listJson.items.some((x) => x.id === terminal.id)).toBe(true);

		const delRes = await fetch(
			`${base}/terminals/${encodeURIComponent(terminal.id)}`,
			{ method: "DELETE", headers: authed },
		);
		expect(delRes.status).toBe(200);
	});
});
