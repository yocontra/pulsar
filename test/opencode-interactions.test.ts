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
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { opencode } from "../src/harnesses/opencode.ts";
import {
	opencodePending,
	opencodeReply,
} from "../src/harnesses/opencode-interactions.ts";
import type { ServerPrompt, ServerReply } from "../src/harnesses/types.ts";
import { processSnapshot } from "../src/processes.ts";
import { restoreEnv } from "./helpers.ts";
import { agentRecord } from "./subagent-fixtures.ts";

const dir = mkdtempSync(join(tmpdir(), "pulsar-oc-"));
const [log, routesFile, stateDir] = ["calls.jsonl", "routes.json", "state"].map(
	(n) => join(dir, n),
) as [string, string, string];
const [prevPath, prevState] = [process.env.PATH, process.env.XDG_STATE_HOME];
const stub = (name: string, body: string) => {
	const p = join(dir, name);
	writeFileSync(p, body);
	chmodSync(p, 0o755);
};

stub(
	"opencode",
	`#!${process.execPath}
const fs = require("node:fs"), args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
const routes = JSON.parse(fs.readFileSync(${JSON.stringify(routesFile)}, "utf8"));
const key = args[1] === "session.active" || args[2] === "/api/session/active" ? "session.active" : args[1] + " " + String(args[2]).split("?")[0];
const out = key in routes ? routes[key] : {};
if (out === "FAIL") process.exit(1);
process.stdout.write(JSON.stringify(out));`,
);
stub("ps", `#!/bin/sh\necho "99999 1 opencode-fake serve --service"`);

const routes = (r: Record<string, unknown>) => {
	writeFileSync(routesFile, JSON.stringify(r));
	rmSync(log, { force: true });
};
const calls = (): string[][] =>
	existsSync(log)
		? readFileSync(log, "utf8")
				.trim()
				.split("\n")
				.map((l) => JSON.parse(l))
				.filter((c: string[]) => c[0] !== "--version")
		: [];

beforeAll(async () => {
	process.env.PATH = `${dir}${delimiter}${prevPath}`;
	process.env.PULSAR_PS = join(dir, "ps");
	process.env.XDG_STATE_HOME = stateDir;
	await processSnapshot(0);
	await processSnapshot(0);
});
afterAll(async () => {
	restoreEnv("PATH", prevPath);
	delete process.env.PULSAR_PS;
	restoreEnv("XDG_STATE_HOME", prevState);
	await processSnapshot(0);
	rmSync(dir, { recursive: true, force: true });
});

const FORM = {
	id: "frm_1",
	sessionID: "ses_1",
	title: "Questions",
	metadata: { kind: "question" },
	fields: [
		{
			key: "q0",
			title: "Color",
			type: "string",
			options: [{ value: "green", label: "Green" }],
		},
		{
			key: "q1",
			title: "Sizes",
			type: "multiselect",
			options: [
				{ value: "S", label: "Small" },
				{ value: "M", label: "Medium" },
			],
		},
	],
};
const GOOD = {
	"session.active": { data: { ses_1: {} } },
	"GET /api/session/ses_1/permission": {
		data: [
			{
				id: "per_1",
				sessionID: "ses_1",
				action: "bash",
				resources: ["rm -rf build"],
				save: ["rm *"],
			},
		],
	},
	"GET /api/session/ses_1/form": { data: [FORM] },
};
beforeEach(() => routes(GOOD));

describe("opencode interactions", () => {
	async function service(password: string, onPrompt?: RequestListener) {
		const server = createServer((req, res) => {
			const send = (status: number, body: string) => {
				res.writeHead(status, { "content-type": "application/json" });
				res.end(body);
			};
			if (
				req.headers.authorization !==
				`Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`
			)
				return send(401, '{"_tag":"UnauthorizedError"}');
			const path = new URL(req.url ?? "/", "http://x").pathname;
			if (req.method === "POST" && onPrompt) return onPrompt(req, res);
			const r = JSON.parse(readFileSync(routesFile, "utf8"));
			const out =
				r[path === "/api/session/active" ? "session.active" : `GET ${path}`] ??
				{};
			return out === "FAIL" ? send(500, "") : send(200, JSON.stringify(out));
		});
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		mkdirSync(join(stateDir, "opencode"), { recursive: true });
		writeFileSync(
			join(stateDir, "opencode", "service.json"),
			JSON.stringify({
				url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
				pid: 99999,
				password: "pw",
			}),
		);
		return () => {
			server.close();
			server.closeAllConnections();
			rmSync(join(stateDir, "opencode"), { recursive: true, force: true });
		};
	}

	test("an unavailable form endpoint cannot hide another session or its own permissions", async () => {
		routes({
			...GOOD,
			"session.active": { data: { ses_1: {}, ses_2: {} } },
			"GET /api/session/ses_1/form": "FAIL",
			"GET /api/session/ses_2/form": {
				data: [{ ...FORM, sessionID: "ses_2" }],
			},
			"GET /api/session/ses_2/permission": { data: [] },
		});
		const missing: string[] = [];
		const got = await opencodePending((session, kind) =>
			missing.push(session + ":" + kind),
		);
		expect(missing).toEqual(["ses_1:question"]);
		expect(got.map((p) => p.sessionId)).toEqual(["ses_1", "ses_2"]);
	});
	test("reads permissions & forms via CLI or HTTP, with 401 fallback", async () => {
		const got = await opencodePending();
		expect(got.map((p) => [p.key, p.kind, p.tool])).toEqual([
			["per_1", "permission", "bash"],
			["frm_1", "question", "question"],
		]);
		expect(got[0]).toMatchObject({
			sessionId: "ses_1",
			input: { action: "bash", resources: ["rm -rf build"] },
			sessionRules: ["bash: rm *"],
		});
		expect(got[1]!.prompt?.kind).toBe("question");

		routes({ ...GOOD, "session.active": "FAIL" });
		await expect(opencodePending()).rejects.toThrow("opencode api failed");
		routes({ "session.active": { data: {} } });
		expect(await opencodePending()).toEqual([]);

		routes(GOOD);
		const stopGood = await service("pw");
		try {
			expect([(await opencodePending()).map((p) => p.key), calls()]).toEqual([
				["per_1", "frm_1"],
				[],
			]);
		} finally {
			stopGood();
		}

		const stopBad = await service("other");
		try {
			expect((await opencodePending()).map((p) => p.key)).toEqual([
				"per_1",
				"frm_1",
			]);
			expect(calls()).toHaveLength(3);
		} finally {
			stopBad();
		}
	});

	test.each(["confirmed", "wrong session"] as const)(
		"submitted prompt handles %s ack once",
		async (reply) => {
			let submitted = 0;
			const close = await service("pw", async (req, res) => {
				let body = "";
				for await (const chunk of req) body += chunk;
				const prompt = JSON.parse(body);
				submitted++;
				res.end(
					JSON.stringify({
						data: {
							id: prompt.id,
							sessionID: reply === "wrong session" ? "ses_other" : "ses_test",
							type: "user",
						},
					}),
				);
			});
			try {
				const result = await opencode.push!.deliver(
					agentRecord({ harness: "opencode", sessionId: "ses_test" }),
					"Read this",
					"urgent",
					"Operator",
				);
				expect([
					result.ok,
					submitted,
					calls().filter((a) => a[1] === "POST"),
				]).toEqual([reply === "confirmed", 1, []]);
				if (!result.ok) expect(result.uncertain).toBe(true);
			} finally {
				close();
			}
		},
	);

	test("opencodeReply maps permissions, forms & declines", async () => {
		const perm: ServerPrompt = {
			key: "per_1",
			sessionId: "ses_1",
			kind: "permission",
			tool: "bash",
			input: {},
			prompt: null,
			sessionRules: ["bash: rm *"],
			data: { type: "permission", id: "per_1" },
		};
		const reply = (r: Partial<ServerReply>): ServerReply => ({
			decision: "deny",
			answer: null,
			note: null,
			...r,
		});
		const sent = () => {
			const [, method, path, , body] = calls()[0]!;
			return { method, path, body: body ? JSON.parse(body) : undefined };
		};
		const REPLY = "/api/session/ses_1/permission/per_1/reply";
		for (const [decision, note, want] of [
			["allow-session", null, { decision: "always" }],
			["allow-once", null, { decision: "once" }],
			[
				"deny",
				"not now",
				{ decision: "reject", message: "Denied from the Pulsar app: not now" },
			],
		] as const) {
			rmSync(log, { force: true });
			expect(await opencodeReply(perm, reply({ decision, note }))).toBe(true);
			expect(sent()).toEqual({ method: "POST", path: REPLY, body: want });
		}
		routes({ ...GOOD, [`POST ${REPLY}`]: "FAIL" });
		expect(await opencodeReply(perm, reply({ decision: "allow-once" }))).toBe(
			false,
		);

		routes(GOOD);
		const form = (await opencodePending()).find((p) => p.key === "frm_1")!;
		routes(GOOD);
		expect(
			await opencodeReply(
				form,
				reply({
					decision: "answer",
					answer: {
						kind: "question",
						answers: { q0: ["Green"], q1: ["Small", "Medium"] },
					},
				}),
			),
		).toBe(true);
		expect(sent()).toEqual({
			method: "POST",
			path: "/api/session/ses_1/form/frm_1/reply",
			body: { answer: { q0: "green", q1: ["S", "M"] } },
		});
		routes(GOOD);
		expect(await opencodeReply(form, reply({ decision: "deny" }))).toBe(true);
		expect(calls()[0]!.slice(0, 3)).toEqual([
			"api",
			"DELETE",
			`/api/session/ses_1/form/frm_1?message=${encodeURIComponent("The user declined to answer from the Pulsar app.")}`,
		]);
	});
});
