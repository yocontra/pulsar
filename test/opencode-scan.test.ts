import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
} from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
	opencode,
	opencodeTuis,
	scanOpencode,
} from "../src/harnesses/opencode.ts";
import { opencodeBin } from "../src/harnesses/opencode-api.ts";
import { processSnapshot } from "../src/processes.ts";
import { restoreEnv } from "./helpers.ts";
import { agentRecord } from "./subagent-fixtures.ts";

const dir = mkdtempSync(join(tmpdir(), "pulsar-ocscan-"));
const [bin, svcBin, stateDir, cliLog] = [
	"bin",
	"service-bin",
	"state",
	"cli.jsonl",
].map((n) => join(dir, n)) as [string, string, string, string];
mkdirSync(bin);
mkdirSync(svcBin);
const saved = { PATH: process.env.PATH, XDG: process.env.XDG_STATE_HOME };
const stub = (p: string, b: string) => {
	writeFileSync(p, b);
	chmodSync(p, 0o755);
};
const [SERVICE_PID, TUI_IDLE, TUI_BUSY] = [99_901, 99_902, 99_903];
const SERVICE_EXE = join(svcBin, "opencode");

stub(
	join(bin, "ps"),
	`#!/bin/sh\necho "${SERVICE_PID} ${TUI_IDLE} ${SERVICE_EXE} serve --service"\necho "${TUI_IDLE} 1 opencode --session ses_old"\necho "${TUI_BUSY} 1 /usr/local/bin/opencode /work/busy"\necho "99904 1 opencode --standalone"\necho "99905 1 opencode run hi"`,
);
stub(
	join(bin, "lsof"),
	`#!/bin/sh\necho "p${TUI_IDLE}"; echo "fcwd"; echo "n/work/idle"\necho "p${TUI_BUSY}"; echo "fcwd"; echo "n/work/busy"\n`,
);

const SESSIONS: Record<string, unknown> = {
	ses_old: { id: "ses_old", location: { directory: "/work/idle" } },
	ses_busy: {
		id: "ses_busy",
		title: "busy one",
		model: { id: "m1" },
		location: { directory: "/work/busy" },
	},
	ses_kid: { id: "ses_kid", parentID: "ses_busy" },
};
const LISTS: Record<string, unknown[]> = {
	"/work/idle": [
		{
			id: "ses_old",
			time: { updated: 1000 },
			location: { directory: "/work/idle" },
		},
		{
			id: "ses_new",
			title: "the open one",
			time: { updated: 5000 },
			location: { directory: "/work/idle" },
		},
		{
			id: "ses_child",
			parentID: "ses_new",
			time: { updated: 9000 },
			location: { directory: "/work/idle" },
		},
	],
};
const ACTIVE: Record<string, { type: string }> = {
	ses_busy: { type: "running" },
	ses_kid: { type: "running" },
};

function answer(path: string, prompt?: { id: string }): unknown {
	const u = new URL(path, "http://x");
	if (u.pathname === "/api/session/active") return { data: ACTIVE };
	if (u.pathname === "/api/session")
		return { data: LISTS[u.searchParams.get("directory") ?? ""] ?? [] };
	const id = u.pathname.split("/")[3] ?? "";
	if (prompt && u.pathname.endsWith("/prompt"))
		return { data: { id: prompt.id, sessionID: id, type: "user" } };
	return { data: SESSIONS[id] ?? null };
}

stub(
	SERVICE_EXE,
	`#!${process.execPath}\nconst fs=require("node:fs"),args=process.argv.slice(2);\nfs.appendFileSync(${JSON.stringify(cliLog)},JSON.stringify(args)+"\\n");\nconst answer=${answer.toString()},ACTIVE=${JSON.stringify(ACTIVE)},SESSIONS=${JSON.stringify(SESSIONS)},LISTS=${JSON.stringify(LISTS)};\nprocess.stdout.write(JSON.stringify(answer(args[2],args[1]==="POST"?JSON.parse(args[4]):undefined)));`,
);

let server: Server;
const posts: Array<{ path: string; body: unknown }> = [];
let [postStatus, interruptReceipt, password, httpHits] = [
	200,
	undefined as unknown,
	"pw",
	0,
];

beforeAll(async () => {
	process.env.PATH = `${bin}${delimiter}${saved.PATH}`;
	process.env.PULSAR_PS = join(bin, "ps");
	process.env.XDG_STATE_HOME = stateDir;
	server = createServer((req, res) => {
		httpHits++;
		res.setHeader("content-type", "application/json");
		if (
			req.headers.authorization !==
			`Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`
		)
			return res.writeHead(401).end("{}");
		if (req.method === "POST") {
			let body = "";
			req.on("data", (c) => (body += c));
			req.on("end", () => {
				const [path, prompt] = [
					req.url ?? "",
					body ? JSON.parse(body) : undefined,
				];
				posts.push({ path, body: prompt });
				res
					.writeHead(postStatus)
					.end(
						postStatus === 200
							? JSON.stringify(
									path.endsWith("/interrupt")
										? interruptReceipt
										: answer(path, prompt),
								)
							: "{}",
					);
			});
			return;
		}
		res.end(JSON.stringify(answer(req.url ?? "/")));
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	mkdirSync(join(stateDir, "opencode"), { recursive: true });
	writeFileSync(
		join(stateDir, "opencode", "service.json"),
		JSON.stringify({
			url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
			password: "pw",
			pid: SERVICE_PID,
		}),
	);
	await processSnapshot(0);
	await processSnapshot(0);
});

afterAll(async () => {
	server.close();
	server.closeAllConnections();
	restoreEnv("PATH", saved.PATH);
	delete process.env.PULSAR_PS;
	restoreEnv("XDG_STATE_HOME", saved.XDG);
	await processSnapshot(0);
	await processSnapshot(0);
	rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
	password = "pw";
	postStatus = 200;
	interruptReceipt = undefined;
	posts.length = 0;
	httpHits = 0;
	rmSync(cliLog, { force: true });
});
const byId = (rows: Awaited<ReturnType<typeof scanOpencode>>) =>
	Object.fromEntries(rows.map((r) => [r.sessionId, r]));

describe("OpenCode scan, push & binary selection", () => {
	test("TUIs, active/folder/tab sessions & HTTP->CLI fallback", async () => {
		expect(
			opencodeTuis(await processSnapshot(0))
				.map((t) => t.pid)
				.sort(),
		).toEqual([TUI_IDLE, TUI_BUSY]);
		const rows = byId(await scanOpencode());
		expect(Object.keys(rows).sort()).toEqual(["ses_busy", "ses_new"]);
		expect(rows.ses_busy).toMatchObject({
			status: "busy",
			cwd: "/work/busy",
			model: "m1",
			pid: null,
		});
		expect(rows.ses_new).toMatchObject({
			status: "idle",
			cwd: "/work/idle",
			pid: null,
			meta: {
				title: "the open one",
				tuiPid: String(TUI_IDLE),
				sessionFrom: "folder",
			},
		});
		expect([httpHits > 0, existsSync(cliLog)]).toEqual([true, false]);

		// OpenCode can fail to describe a session that it lists as active.
		const { ses_busy, ses_kid } = SESSIONS;
		try {
			delete SESSIONS.ses_busy;
			delete SESSIONS.ses_kid;
			ACTIVE.ses_gone = { type: "running" };
			const partial = byId(await scanOpencode());
			expect(Object.keys(partial).sort()).toEqual(["ses_busy", "ses_new"]);
			expect(partial.ses_busy).toMatchObject({
				status: "busy",
				cwd: "/work/busy",
			});
		} finally {
			Object.assign(SESSIONS, { ses_busy, ses_kid });
			delete ACTIVE.ses_gone;
		}

		const tabDir = join(stateDir, "opencode/latest/tui");
		mkdirSync(tabDir, { recursive: true });
		const tabFile = join(tabDir, "tabs.json");
		const setTabs = (ids: string[]) =>
			writeFileSync(
				tabFile,
				JSON.stringify({
					global: { tabs: [] },
					cwd: {
						"/work/idle": { tabs: ids.map((sessionID) => ({ sessionID })) },
					},
				}),
			);
		try {
			setTabs(["ses_old"]);
			const sel = byId(await scanOpencode());
			expect([sel.ses_old, sel.ses_new]).toEqual([
				expect.objectContaining({
					pid: null,
					meta: { sessionFrom: "tab", tuiPid: String(TUI_IDLE) },
				}),
				undefined,
			]);
			const ag = agentRecord(sel.ses_old);
			expect(
				(await opencode.push!.deliver(ag, "wake", "normal", "m1")).ok,
			).toBe(true);
			setTabs(["ses_old", "ses_new"]);
			expect(
				(await opencode.push!.deliver(ag, "stale", "normal", "m2")).ok,
			).toBe(false);
		} finally {
			rmSync(tabFile, { force: true });
		}

		password = "changed";
		expect(await opencodeBin(await processSnapshot(0), SERVICE_PID)).toBe(
			SERVICE_EXE,
		);
		expect(Object.keys(byId(await scanOpencode())).sort()).toEqual([
			"ses_busy",
			"ses_new",
		]);
		expect(
			JSON.parse(readFileSync(cliLog, "utf8").trim().split("\n")[0]!),
		).toEqual(["api", "GET", "/api/session/active"]);
	});

	const agent = agentRecord({
		id: "opencode:ses_busy",
		status: "busy",
		meta: { sessionFrom: "active" },
		harness: "opencode",
		sessionId: "ses_busy",
	});
	test("Stop HTTP & HTTP push + CLI fallback", async () => {
		interruptReceipt = { data: { interrupted: true } };
		expect(await opencode.interrupt!(agent)).toMatchObject({
			result: "interrupted",
		});
		expect(posts.at(-1)!.path).toBe("/api/session/ses_busy/interrupt");
		posts.length = 0;

		expect(await opencode.push!.deliver(agent, "hello", "urgent", "x")).toEqual(
			{ ok: true, via: "opencode-api" },
		);
		expect(posts[0]).toEqual({
			path: "/api/session/ses_busy/prompt",
			body: {
				id: expect.stringMatching(/^msg_pulsar_/),
				text: "hello",
				delivery: "steer",
				resume: true,
			},
		});

		await opencode.push!.deliver(
			{ ...agent, status: "idle" },
			"idle",
			"normal",
			"x",
		);
		expect(posts.at(-1)?.body).toMatchObject({
			delivery: "steer",
			resume: true,
		});
		postStatus = 500;
		expect(
			await opencode.push!.deliver(agent, "once", "normal", "x"),
		).toMatchObject({ ok: false, uncertain: true });
		expect([posts.length, existsSync(cliLog)]).toEqual([3, false]);

		password = "changed";
		expect(
			(await opencode.push!.deliver(agent, "via cli", "normal", "x")).ok,
		).toBe(true);
		const call = JSON.parse(
			readFileSync(cliLog, "utf8").trim().split("\n")[0]!,
		);
		expect(call.slice(0, 3)).toEqual([
			"api",
			"POST",
			"/api/session/ses_busy/prompt",
		]);
		expect(JSON.parse(call[4])).toMatchObject({
			text: "via cli",
			delivery: "queue",
			resume: true,
		});
	});
});
