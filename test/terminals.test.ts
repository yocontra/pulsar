import { afterEach, describe, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type {
	TerminalAttachInfo,
	TerminalSessionInfo,
} from "../src/http/wire.ts";
import { newSession, panePid } from "../src/tmux.ts";
import { until } from "./helpers.ts";
import { createHttpRig, createServiceRig } from "./http-harness.ts";

const execFileAsync = promisify(execFile),
	user = {
		kind: "human" as const,
		login: "me@example.com",
		node: "laptop",
		verified: true as const,
	};

async function readSseUntil(
	stream: ReadableStream<Uint8Array>,
	match: (buf: string) => boolean,
) {
	const reader = stream.getReader(),
		dec = new TextDecoder(),
		deadline = Date.now() + 5000;
	let acc = "";
	try {
		while (Date.now() < deadline) {
			const next = await Promise.race([
				reader.read(),
				new Promise<{ done: true; value: undefined }>((r) =>
					setTimeout(
						() => r({ done: true, value: undefined }),
						Math.max(50, deadline - Date.now()),
					),
				),
			]);
			if (next.done || !next.value) break;
			acc += dec.decode(next.value, { stream: true });
			if (match(acc)) return acc;
		}
		return acc;
	} finally {
		await reader.cancel().catch(() => {});
	}
}

describe("Integrated PTY terminals & attach metadata", () => {
	const dirs: string[] = [],
		cleanups: Array<() => Promise<void> | void> = [],
		mkWs = (p: string) => {
			const d = mkdtempSync(join(tmpdir(), p));
			dirs.push(d);
			return d;
		};
	afterEach(async () => {
		for (const fn of cleanups.splice(0)) await fn();
		for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
	});

	test("shell fallback streams SSE, resizes, closes & HTTP endpoints enforce auth", async () => {
		const ws = mkWs("pulsar-term-"),
			rig = await createHttpRig({
				node: "mac",
				service: { terminals: { useTmux: false } },
			});
		cleanups.push(rig.close);
		const { service } = rig,
			{ agent } = rig.attachExtension({
				sessionId: "s_term",
				name: "http-term",
				cwd: ws,
			}),
			{ terminal: t1 } = await service.openTerminal(user, agent.id, {
				mode: "shell",
				cols: 90,
				rows: 24,
			});
		expect(t1).toMatchObject({
			mode: "shell",
			cols: 90,
			rows: 24,
			alive: true,
		});
		const ac = new AbortController(),
			waitPty = readSseUntil(
				service.streamTerminal(user, t1.id, ac.signal),
				(b) => b.includes("pulsar-pty-ok"),
			);
		await service.writeTerminal(user, t1.id, "echo pulsar-pty-ok\n");
		await service.resizeTerminal(user, t1.id, 120, 36);
		const sseOut = await waitPty;
		ac.abort();
		expect([
			sseOut.includes("event: ready"),
			sseOut.includes("event: data"),
			(await service.listTerminals(user)).some(
				(t) => t.id === t1.id && t.cols === 120,
			),
		]).toEqual([true, true, true]);
		await service.closeTerminal(user, t1.id);
		expect(
			(await service.listTerminals(user)).some((t) => t.id === t1.id),
		).toBe(false);

		const base = `${rig.base}/api/v1`,
			hdr = {
				Origin: rig.origin,
				"X-Pulsar": "1",
				"Content-Type": "application/json",
			},
			call = (
				p: string,
				method: string,
				headers: Record<string, string>,
				body?: unknown,
			) =>
				fetch(`${base}${p}`, {
					method,
					headers,
					...(body !== undefined ? { body: JSON.stringify(body) } : {}),
				});
		expect(
			(
				await call(
					`/agents/${encodeURIComponent(agent.id)}/terminals`,
					"POST",
					hdr,
					{ mode: "shell" },
				)
			).status,
		).toBe(401);
		const { token } = await rig.startSession({ label: "Mac" }),
			auth = { ...hdr, Authorization: `Bearer ${token}` },
			opened = await call(
				`/agents/${encodeURIComponent(agent.id)}/terminals`,
				"POST",
				auth,
				{ mode: "shell", cols: 100, rows: 28 },
			),
			{ terminal: t2 } = (await opened.json()) as {
				terminal: TerminalSessionInfo;
			};
		expect([
			opened.status,
			/^term_/.test(t2.id),
			(
				await call(
					`/terminals/${encodeURIComponent(t2.id)}/input`,
					"POST",
					hdr,
					{
						data: "x",
					},
				)
			).status,
		]).toEqual([200, true, 401]);
		await expect(
			service.writeTerminal(
				{
					kind: "human",
					login: "other@example.com",
					node: "p",
					verified: true,
				},
				t2.id,
				"x",
			),
		).rejects.toMatchObject({ code: "forbidden" });

		const sRes = await fetch(
			`${base}/terminals/${encodeURIComponent(t2.id)}/stream`,
			{ headers: auth },
		);
		expect([
			sRes.status,
			sRes.headers.get("content-type")?.includes("text/event-stream"),
		]).toEqual([200, true]);
		const waitHttp = readSseUntil(sRes.body!, (b) => b.includes("http-pty-ok"));
		expect(
			(
				await call(
					`/terminals/${encodeURIComponent(t2.id)}/input`,
					"POST",
					auth,
					{ data: "echo http-pty-ok\n" },
				)
			).status,
		).toBe(200);
		expect(await waitHttp).toContain("http-pty-ok");
		const list = (await (await call("/terminals", "GET", auth)).json()) as {
			items: TerminalSessionInfo[];
		};
		expect([
			(
				await call(
					`/terminals/${encodeURIComponent(t2.id)}/resize`,
					"POST",
					auth,
					{ cols: 110, rows: 32 },
				)
			).status,
			list.items.some((x) => x.id === t2.id),
			(await call(`/terminals/${encodeURIComponent(t2.id)}`, "DELETE", auth))
				.status,
		]).toEqual([200, true, 200]);
	});

	test("tmux attach & shell preserve pane on detach and return attach_info", async () => {
		try {
			await execFileAsync("tmux", ["-V"]);
		} catch {
			return;
		}
		const ws = mkWs("pulsar-term-tmux-"),
			socket = `pulsar-term-test-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
			rig = createServiceRig({
				service: {
					launch: { tmux: { socket } },
					terminals: { tmux: { socket }, useTmux: true },
				},
			});
		cleanups.push(async () => {
			rig.close();
			await execFileAsync("tmux", ["-L", socket, "kill-server"]).catch(
				() => {},
			);
		});
		const started = await newSession("agent-live", ws, ["/bin/sh"], {
			socket,
			width: 100,
			height: 30,
		});
		if (!started.ok) return;

		const { caller, agent } = rig.attachExtension({
			sessionId: "s_tmux_attach",
			name: "claude@tmux",
			cwd: ws,
		});
		agent.meta.tmux = started.pane;
		expect(
			(await rig.service.handle(caller, "agent.attach_info", {
				agent: `agent:${agent.name}`,
			})) as TerminalAttachInfo,
		).toMatchObject({
			agentId: agent.id,
			local: true,
			cwd: ws,
			tmuxPane: started.pane,
			tmuxSession: "agent-live",
		});

		const { terminal: att } = await rig.service.openTerminal(user, agent.id, {
				mode: "attach",
				cols: 100,
				rows: 30,
			}),
			waitOut = readSseUntil(rig.service.streamTerminal(user, att.id), (b) =>
				b.includes("tmux-attach-ok"),
			);
		await rig.service.writeTerminal(user, att.id, "echo tmux-attach-ok\r");
		expect([att.mode, (await waitOut).includes("tmux-attach-ok")]).toEqual([
			"attach",
			true,
		]);
		await rig.service.closeTerminal(user, att.id);
		expect(await panePid(started.pane, { socket })).toBeGreaterThan(0);

		agent.pid = await panePid(started.pane, { socket });
		const expectedPid = agent.pid!;
		await expect(
			rig.service.openTerminal(user, agent.id, {
				mode: "attach",
				expectedPid: expectedPid + 1,
			}),
		).rejects.toThrow("original terminal");
		const { terminal: prompt } = await rig.service.openTerminal(
			user,
			agent.id,
			{ mode: "attach", expectedPid },
		);
		const first = rig.service.terminals.pollLocal(prompt.id, 0, user.login);
		await rig.service.writeTerminal(user, prompt.id, "echo remote-response\r");
		await until(
			() =>
				rig.service.terminals
					.pollLocal(prompt.id, first.cursor, user.login)
					.chunk.includes("remote-response"),
			5000,
		);
		const result = readSseUntil(
			rig.service.streamTerminal(user, prompt.id),
			(b) => b.includes("answer-received"),
		);
		await rig.service.writeTerminal(user, prompt.id, "echo answer-received\r");
		expect(await result).toContain("answer-received");
		await execFileAsync("tmux", [
			"-L",
			socket,
			"set-window-option",
			"-t",
			started.pane,
			"synchronize-panes",
			"on",
		]);
		await expect(
			rig.service.writeTerminal(user, prompt.id, "n"),
		).rejects.toThrow();
		await rig.service.closeTerminal(user, prompt.id);
		await execFileAsync("tmux", [
			"-L",
			socket,
			"set-window-option",
			"-t",
			started.pane,
			"synchronize-panes",
			"off",
		]);
		const { terminal: sh } = await rig.service.openTerminal(user, agent.id, {
			mode: "shell",
			cols: 95,
			rows: 25,
		});
		expect(sh.mode).toBe("shell");
		expect(sh.tmuxPane).toBeNull();
		await rig.service.resizeTerminal(user, sh.id, 132, 42);
		await rig.service.closeTerminal(user, sh.id);
	});

	test("tmux-free shell uses a real POSIX PTY with TTY detection and SIGWINCH resize", async () => {
		if (process.platform === "win32") return;
		const ws = mkWs("pulsar-term-pty-");
		const rig = createServiceRig({
			service: { terminals: { useTmux: false } },
		});
		cleanups.push(rig.close);
		const { agent } = rig.attachExtension({
			sessionId: "s_pty",
			name: "pty-shell",
			cwd: ws,
		});
		const { terminal } = await rig.service.openTerminal(user, agent.id, {
			mode: "shell",
			cols: 88,
			rows: 26,
		});
		const ac = new AbortController();
		const waitOut = readSseUntil(
			rig.service.streamTerminal(user, terminal.id, ac.signal),
			(b) => b.includes("IS_TTY=YES") && b.includes("SIZE=36 120"),
		);
		await rig.service.writeTerminal(
			user,
			terminal.id,
			"test -t 0 && echo IS_TTY=YES\r",
		);
		await rig.service.resizeTerminal(user, terminal.id, 120, 36);
		await new Promise((r) => setTimeout(r, 80));
		await rig.service.writeTerminal(
			user,
			terminal.id,
			'echo "SIZE=$(stty size)"\r',
		);
		const out = await waitOut;
		ac.abort();
		expect(out).toContain("IS_TTY=YES");
		expect(out).toContain("SIZE=36 120");
		await rig.service.closeTerminal(user, terminal.id);
	});
});
