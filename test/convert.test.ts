import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { convertForCli } from "../src/convert/cli.ts";
import { convertSession } from "../src/convert/index.ts";
import { activeContext } from "../src/convert/source.ts";
import { type Common, type Format, toCommon } from "../src/convert/txcript.ts";
import { driverFor } from "../src/harnesses/index.ts";
import { withEnv, withTempDir } from "./helpers.ts";

const ID = "99112233-0000-4000-8111-123456789abc";
const at = (n: number) => new Date(Date.UTC(2027, 0, 1, 0, 0, n)).toISOString();
const jsonl = (rows: unknown[]) =>
	`${rows.map((r) => JSON.stringify(r)).join("\n")}\n`;
const PNG = "iVBORw0KGgo=";

let n = 0;
const claudeRow = (
	type: "user" | "assistant",
	uuid: string,
	parentUuid: string | null,
	content: unknown,
	extra: object = {},
) => ({
	type,
	uuid,
	parentUuid,
	sessionId: ID,
	cwd: "/src",
	timestamp: at(n++),
	message: {
		role: type,
		content,
		...(type === "assistant" && { id: `msg_${uuid}`, model: "claude-x" }),
	},
	...extra,
});
const text = (t: string) => [{ type: "text", text: t }];
const call = (id: string, command: string) => [
	{ type: "tool_use", id, name: "Bash", input: { command } },
];
const result = (id: string, content: unknown) => [
	{ type: "tool_result", tool_use_id: id, content },
];

const item = (payload: object) => ({
	timestamp: at(n++),
	type: "response_item",
	payload,
});
const said = (role: string, t: string) =>
	item({
		type: "message",
		role,
		content: [
			{ type: role === "assistant" ? "output_text" : "input_text", text: t },
		],
	});

/** One word per block: enough to compare a conversation in any format. */
function outline(c: Common): string[] {
	const names = new Map<string, string>();
	return c.messages.flatMap((m) =>
		m.content.map((b) => {
			if (b.type === "text") return `${m.role}: ${b.text}`;
			if (b.type === "tool_use") {
				names.set(b.id, String(b.tool.tool_name ?? b.tool.name));
				return `call ${names.get(b.id)}`;
			}
			if (b.type === "tool_result")
				return `result ${names.get(b.tool_use_id)}: ${
					typeof b.content === "string" ? b.content : JSON.stringify(b.content)
				}`;
			return b.type;
		}),
	);
}

const SOURCES = {
	claude: () =>
		jsonl([
			claudeRow("user", "u1", null, "Find the code"),
			claudeRow("assistant", "a0", "u1", [
				{ type: "thinking", thinking: "hm", signature: "secret-signature" },
			]),
			claudeRow("assistant", "a1", "a0", call("t1", "cat a")),
			claudeRow("user", "r1", "a1", result("t1", "code: heron-42")),
			claudeRow("assistant", "a2", "r1", text("Found it")),
		]),
	codex: () =>
		jsonl([
			{
				timestamp: at(0),
				type: "session_meta",
				payload: { id: ID, timestamp: at(0), cwd: "/src" },
			},
			said("developer", "You are Codex"),
			said("user", "# AGENTS.md instructions\n\n<INSTRUCTIONS>x"),
			said("user", "Find the code"),
			item({ type: "reasoning", summary: [], encrypted_content: "secret" }),
			item({
				type: "function_call",
				name: "Bash",
				call_id: "t1",
				arguments: '{"command":"cat a"}',
			}),
			item({
				type: "function_call_output",
				call_id: "t1",
				output: [{ type: "input_text", text: "code: heron-42" }],
			}),
			said("assistant", "Found it"),
		]),
	omp: () => {
		const row = (id: string, parentId: string | null, message: object) => ({
			type: "message",
			id,
			parentId,
			timestamp: at(n++),
			message: { timestamp: 1, ...message },
		});
		return jsonl([
			{ type: "title", v: 1, title: "t" },
			{ type: "session", version: 3, id: ID, timestamp: at(0), cwd: "/src" },
			row("1", null, { role: "user", content: text("Find the code") }),
			row("2", "1", {
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "hm", thinkingSignature: "secret" },
					{
						type: "toolCall",
						id: "t1",
						name: "bash",
						arguments: { command: "cat a" },
					},
				],
			}),
			row("3", "2", {
				role: "toolResult",
				toolCallId: "t1",
				toolName: "bash",
				content: text("code: heron-42"),
				isError: false,
			}),
			row("4", "3", { role: "assistant", content: text("Found it") }),
		]);
	},
};
const FORMAT: Record<string, Format> = {
	claude: "claude_code",
	codex: "codex",
	omp: "pi",
	pi: "pi",
};

test("each harness continues the conversation of each other one, and can find the new session", () =>
	withTempDir("pulsar-convert-", async (root) => {
		const cwd = join(root, "project");
		mkdirSync(cwd);
		for (const from of Object.keys(SOURCES) as (keyof typeof SOURCES)[]) {
			const source = join(root, `${from}.jsonl`);
			writeFileSync(source, SOURCES[from]());
			const before = readFileSync(source, "utf8");
			for (const to of ["claude", "codex", "pi", "omp"]) {
				const agent = join(root, `agent-${from}-${to}`);
				mkdirSync(agent);
				writeFileSync(
					join(agent, "config.yml"),
					"modelRoles:\n  smol: a/b\n  default: lab/local/model\n",
				);
				await withEnv(
					{
						HOME: root,
						CLAUDE_CONFIG_DIR: join(root, "claude"),
						CODEX_HOME: join(root, "codex"),
						PI_CODING_AGENT_DIR: agent,
					},
					async () => {
						const made = await convertSession({ from, to, file: source, cwd });
						const written = readFileSync(made.file, "utf8");
						expect(written).not.toContain("secret");
						expect(outline(toCommon(written, FORMAT[to]!))).toEqual([
							"user: Find the code",
							"call Bash",
							"result Bash: code: heron-42",
							"assistant: Found it",
						]);
						if (process.platform !== "win32")
							expect(statSync(made.file).mode & 0o777).toBe(0o600);
						expect(
							await driverFor(to)!.readSession!(made.sessionId),
						).toMatchObject({ cwd, sessionFile: made.file });
						if (to === "omp") expect(written).toContain('"provider":"lab"');
					},
				);
			}
			expect(readFileSync(source, "utf8")).toBe(before);
		}
	}));

const claudeOutline = (rows: unknown[]) =>
	outline(
		toCommon(activeContext(jsonl(rows), "claude_code").text, "claude_code"),
	);

test("a Claude Code source gives its active branch, with parallel results", () => {
	expect(
		claudeOutline([
			claudeRow("user", "u1", null, "go"),
			claudeRow("assistant", "x1", "u1", text("abandoned")),
			claudeRow("assistant", "a1", "u1", call("t1", "a"), {}),
			claudeRow("assistant", "a2", "a1", call("t2", "b")),
			claudeRow("user", "r1", "a1", result("t1", "one")),
			claudeRow("user", "r2", "a2", result("t2", "two")),
			claudeRow("user", "s1", "a2", "subagent", { isSidechain: true }),
			claudeRow("assistant", "a3", "r2", text("done")),
		]),
	).toEqual([
		"user: go",
		"call Bash",
		"call Bash",
		"result Bash: one",
		"result Bash: two",
		"assistant: done",
	]);
});

test("a compacted Claude Code source gives its summary, the kept messages and the rest", () => {
	expect(
		claudeOutline([
			claudeRow("user", "u1", null, "old"),
			claudeRow("assistant", "a1", "u1", text("kept")),
			{
				type: "system",
				subtype: "compact_boundary",
				uuid: "b",
				parentUuid: null,
				logicalParentUuid: "a1",
				compactMetadata: { preservedMessages: { uuids: ["a1"] } },
			},
			claudeRow("user", "s", "b", "summary", { isCompactSummary: true }),
			claudeRow("user", "u2", "s", "new"),
		]),
	).toEqual(["user: summary", "assistant: kept", "user: new"]);
});

test("a Codex source keeps images, follows rollbacks, and reads past an encrypted compaction", () => {
	const active = activeContext(
		jsonl([
			said("user", "first"),
			item({
				type: "custom_tool_call_output",
				call_id: "t1",
				output: [
					{ type: "input_text", text: "shot" },
					{ type: "input_image", image_url: `data:image/png;base64,${PNG}` },
				],
			}),
			{
				timestamp: at(n++),
				type: "compacted",
				payload: {
					replacement_history: [{ type: "compaction", encrypted_content: "x" }],
				},
			},
			said("user", "second"),
			{
				timestamp: at(n++),
				type: "event_msg",
				payload: { type: "thread_rolled_back", num_turns: 1 },
			},
			said("user", "third"),
		]),
		"codex",
	);
	expect(active.images.get("t1")).toHaveLength(1);
	expect(active.text).toContain("first");
	expect(active.text).not.toContain("second");
	expect(active.text).toContain("third");
});

test("a Codex thread that continues on a later day keeps the older part only up to its fork", () =>
	withTempDir("pulsar-convert-", async (root) => {
		const started = new Date(2026, 11, 11, 12);
		const time = started.getTime().toString(16).padStart(12, "0");
		const id = `${time.slice(0, 8)}-${time.slice(8)}-7000-8000-000000000001`;
		const day = (d: string) => join(root, "codex/sessions/2026/12", d);
		for (const d of ["11", "14"]) mkdirSync(day(d), { recursive: true });
		const older = jsonl([said("user", "the older part")]);
		writeFileSync(
			join(day("11"), `rollout-01-${id}.jsonl`),
			older + jsonl([said("user", "after the fork")]),
		);
		const file = join(day("14"), `rollout-02-${id}_${ID}.jsonl`);
		writeFileSync(
			file,
			jsonl([
				{
					timestamp: at(0),
					type: "session_meta",
					payload: {
						id,
						cwd: root,
						history_base: {
							thread_id: id,
							end_byte_offset: Buffer.byteLength(older),
						},
					},
				},
				said("user", "the new part"),
			]),
		);
		await withEnv(
			{
				CODEX_HOME: join(root, "codex"),
				CLAUDE_CONFIG_DIR: join(root, "claude"),
			},
			async () => {
				const made = await convertSession({
					from: "codex",
					to: "claude",
					file,
					cwd: root,
				});
				expect(
					outline(toCommon(readFileSync(made.file, "utf8"), "claude_code")),
				).toEqual(["user: the older part", "user: the new part"]);
			},
		);
	}));

test("pulsar handoff --to resumes the converted session in the other harness", () =>
	withTempDir("pulsar-convert-", async (root) => {
		const folder = join(root, "claude/projects/-src");
		mkdirSync(folder, { recursive: true });
		writeFileSync(join(folder, `${ID}.jsonl`), SOURCES.claude());
		await withEnv(
			{
				CLAUDE_CONFIG_DIR: join(root, "claude"),
				CODEX_HOME: join(root, "codex"),
			},
			async () => {
				const go = (address: string, to: string, note?: string) =>
					convertForCli(address, "/src", to, root, note);
				expect(await go(`agent:claude:${ID}`, "codex", " go on ")).toEqual([
					"codex",
					"resume",
					expect.stringMatching(/^[0-9a-f-]{36}$/),
					"go on",
				]);
				expect(await go(`claude:${ID}`, "opencode")).toBeNull();
				expect(await go(`far/claude:${ID}`, "codex")).toBeNull();
				expect(
					await go("claude:99112233-0000-4000-8111-000000000000", "codex"),
				).toBeNull();
			},
		);
	}));

test("an interrupted tool call gets a result, and a picture in a result stays", () =>
	withTempDir("pulsar-convert-", async (root) => {
		const source = join(root, "s.jsonl");
		writeFileSync(
			source,
			jsonl([
				claudeRow("user", "u1", null, "go"),
				claudeRow("assistant", "a1", "u1", call("t1", "shot")),
				claudeRow(
					"user",
					"r1",
					"a1",
					result("t1", [
						{ type: "text", text: "ok" },
						{
							type: "image",
							source: { type: "base64", media_type: "image/png", data: PNG },
						},
					]),
				),
				claudeRow("assistant", "a2", "r1", call("t2", "sleep")),
			]),
		);
		await withEnv({ CODEX_HOME: join(root, "codex") }, async () => {
			mkdirSync(join(root, "codex"));
			writeFileSync(
				join(root, "codex/config.toml"),
				'model_provider = "proxy"\n[profiles.x]\nmodel_provider = "other"\n',
			);
			const made = await convertSession({
				from: "claude",
				to: "codex",
				file: source,
				cwd: root,
			});
			const written = readFileSync(made.file, "utf8");
			expect(written).toContain(PNG);
			expect(written).toContain("was interrupted");
			expect(JSON.parse(written.split("\n")[0]!).payload).toMatchObject({
				id: made.sessionId,
				cwd: root,
				model_provider: "proxy",
			});
		});
	}));
