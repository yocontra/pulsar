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

	test("a session in iTerm2 opens without tmux, takes keys, and ends when the agent leaves", async () => {
		let screen: string | null = "Allow this command?";
		const sent: string[] = [];
		const widths: number[] = [];
		const ref = { session: "S", pid: 4242, tty: "/dev/ttys001" };
		const rig = await createHttpRig({
			node: "mac",
			service: {
				terminals: {
					useTmux: false,
					iterm: {
						find: async (pid: number) => (pid === ref.pid ? ref : null),
						capture: async (_: unknown, cols: number) => {
							widths.push(cols);
							return screen;
						},
						send: async (_: unknown, data: string) => {
							sent.push(data);
							return screen !== null;
						},
					},
				},
			},
		});
		cleanups.push(rig.close);
		const { service } = rig;
		const { agent } = rig.attachExtension({
			sessionId: "s_iterm",
			name: "claude@iterm",
			cwd: mkWs("pulsar-iterm-"),
		});
		agent.pid = ref.pid;
		await expect(
			service.openTerminal(user, agent.id, { mode: "attach", expectedPid: 1 }),
		).rejects.toThrow("does not run in that terminal anymore");
		const { terminal: t } = await service.openTerminal(user, agent.id, {
			mode: "attach",
			expectedPid: ref.pid,
			cols: 40,
		});
		expect(t.mode).toBe("attach");
		const read = () =>
			service.terminals.pollLocal(t.id, 0, user.login).chunk ?? "";
		expect(read()).toContain("Allow this command?");
		await service.terminals.write(t.id, user.login, "1");
		expect(sent).toEqual(["1"]);
		await service.terminals.resize(t.id, user.login, 60, 20);
		await until(() => widths.at(-1) === 60, 3000);
		screen = null;
		await expect(
			service.terminals.write(t.id, user.login, "2"),
		).rejects.toThrow("does not run in that terminal anymore");
		await expect(
			service.terminals.write(t.id, user.login, "3"),
		).rejects.toThrow("exited");
		expect(sent).toEqual(["1", "2"]);
		agent.pid = 7;
		await expect(
			service.openTerminal(user, agent.id, { mode: "attach" }),
		).rejects.toThrow("can't open this session's terminal");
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
		).rejects.toThrow("does not run in that terminal anymore");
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

	async function tmuxRig(terminals: Record<string, unknown> = {}) {
		try {
			await execFileAsync("tmux", ["-V"]);
		} catch {
			return null;
		}
		const ws = mkWs("pulsar-term-tmux-"),
			socket = `pulsar-term-test-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
			rig = createServiceRig({
				service: {
					launch: { tmux: { socket } },
					terminals: { tmux: { socket }, useTmux: true, ...terminals },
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
		if (!started.ok) return null;
		const { agent } = rig.attachExtension({
			sessionId: "s_tmux_shared",
			name: "claude@tmux",
			cwd: ws,
		});
		agent.meta.tmux = started.pane;
		const open = async () =>
				(await rig.service.openTerminal(user, agent.id, { mode: "attach" }))
					.terminal,
			seen = (id: string, text: string) =>
				until(
					() =>
						rig.service.terminals
							.pollLocal(id, 0, user.login)
							.chunk.includes(text),
					5000,
				);
		return { rig, open, seen };
	}

	test("attach terminals on one pane share the tmux pipe until the last one closes", async () => {
		const t = await tmuxRig();
		if (!t) return;
		const a = await t.open(),
			b = await t.open();
		await t.rig.service.writeTerminal(user, a.id, "echo both-$((40+2))\r");
		await Promise.all([t.seen(a.id, "both-42"), t.seen(b.id, "both-42")]);

		await t.rig.service.closeTerminal(user, b.id);
		await t.rig.service.writeTerminal(user, a.id, "echo left-$((40+3))\r");
		await t.seen(a.id, "left-43");

		const c = await t.open();
		await t.rig.service.closeTerminal(user, a.id);
		await t.rig.service.writeTerminal(user, c.id, "echo last-$((40+4))\r");
		await t.seen(c.id, "last-44");
	});

	test("abandoned attach terminals are collected while the pane prints and the pipe log stays capped", async () => {
		const t = await tmuxRig({
			idleTtlMs: 400,
			orphanGraceMs: 0,
			maxLogBytes: 2048,
		});
		if (!t) return;
		const terminals = t.rig.service.terminals,
			count = async () => (await terminals.list(user.login)).length;

		const idle = await t.open();
		await t.rig.service.writeTerminal(
			user,
			idle.id,
			"while :; do printf 'tick-%s-%0300d\\n' $((40+5)) 0; sleep 0.05; done &\r",
		);
		await t.seen(idle.id, "tick-45");
		const before = terminals.pollLocal(idle.id, 0, user.login).cursor;
		// Output passes the log cap several times and still arrives.
		await until(
			() => terminals.pollLocal(idle.id, 0, user.login).cursor - before > 8192,
			8000,
		);
		await new Promise((r) => setTimeout(r, 700));
		expect(await count()).toBe(1);
		terminals.sweepIdle();
		await until(async () => (await count()) === 0, 2000);
	});

	test("attach terminals end soon after their viewer leaves", async () => {
		const t = await tmuxRig({ orphanGraceMs: 150 });
		if (!t) return;
		const terminals = t.rig.service.terminals,
			count = async () => (await terminals.list(user.login)).length;

		// A viewer that leaves and does not return loses its session soon.
		const left = await t.open();
		await readSseUntil(t.rig.service.streamTerminal(user, left.id), (b) =>
			b.includes("event: ready"),
		);
		await until(async () => (await count()) === 0, 2000);

		// A viewer that still uses the session keeps it.
		const kept = await t.open();
		await readSseUntil(t.rig.service.streamTerminal(user, kept.id), (b) =>
			b.includes("event: ready"),
		);
		for (let i = 0; i < 12; i++) {
			terminals.pollLocal(kept.id, 0, user.login);
			await new Promise((r) => setTimeout(r, 25));
		}
		expect(await count()).toBe(1);

		// A viewer on another machine only polls. When it stops, the session ends.
		await until(async () => (await count()) === 0, 2000);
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
		// Not the developer's shell: its startup files can take many seconds.
		const login = process.env.SHELL;
		process.env.SHELL = "/bin/sh";
		const { terminal } = await rig.service
			.openTerminal(user, agent.id, { mode: "shell", cols: 88, rows: 26 })
			.finally(() => {
				if (login === undefined) delete process.env.SHELL;
				else process.env.SHELL = login;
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

	test("a shell in a folder that is gone says so", async () => {
		const ws = mkWs("pulsar-term-gone-");
		const rig = createServiceRig({
			service: { terminals: { useTmux: false } },
		});
		cleanups.push(rig.close);
		const { agent } = rig.attachExtension({
			sessionId: "s_gone",
			name: "gone-shell",
			cwd: join(ws, "gone"),
		});
		await expect(
			rig.service.openTerminal(user, agent.id, { mode: "shell" }),
		).rejects.toThrow(/does not exist anymore/);
	});
});
