import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { paneOf } from "../src/harnesses/pane.ts";
import { capture, isPane, panePid, pasteText, sendKeys } from "../src/tmux.ts";
import type { Agent } from "../src/types.ts";

const HAS_TMUX = Boolean(Bun.which("tmux"));
const SOCKET = `pulsar-test-${process.pid}`;
const dir = mkdtempSync(join(tmpdir(), "pulsar-tmux-"));
const opts = { socket: SOCKET };
const out = join(dir, "got.txt");
let pane = "";

const tmux = (...args: string[]) =>
	execFileSync("tmux", ["-L", SOCKET, ...args], {
		encoding: "utf8",
		env: { ...process.env, TMUX_TMPDIR: dir },
	});
const took = () =>
	new Promise<void>((res, rej) =>
		execFile(
			"tmux",
			["-L", SOCKET, "wait-for", "took"],
			{ env: { ...process.env, TMUX_TMPDIR: dir }, timeout: 5000 },
			(e) => (e ? rej(e) : res()),
		),
	);
const got = () => readFileSync(out, "utf8").split("\n").slice(0, -1);

beforeAll(() => {
	if (!HAS_TMUX) return;
	process.env.TMUX_TMPDIR = dir;
	delete process.env.TMUX;
	writeFileSync(out, "");
	tmux(
		"-f",
		"/dev/null",
		"new-session",
		"-d",
		"-s",
		"t",
		"-x",
		"120",
		"-y",
		"20",
		`while IFS= read -r l; do printf '%s\\n' "$l" >> '${out}'; tmux -L ${SOCKET} wait-for -S took; done`,
	);
	pane = tmux("display-message", "-p", "-t", "t", "#{pane_id}").trim();
});
afterAll(() => {
	if (HAS_TMUX)
		try {
			tmux("kill-server");
		} catch {}
	rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(!HAS_TMUX)("tmux helpers", () => {
	test("literal typing, key validation, synchronized-pane/rootPid guards, panePid, and scrollback", async () => {
		expect(isPane(pane)).toBe(true);
		for (const text of ["-n Enter", " a;b;", ";", "héllo ✓\\"])
			expect(await sendKeys(pane, { text }, opts)).toEqual({ ok: true });
		expect(await sendKeys(pane, { keys: ["Enter"] }, opts)).toEqual({
			ok: true,
		});
		await took();
		expect(got()).toEqual(["-n Enter a;b;;héllo ✓\\"]);
		expect(await capture(pane, opts)).toContain("-n Enter a;b;;héllo ✓\\");

		expect(
			await sendKeys(pane, { keys: ["Enter; kill-server"] }, opts),
		).toEqual({ ok: false, error: "not a tmux key name: Enter; kill-server" });
		expect(await sendKeys(pane, { keys: [] }, opts)).toMatchObject({
			ok: false,
		});
		expect(await sendKeys("t:0", { text: "x" }, opts)).toMatchObject({
			ok: false,
		});
		expect(await capture("-t", opts)).toBeNull();

		const pid = (await panePid(pane, opts))!;
		expect(pid).toBe(
			Number(tmux("display-message", "-p", "-t", pane, "#{pane_pid}").trim()),
		);
		expect(await panePid("%99999", opts)).toBeNull();
		expect(await capture("%99999", opts)).toBeNull();

		const other = tmux(
			"split-window",
			"-d",
			"-P",
			"-F",
			"#{pane_id}",
			"cat",
		).trim();
		try {
			tmux("set-window-option", "synchronize-panes", "on");
			const before = [await capture(pane, opts), await capture(other, opts)];
			expect(await sendKeys(pane, { text: "NO_SYNC" }, opts)).toMatchObject({
				ok: false,
			});
			expect(
				await sendKeys(pane, { keys: ["Enter"] }, { ...opts, rootPid: pid }),
			).toMatchObject({ ok: false });
			expect(await pasteText(pane, pid, "NO_SYNC", opts)).toBe(false);
			expect([await capture(pane, opts), await capture(other, opts)]).toEqual(
				before,
			);

			tmux("set-window-option", "synchronize-panes", "off");
			expect(
				await sendKeys(other, { keys: ["Enter"] }, { ...opts, rootPid: pid }),
			).toMatchObject({ ok: false });
			expect(
				await sendKeys(
					pane,
					{ text: "correct target" },
					{ ...opts, rootPid: pid },
				),
			).toMatchObject({ ok: true });
			expect(
				await sendKeys(pane, { keys: ["Enter"] }, { ...opts, rootPid: pid }),
			).toMatchObject({ ok: true });
			await took();
			expect(got().at(-1)).toBe("correct target");
		} finally {
			tmux("set-window-option", "synchronize-panes", "off");
			tmux("kill-pane", "-t", other);
		}

		for (let i = 0; i < 30; i++) {
			await sendKeys(pane, { text: `line-${i}` }, opts);
			await sendKeys(pane, { keys: ["Enter"] }, opts);
			await took();
		}
		expect(got().at(-1)).toBe("line-29");
		expect((await capture(pane, opts)) ?? "").not.toContain("line-0\n");
		expect((await capture(pane, { ...opts, lines: 200 })) ?? "").toContain(
			"line-0\n",
		);
	}, 20_000);
});

test("paneOf and terminal card attach validation", async () => {
	const mk = (over: Partial<Agent>) =>
		({ id: "pi:s", harness: "pi", pid: null, meta: {}, ...over }) as Agent;
	expect(await paneOf(mk({ meta: { tmux: "%12" } }))).toBe("%12");
	expect(await paneOf(mk({ meta: { tmux: "work:1" } }))).toBeNull();
	expect(await paneOf(mk({}))).toBeNull();
	expect(
		await paneOf(mk({ harness: "claude", id: "claude:x", pid: null })),
	).toBeNull();

	const { terminalAttachCommand } = await import(
		"../web/src/approval/terminal.ts"
	);
	const base = { tmux: "%42", pid: 1234, state: "needs-you" as const };
	expect(terminalAttachCommand(base)).toContain("#{==:#{pane_pid},1234}");
	for (const bad of [
		{ tmux: "%42; bad" },
		{ pid: null },
		{ pid: -1 },
		{ archived: true },
		{ state: "offline" as const },
	])
		expect(terminalAttachCommand({ ...base, ...bad })).toBeNull();
});
