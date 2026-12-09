import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	diracTaskJournal,
	diracWhisperReceipt,
	diracWhisperText,
} from "../src/harnesses/acp-dirac-steering.ts";

test("Dirac whispers take ordinary prose and keep command-shaped tokens on the regular path", () => {
	for (const text of [
		"help /permissions now",
		"/compact",
		"first line\n/plugin:command arg",
		"/config.set x",
	])
		expect(diracWhisperText(text)).toBe(false);
	for (const text of [
		"use https://example.org/help",
		"look at src/service/index.ts",
		"check a / b",
	])
		expect(diracWhisperText(text)).toBe(true);
});

test("a sent Dirac id must identify the exact user message for this session and workspace", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "pulsar-dirac-"));
	const session = "abcdef01-2345-4567-8901-23456789abcd",
		id = "123456789-2",
		text = "hello m_unique";
	const env = { DIRAC_DATA_DIR: cwd };
	const map = join(cwd, "acp-session-runtime-configs", `${session}.json`);
	const journal = join(cwd, "tasks", "12345", "ui_messages.jsonl");
	const row = {
		type: "create",
		message: {
			id,
			content: {
				role: "user",
				type: "markdown",
				content: text,
				steering: { status: "queued" },
			},
		},
	};
	try {
		await mkdir(join(cwd, "acp-session-runtime-configs"));
		await mkdir(join(cwd, "tasks", "12345"), { recursive: true });
		await writeFile(map, JSON.stringify({ cwd, taskId: "12345" }));
		expect(await diracTaskJournal(session, cwd, env)).toBe(journal);
		expect(await diracTaskJournal(session, tmpdir(), env)).toBe(null);
		expect(await diracTaskJournal("../outside", cwd, env)).toBe(null);
		await writeFile(journal, JSON.stringify(row));
		expect(await diracWhisperReceipt(journal, text, new Set([id]))).toBe(id);
		expect(await diracWhisperReceipt(journal, text, new Set(["other"]))).toBe(
			false,
		);
		expect(await diracWhisperReceipt(journal, "different", new Set([id]))).toBe(
			false,
		);
		await writeFile(
			journal,
			[row, row].map((r) => JSON.stringify(r)).join("\n"),
		);
		expect(await diracWhisperReceipt(journal, text, new Set([id]))).toBe(false);
		await writeFile(map, JSON.stringify({ cwd, taskId: "../../elsewhere" }));
		expect(await diracTaskJournal(session, cwd, env)).toBe(null);
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
});

test("a managed Dirac provider shell cannot inherit a parent session or fall back to the operator", async () => {
	const { startDaemon } = await import("./helpers.ts");
	const { home, daemon, cleanup } = await startDaemon();
	const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
	const result = join(home, "shell-result");
	await writeFile(
		join(home, "dirac"),
		`#!/bin/sh
"${process.execPath}" "${cli}" list --json > "${result}" 2>&1
exit 1
`,
		{ mode: 0o700 },
	);
	try {
		const bridge = Bun.spawn([process.execPath, cli, "acp", "dirac"], {
			cwd: home,
			env: {
				...process.env,
				PATH: `${home}${delimiter}${process.env.PATH}`,
				// Starting Dirac from another managed tool must also isolate it.
				PULSAR_ACP_IDENTITY: join(home, "unrelated-session.json"),
			},
			stdin: "pipe",
			stdout: "ignore",
			stderr: "ignore",
		});
		await bridge.exited;
		expect(await Bun.file(result).text()).toContain(
			"The provider did not identify the conversation",
		);
	} finally {
		await daemon.stop();
		cleanup();
	}
});

test("a late Dirac whisper confirms its own message when the next prompt is refused", async () => {
	const { operator, startDaemon, until } = await import("./helpers.ts");
	const { home, daemon, cleanup } = await startDaemon();
	const op = await operator();
	const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
	const fixture = fileURLToPath(
		new URL("./fixtures/dirac-retained.ts", import.meta.url),
	);
	const session = "a95ffd69-7c24-4e72-a594-925712608378";
	const agent = `dirac:${session}`;
	await mkdir(join(home, "acp-session-runtime-configs"));
	await mkdir(join(home, "tasks/12345"), { recursive: true });
	await writeFile(
		join(home, "acp-session-runtime-configs", `${session}.json`),
		JSON.stringify({ cwd: home, taskId: "12345" }),
	);
	await writeFile(
		join(home, "dirac"),
		`#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`,
		{ mode: 0o700 },
	);
	const refuseTrigger = join(home, "refuse-next-prompt");
	const bridge = Bun.spawn([process.execPath, cli, "acp", "dirac"], {
		cwd: home,
		env: {
			...process.env,
			HOME: home,
			PATH: `${home}${delimiter}${process.env.PATH}`,
			DIRAC_DATA_DIR: home,
			DIRAC_REFUSE_FILE: refuseTrigger,
		},
		stdin: "pipe",
		stdout: "ignore",
		stderr: "pipe",
	});
	const send = (body: string, priority = "normal") =>
		op.call<{ message: { id: string } }>("send", {
			to: `agent:${agent}`,
			body,
			priority,
		});
	const receipt = (id: string) => daemon.store.receipt(id, agent);
	try {
		await until(
			() => daemon.service.registry.get(agent)?.status === "idle",
			4000,
		);
		await send("Start the original turn");
		await until(() => daemon.service.registry.get(agent)?.status === "busy");
		const { message: held } = await send("Keep this for later", "urgent");
		await until(() => daemon.service.registry.get(agent)?.status === "idle");
		const { message: next } = await send("Reject this prompt");
		await until(() => receipt(held.id)?.state === "delivered");
		expect(receipt(held.id)?.detail).toContain("later turn");
		if (process.platform === "win32") await writeFile(refuseTrigger, "1");
		else process.kill(daemon.service.registry.get(agent)!.pid!, "SIGUSR1");
		await until(() => daemon.service.registry.get(agent)?.status === "idle");
		expect(receipt(next.id)).toMatchObject({
			state: "queued",
			detail: expect.stringContaining("Next prompt refused"),
		});
		const page = await daemon.service.transcripts.page(agent);
		expect(
			page.events.filter((e) => e.pulsar?.messageId === held.id),
		).toHaveLength(1);
		expect(page.events.some((e) => e.pulsar?.messageId === next.id)).toBe(
			false,
		);
	} finally {
		bridge.kill("SIGTERM");
		await bridge.exited;
		op.close();
		await daemon.stop();
		cleanup();
	}
}, 12_000);
