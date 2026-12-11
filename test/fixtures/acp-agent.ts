import { spawn } from "node:child_process";
import { unlinkSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { JPEG_BASE64, PNG_BASE64 } from "./acp-image-samples.ts";
import { SAMPLE_PDF } from "./sample-pdf.ts";

type Obj = Record<string, unknown>;
const pdfB64 = Buffer.from(SAMPLE_PDF).toString("base64");
const pdfRes = {
	type: "resource",
	resource: {
		uri: "file:///fixture/field-guide.pdf",
		mimeType: "application/pdf",
		blob: pdfB64,
	},
} as const;
const pdfLink = {
	type: "resource_link",
	name: "field-guide.pdf",
	mimeType: "application/pdf",
	uri: `data:application/pdf;base64,${pdfB64}`,
} as const;
const mode = process.env.ACP_FIXTURE_MODE ?? "";
const ocSteerVer = mode.match(/^opencode-steering-(.+)$/)?.[1];
const steerFallback = (
	{
		"omp-steer-fallback": "omp",
		"mistral-vibe-steer-fallback": "vibe",
		"goose-steer-fallback": "goose",
	} as const
)[mode];
const fallbackRun = "run_11111111-1111-4111-8111-111111111111";
const providerArchive = mode.startsWith("provider-archive");
const loadOnly = [
	"load",
	"wrong-load",
	"process-local-load",
	"vibe-detached",
].includes(mode);
const sid = ocSteerVer
	? `fixture/opencode-${ocSteerVer}`
	: providerArchive
		? mode === "provider-archive-cap"
			? "fixture/provider-archive-cap"
			: "fixture/provider-archive"
		: mode.startsWith("launch-settings")
			? mode === "launch-settings-drift"
				? "fixture/drift"
				: "fixture/configured"
			: "fixture/acp";
const childSid = "11111111-1111-4111-8111-111111111111";
const grandSid = "fixture/grandchild";

const sendRpc = (m: object) =>
	process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
const reply = (id: number, result: unknown) => sendRpc({ id, result });
const rpcErr = (id: number, code: number, message: string, data?: unknown) =>
	sendRpc({
		id,
		error: { code, message, ...(data !== undefined && { data }) },
	});
const emit = (method: string, params: unknown, id?: number) =>
	sendRpc({ method, params, id });
const emitU = (target: string, sessionUpdate: string, u: Obj = {}) =>
	emit("session/update", {
		sessionId: target,
		update: { sessionUpdate, ...u },
	});
const emitChunk = (t: string, kind: string, c: unknown, messageId?: string) =>
	emitU(t, kind, {
		...(messageId && { messageId }),
		content: typeof c === "string" ? { type: "text", text: c } : c,
	});
const emitMedia = (
	t: string,
	kind: string,
	items: unknown[],
	msgId?: string,
) => {
	for (const x of items) emitChunk(t, kind, x, msgId);
};
const emitPerm = (
	t: string,
	id: number,
	toolCall: Obj,
	opts: Array<[string, string, string]>,
) =>
	emit(
		"session/request_permission",
		{
			sessionId: t,
			toolCall,
			options: opts.map(([optionId, kind, name]) => ({ optionId, kind, name })),
		},
		id,
	);
const update = (text: string, t = sid, msgId?: string) =>
	emitChunk(t, "agent_message_chunk", text, msgId);
const endTurn = (id: number, stopReason = "end_turn") =>
	reply(id, { stopReason });
const say = (id: number, text: string) => {
	update(text);
	endTurn(id);
};

let mcp: ReturnType<typeof spawn> | undefined;
let mcpResult: ((text: string) => void) | undefined;
let promptId: number | undefined;
let stopBehav: string | undefined;
const ID = {
	perm: 987,
	qPerm: 988,
	form: 989,
	detached: 990,
	childPerm: 991,
	childWait: 992,
	childQ: 993,
	stranger: 994,
	foreign: 995,
};
let curMode = "ask";
let curModel: string | undefined;
let curEffort = "low";
let collab = "default";
const modes = () => ({
	currentModeId: curMode,
	availableModes: [
		{ id: "ask", name: "Ask" },
		{ id: "plan-v2", name: "Plan" },
	],
});
const sel = <T>(
	id: string,
	name: string,
	category: string,
	cur: string,
	options: T[],
) => ({
	id,
	name,
	category,
	type: "select",
	currentValue: cur,
	options,
});
const modelOpt = () =>
	sel(
		"fixture.model",
		"Model",
		"model",
		curModel ?? (curMode === "ask" ? "fixture-base" : "fixture-plan"),
		[
			{
				group: "models",
				name: "Fixture models",
				options: [
					{ value: "fixture-base", name: "Base" },
					{ value: "fixture-plan", name: "Planner" },
				],
			},
		],
	);
const effortOpt = () =>
	sel("fixture.thinking", "Reasoning", "thought_level", curEffort, [
		{ value: "low", name: "Low" },
		{ value: "high", name: "High" },
	]);
const collabOpt = () =>
	sel(
		"fixture.collaboration",
		"Collaboration mode",
		"collaboration_mode",
		collab,
		[
			{ value: "default", name: "Default" },
			{ value: "plan", name: "Plan" },
		],
	);
const selectors = () => [modelOpt(), effortOpt(), collabOpt()];
const config = () => [
	...selectors(),
	sel("fixture.mode", "Session mode", "mode", curMode, [
		{
			group: "modes",
			name: "Modes",
			options: [
				{ value: "ask", name: "Ask" },
				{ value: "plan-v2", name: "Plan" },
			],
		},
	]),
];

if (mode === "launch-settings-drift") {
	const clear = () => emitU(sid, "config_option_update", { configOptions: [] });
	const base = () => {
		curModel = "fixture-base";
		emitU(sid, "config_option_update", { configOptions: selectors() });
	};
	if (process.platform === "win32") {
		setInterval(() => {
			for (const [f, fn] of [
				[".acp-drift-clear", clear],
				[".acp-drift-base", base],
			] as const) {
				try {
					unlinkSync(f);
					fn();
				} catch {}
			}
		}, 25).unref();
	} else {
		process.on("SIGUSR2", clear);
		process.on("SIGUSR1", base);
	}
}

const INIT_INFO: Record<string, object> = {
	"process-local-load": {
		agentInfo: { name: "deepagents-acp", version: "0.0.1" },
	},
	"vibe-detached": {
		agentInfo: { name: "@mistralai/mistral-vibe", version: "3.1.5" },
	},
	"antigravity-overlap": {
		agentInfo: { name: "Antigravity ACP Server", version: "1.5.20" },
	},
	"omp-steer-fallback": {
		agentInfo: { name: "omp", version: "19.1.1" },
		_meta: { steering: { supported: true } },
	},
	"mistral-vibe-steer-fallback": {
		agentInfo: { name: "@mistralai/mistral-vibe", version: "3.1.5" },
		_meta: { "pulsar.vibe.activeSteer": true },
	},
	"goose-steer-fallback": { agentInfo: { name: "goose", version: "1.61.1" } },
	steer: {
		agentInfo: { name: "@agentclientprotocol/codex-acp", version: "2.12.0" },
		_meta: { steering: { supported: true } },
	},
};
const CHILD_PERMS: Array<[string, string, string]> = [
	["child-allow", "allow_once", "Allow once"],
	["child-deny", "reject_once", "Deny"],
];

function emitArchive(id: number) {
	for (const [k, m, t] of [
		["user_message_chunk", "u1", "Provider archive question"],
		["agent_thought_chunk", "t1", "Provider archive thought"],
		["agent_message_chunk", "a1", "Provider archive "],
		["agent_message_chunk", "a1", "answer"],
	] as const)
		emitChunk(sid, k, t, m);
	emitU(sid, "compaction_summary_chunk", {
		compactionId: "archive-summary",
		content: { type: "text", text: "Archive context" },
	});
	emitU(sid, "compaction_update", {
		compactionId: "archive-summary",
		status: "completed",
	});
	emitMedia(
		sid,
		"user_message_chunk",
		[
			{
				type: "resource",
				resource: { uri: "file:///notes", text: "Attached notes" },
			},
			{ type: "image", data: "QUJD".repeat(300_000), mimeType: "image/png" },
			{
				type: "resource_link",
				name: "report",
				uri: "data:text/plain;base64,cHJpdmF0ZQ==",
			},
		],
		"attachments",
	);
	emitMedia(
		sid,
		"user_message_chunk",
		[
			{ type: "text", text: "Saved photo" },
			{ type: "image", data: JPEG_BASE64, mimeType: "image/jpeg" },
			pdfLink,
		],
		"saved-image",
	);
	emitU(sid, "subagent_update", {
		sessionId: "image-child",
		title: "Saved diagram",
		state: { state: "idle" },
	});
	emitMedia(
		"image-child",
		"agent_message_chunk",
		[{ type: "image", mimeType: "image/png", data: PNG_BASE64 }, pdfRes],
		"saved-diagram",
	);
	if (mode === "provider-archive-load")
		emitChunk(
			"image-child",
			"agent_message_chunk",
			"c".repeat(1_100_000),
			"oversized-child-history",
		);
	update("Wrong archive data", "fixture/unrelated");
	emitU(sid, "tool_call", {
		toolCallId: "archive-tool",
		title: "Saved tool",
		status: "in_progress",
	});
	emitU(sid, "tool_call_update", {
		toolCallId: "archive-tool",
		status: "completed",
		rawOutput: "Provider archive tool result",
	});
	for (let i = 0; i < 225; i++) {
		emitChunk(
			sid,
			"user_message_chunk",
			`Archive question ${i}`,
			`user_message_chunk-${i}`,
		);
		emitChunk(
			sid,
			"agent_message_chunk",
			`Archive answer ${i}`,
			`agent_message_chunk-${i}`,
		);
	}
	if (mode !== "provider-archive-cap")
		update(`Oversized history chunk ${"z".repeat(1_100_000)}`);
	emitChunk(sid, "user_message_chunk", "Final archive question");
	update("Final archive answer");
	if (mode === "provider-archive-cap")
		for (let i = 0; i < 20; i++)
			update("x".repeat(900_000), sid, "long-answer");
	reply(id, {
		...(mode === "provider-archive-mismatch" && { sessionId: "other" }),
		modes: modes(),
	});
}

function emitChild() {
	update("Unannounced text", childSid);
	emitU(sid, "subagent_update", {
		sessionId: childSid,
		title: "Fixture child",
		cwd: `${process.cwd()}/child-worktree`,
		capabilities: { cancel: {} },
		state: { state: "requires_action" },
	});
	emitU(sid, "session_info_update", {
		title: "Updated conversation title",
		_meta: { name: "spoofed-name" },
	});
	emitU(sid, "session_info_update", { updatedAt: "2026-11-25T00:00:00Z" });
	emitU(childSid, "session_info_update", { title: "Child subject" });
	emitU(childSid, "config_option_update", {
		configOptions: [{ ...modelOpt(), currentValue: "fixture-plan" }],
	});
	for (const [target, label] of [
		[sid, "Root step"],
		[childSid, "Child step"],
		["unannounced-session", "Foreign step"],
	] as const)
		for (const status of ["pending", "completed", "completed"])
			emitU(target, "plan", {
				entries: [{ content: label, priority: "high", status }],
			});
	emitU("unannounced-session", "session_info_update", {
		title: "Wrong subject",
	});
	for (const status of ["in_progress", "completed"])
		emitU(sid, "compaction_update", { compactionId: "summary-1", status });
	emitU(sid, "notice", {
		severity: "warning",
		title: "Temporary provider warning",
	});
	emitU(childSid, "subagent_update", {
		sessionId: grandSid,
		title: "Fixture grandchild",
		state: { state: "running" },
	});
	emitU(grandSid, "subagent_update", {
		sessionId: childSid,
		title: "Wrong parent",
	});
	for (const [t, mId, from, to, txt] of [
		[childSid, "from-parent", sid, childSid, "Work for child"],
		[grandSid, "unrelated-transcript", sid, childSid, "Wrong transcript"],
		[grandSid, "partial-participants", undefined, grandSid, "Unlinked task"],
		[sid, "from-child", childSid, sid, "Status for parent"],
	] as const)
		emitU(t, "session_message", {
			messageId: mId,
			...(from && { senderSessionId: from }),
			recipientSessionId: to,
			content: [{ type: "text", text: txt }],
		});
	emitChunk(
		childSid,
		"agent_message_chunk",
		{ type: "image", mimeType: "image/png", data: PNG_BASE64 },
		"child-drawing",
	);
	for (const part of ["Exact ", "child reply"])
		update(part, childSid, "child-reply");
	emitU(childSid, "tool_call", {
		toolCallId: String(ID.childWait),
		title: "Buffered child action",
		rawInput: { operation: "exact-child" },
	});
	for (const [reqId, target, title] of [
		[ID.childPerm, childSid, "Fixture child permission"],
		[ID.childWait, childSid, "Fixture child cancellable permission"],
		[ID.stranger, "unannounced-session", "Unannounced permission"],
	] as const) {
		emitPerm(
			reqId === ID.childPerm ? sid : target,
			reqId,
			{
				title,
				toolCallId:
					reqId === ID.childPerm
						? `${target}:22222222-2222-4222-8222-222222222222`
						: String(reqId),
				...(reqId !== ID.childWait && {
					rawInput: { operation: "fixture-only" },
				}),
			},
			CHILD_PERMS,
		);
	}
	emitPerm(
		sid,
		ID.foreign,
		{
			title: "Foreign namespaced permission",
			toolCallId:
				"55555555-5555-4555-8555-555555555555:22222222-2222-4222-8222-222222222222",
			rawInput: { operation: "must not use the parent" },
		},
		CHILD_PERMS,
	);
	emit(
		"elicitation/create",
		{
			sessionId: grandSid,
			mode: "form",
			message: "Pick a fixture",
			requestedSchema: {
				type: "object",
				required: ["value"],
				properties: { value: { type: "string", enum: ["Grandchild answer"] } },
			},
		},
		ID.childQ,
	);
	update("Parent is still working");
}

type PromptBlock = { type: string; mimeType: string; data: string };
const PROMPTS: Array<
	[
		string,
		(id: number, text: string, prompt: PromptBlock[]) => void | Promise<void>,
	]
> = [
	[
		"fixture-unobserved-cancel",
		(id) => {
			promptId = undefined;
			endTurn(id, "cancelled");
		},
	],
	[
		"fixture-return-preview",
		(id) => {
			emitMedia(
				sid,
				"agent_message_chunk",
				[
					{ type: "text", text: "Photo from ACP" },
					pdfRes,
					{ type: "image", data: PNG_BASE64, mimeType: "image/png" },
					{ type: "image", data: JPEG_BASE64, mimeType: "image/jpeg" },
					{
						type: "image",
						data: "ZmlsZTovLy9ldGMvcGFzc3dk",
						mimeType: "image/png",
					},
				],
				"preview",
			);
			emitU(sid, "tool_call", {
				toolCallId: "root-image-tool",
				title: "Preview tool",
				kind: "read",
				status: "completed",
				content: [
					{ type: "content", content: pdfLink },
					{
						type: "content",
						content: { type: "image", mimeType: "image/png", data: PNG_BASE64 },
					},
				],
			});
			endTurn(id);
		},
	],
	[
		"fixture-image-content",
		(id, _t, p) =>
			say(
				id,
				`Fixture image blocks ${JSON.stringify(p.slice(1).map((b) => [b.type, b.mimeType, Buffer.from(b.data, "base64").toString("hex")]))}`,
			),
	],
	[
		"fixture-first-settings",
		(id) =>
			say(
				id,
				`First prompt used ${modelOpt().currentValue} with ${curEffort} reasoning`,
			),
	],
	[
		"/model fixture-base",
		(id) => say(id, "Fixture received model syntax as prompt text"),
	],
	["fixture-idle-wake", (id) => say(id, "Fixture woke from idle")],
	[
		"fixture-uncertain-prompt",
		(id, t) =>
			rpcErr(
				id,
				t.includes("custom-error") ? -32099 : -32603,
				"Fixture lost the result after accepting input",
			),
	],
	["fixture-rejected", (id) => rpcErr(id, -32602, "Fixture prompt rejected")],
	[
		"fixture-stop-behavior-",
		(_id, t) => {
			stopBehav = t.match(
				/fixture-stop-behavior-(ignored|natural|delayed)/,
			)?.[1];
			update(`Prepared Stop test ${stopBehav}`);
		},
	],
	["fixture-hold", () => update("Holding")],
	["fixture-child", () => emitChild()],
	[
		"fixture-vibe-schedule",
		(id) => {
			endTurn(id);
			promptId = undefined;
			setTimeout(() => {
				emitChunk(sid, "user_message_chunk", "Scheduled fixture prompt");
				update("Scheduled fixture ");
				emitU(sid, "usage_update", { used: 42, size: 1024 });
				update("reply");
				emitU(sid, "tool_call", {
					toolCallId: "vibe-scheduled-permission",
					title: "Check fixture workspace",
					status: "pending",
					rawInput: { path: "fixture.txt" },
				});
				emitPerm(
					sid,
					ID.detached,
					{ toolCallId: "vibe-scheduled-permission" },
					[
						["allow", "allow_once", "Allow once"],
						["deny", "reject_once", "Reject once"],
					],
				);
			}, 60);
		},
	],
	[
		"fixture-detached",
		(id, t) => {
			emitU(sid, "tool_call", {
				toolCallId: "late-tool",
				title: "Background watcher",
				status: "in_progress",
			});
			emitU(sid, "tool_call_update", {
				toolCallId: "late-tool",
				rawOutput: "Buffered background result",
			});
			endTurn(id);
			promptId = undefined;
			setTimeout(() => {
				update("Foreign detached content", "unrelated-session");
				emitU(sid, "tool_call_update", {
					toolCallId: "late-tool",
					status: "completed",
				});
				if (!t.includes("request-only")) update("Detached says ");
				emitPerm(
					sid,
					ID.detached,
					{
						toolCallId: "interaction_detached",
						title: "Choose after the turn",
					},
					[
						["late-yes", "allow_once", "Yes"],
						["late-no", "reject_once", "No"],
					],
				);
			}, 60);
		},
	],
	[
		"fixture-legacy-question",
		() =>
			emitPerm(
				sid,
				ID.qPerm,
				{ toolCallId: "interaction_fixture", title: "Which branch?" },
				[
					["a", "allow_once", "Stable"],
					["b", "reject_once", "Preview"],
				],
			),
	],
	[
		"fixture-form-question",
		() =>
			emit(
				"elicitation/create",
				{
					sessionId: sid,
					mode: "form",
					message: "Pick the environment and a reason",
					requestedSchema: {
						type: "object",
						required: ["env", "reason", "repeats", "confirm"],
						properties: {
							env: {
								type: "string",
								title: "Environment",
								oneOf: [{ const: "prod", title: "Production" }],
							},
							reason: { type: "string", title: "Reason" },
							repeats: { type: "integer", title: "Repeats", minimum: 1 },
							confirm: { type: "boolean", title: "Confirm" },
							extra: { type: "string", title: "Extra notes" },
							flags: {
								type: "array",
								title: "Flags",
								items: { type: "string", enum: ["trace", "profile"] },
							},
						},
					},
				},
				ID.form,
			),
	],
	["fixture-next-turn", (id) => say(id, "Queued turn ran")],
	["fixture-normal-while-busy", (id) => say(id, "Normal turn ran separately")],
	[
		"fixture-plan-review",
		() =>
			emitPerm(
				sid,
				ID.perm,
				{
					title: "Implement this plan?",
					kind: "switch_mode",
					toolCallId: "plan-review:fixture",
					rawInput: { plan: "# Fixture plan\n\nWrite a local test." },
				},
				[
					["implement_plan", "allow_once", "Implement plan"],
					["revise_plan", "reject_once", "Revise plan"],
				],
			),
	],
	[
		"fixture-permission",
		(_id, t) => {
			const byId = t.includes("fixture-permission-id");
			if (byId)
				emitU(sid, "tool_call", {
					toolCallId: "test",
					title: "Buffered root action",
					rawInput: { command: "fixture-only" },
				});
			emitPerm(
				sid,
				ID.perm,
				{
					title: "Fixture action",
					toolCallId: "test",
					...(t.includes("fixture-permission-diff")
						? {
								kind: "edit",
								content: [
									{
										type: "diff",
										path: "fixture.txt",
										oldText: null,
										newText: "approved content",
									},
								],
							}
						: byId
							? {}
							: { rawInput: { command: "true" } }),
				},
				[
					["allow", "allow_once", "Allow"],
					...(t.includes("fixture-permission-always")
						? [
								[
									"allow-session",
									"allow_always",
									"Always allow in session",
								] as [string, string, string],
							]
						: []),
					["deny", "reject_once", "Deny"],
				],
			);
		},
	],
	[
		"fixture-long-result",
		(id) => {
			update("A".repeat(32 * 1024 - 1));
			update(`🚀${"B".repeat(40 * 1024)}`);
			update("end-of-reply");
			emitU(sid, "tool_call", { toolCallId: "read", title: "Read file" });
			emitU(sid, "tool_call_update", {
				toolCallId: "read",
				status: "in_progress",
				locations: [{ path: "fixture.ts" }],
				rawInput: { offset: 4 },
				content: [
					{ type: "content", content: { type: "text", text: "file contents" } },
				],
			});
			emitU(sid, "tool_call_update", {
				toolCallId: "read",
				status: "completed",
			});
			emitU(sid, "tool_call", {
				toolCallId: "write",
				title: "Edit file",
				status: "completed",
				content: [
					{ type: "diff", path: "file.ts", oldText: "old", newText: "new" },
				],
			});
			endTurn(id);
		},
	],
	[
		"fixture-tools",
		(id) => {
			mcpResult = (m) => say(id, m);
			mcp?.stdin?.write(
				`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "set_identity", arguments: {} } })}\n`,
			);
		},
	],
];

for await (const line of createInterface({ input: process.stdin })) {
	const { id, method, params, result } = JSON.parse(line);
	switch (method) {
		case "initialize":
			for (const [ok, msg] of [
				[
					params.clientCapabilities.elicitation?.form,
					"Fixture expected form capability",
				],
				[params.clientCapabilities.plan, "Missing plan capability"],
				[
					params.clientCapabilities.subagents,
					"Fixture expected exposed subagent support",
				],
			])
				if (!ok) throw new Error(msg as string);
			reply(id, {
				protocolVersion: 1,
				...(INIT_INFO[mode] ?? {}),
				...(ocSteerVer && {
					agentInfo: { name: "OpenCode", version: ocSteerVer },
					_meta: { steering: { supported: true } },
				}),
				agentCapabilities:
					mode === "unsupported"
						? {}
						: {
								promptCapabilities: { image: mode !== "load" },
								loadSession: loadOnly || providerArchive,
								sessionCapabilities: loadOnly ? {} : { resume: {}, close: {} },
							},
			});
			break;
		case "session/new":
		case "session/resume":
		case "session/load": {
			if (providerArchive) {
				if (
					method !==
					(mode === "provider-archive-resume"
						? "session/resume"
						: "session/load")
				)
					throw new Error("Fixture expected provider archive load or resume");
				emitArchive(id);
				break;
			}
			if (mode === "vibe-detached" && method !== "session/new") {
				if (method !== "session/load")
					throw new Error("Fixture expected session/load");
				emitChunk(sid, "user_message_chunk", "Scheduled prompt from history");
				update("Scheduled reply from history");
			}
			if (mode === "invalid-id") {
				reply(id, { sessionId: { invalid: true } });
				break;
			}
			if (method !== "session/new" && params.sessionId !== sid)
				throw new Error("Fixture session id mismatch");
			if (mode === "resume" && method !== "session/resume")
				throw new Error("Fixture expected session/resume");
			if (mode === "load" && method !== "session/load")
				throw new Error("Fixture expected session/load");
			if (mode === "wrong-resume" || mode === "wrong-load") {
				if (
					method !==
					(mode === "wrong-resume" ? "session/resume" : "session/load")
				)
					throw new Error("A saved session must not start a new conversation");
				reply(id, { sessionId: "another-session" });
				break;
			}
			const spec = params.mcpServers.find(
				(x: { name: string }) => x.name === "pulsar",
			);
			if (!spec)
				throw new Error("Pulsar MCP was not passed to the ACP session");
			const child = spawn(spec.command, spec.args, {
				env: {
					...process.env,
					...Object.fromEntries(
						spec.env.map(({ name, value }: { name: string; value: string }) => [
							name,
							value,
						]),
					),
				},
				stdio: ["pipe", "pipe", "inherit"],
			});
			mcp = child;
			child.stdin.write(
				`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "fixture", version: "1" } } })}\n`,
			);
			createInterface({ input: child.stdout }).on("line", (message) => {
				const data = JSON.parse(message);
				if (data.id === 1) {
					if (method === "session/load" && mode !== "vibe-detached") {
						for (let i = 0; i < 201; i++) update("Previously recorded");
						for (let i = 0; i <= 200; i++)
							emitU(sid, "plan_update", {
								plan: {
									type: "markdown",
									planId: "restore",
									content: `Loaded plan revision ${i}`,
								},
							});
						emitU(sid, "usage_update", { used: 511, size: 4096 });
					}
					emitU(sid, "session_info_update", {
						title: "Early conversation title",
					});
					emitU(sid, "available_commands_update", {
						availableCommands: [
							...(mode === "steer"
								? [
										{ name: "model", description: "Native model menu" },
										{
											name: "effort",
											description: "Native reasoning effort",
											input: { hint: "status" },
										},
									]
								: []),
							{
								name: "fixture-command",
								description: "Run the fixture command",
								input: { hint: "details" },
							},
							{
								name: "skill:fixture-native-skill",
								description: "Run the advertised skill",
							},
						],
					});
					reply(id, {
						...(method === "session/new" && { sessionId: sid }),
						modes: modes(),
						configOptions: mode === "resume" ? config() : selectors(),
					});
				}
				if (data.id === 2) mcpResult?.(data.result.content[0].text);
			});
			break;
		}
		case "session/set_mode":
			if (mode === "resume")
				throw new Error("Fixture expected config mode selection");
			curMode = params.modeId;
			emitU(sid, "current_mode_update", { currentModeId: curMode });
			reply(id, {});
			break;
		case "session/set_config_option":
			if (params.configId === "fixture.model") {
				if (
					!modelOpt().options[0]?.options.some(
						({ value }) => value === params.value,
					)
				)
					throw new Error("Unknown ACP model sent to provider");
				curModel = params.value;
			} else if (params.configId === "fixture.thinking") {
				if (!effortOpt().options.some(({ value }) => value === params.value))
					throw new Error("Unexpected reasoning effort");
				curEffort = params.value;
				if (mode === "launch-settings-conflict") curModel = "fixture-base";
			} else if (params.configId === "fixture.collaboration") {
				if (params.value !== "default" && params.value !== "plan")
					throw new Error("Unexpected collaboration mode");
				collab = params.value;
			} else {
				if (mode !== "resume" || params.configId !== "fixture.mode")
					throw new Error("Fixture expected legacy mode selection");
				curMode = params.value;
			}
			reply(id, { configOptions: mode === "resume" ? config() : selectors() });
			break;
		case "session/prompt": {
			const text = params.prompt[0]?.text as string;
			if (steerFallback) {
				if (text?.includes("fallback-initial")) {
					promptId = id;
					if (steerFallback === "goose")
						emitU(sid, "session_info_update", {
							_meta: { goose: { activeRunId: fallbackRun } },
						});
				} else if (text?.includes("fallback-urgent") && promptId === undefined)
					say(id, "Urgent delivered as new prompt");
				else throw new Error("Unexpected fallback fixture prompt");
				break;
			}
			if (mode === "antigravity-overlap") {
				if (text?.includes("fixture-initial")) {
					if (promptId !== undefined)
						throw new Error("Original prompt replayed");
					promptId = id;
					update("Original model request active");
				} else if (text?.includes("fixture-urgent")) {
					if (promptId === undefined)
						throw new Error("Urgent prompt didn't overlap");
					void fetch(process.env.ACP_FIXTURE_STEER_GATE!).then(() => {
						promptId = undefined;
						say(id, "Urgent reply complete");
					});
					endTurn(promptId);
					update("Original response settled");
				} else {
					if (promptId !== undefined || !text?.includes("fixture-next"))
						throw new Error(
							"Unexpected prompt before Antigravity steering settled",
						);
					say(id, "Next turn complete");
				}
				break;
			}
			promptId = id;
			const attachment = /^Attached: (.+) \(text\/plain, \d+ B\)$/m.exec(
				text,
			)?.[1];
			const matched = PROMPTS.find(([needle]) => text.includes(needle));
			if (matched) await matched[1](id, text, params.prompt);
			else if (attachment) say(id, await readFile(attachment, "utf8"));
			else if (text === "/effort" || text === "/effort status")
				say(id, `Fixture native effort command called: ${curEffort}`);
			else if (text === "/model")
				say(id, "Fixture native model command called");
			else if (text.startsWith("/fixture-command"))
				say(id, "Fixture command called");
			else if (text.startsWith("/skill:fixture-native-skill"))
				say(id, "Fixture received native skill syntax");
			else if (text.startsWith("Read the installed Antigravity skill at ")) {
				const path =
					/^Read the installed Antigravity skill at (".*") and follow its instructions\./.exec(
						text,
					)?.[1];
				if (
					!path ||
					!(await readFile(JSON.parse(path), "utf8")).includes(
						"Fixture skill instructions.",
					)
				)
					throw new Error(
						"Fixture skill prompt did not reference the installed skill",
					);
				say(
					id,
					`Fixture read installed skill: ${text.split("\n\nUser request: ")[1] ?? ""}`,
				);
			} else {
				update("Fixture ");
				update("ready");
				emitU(sid, "usage_update", {
					used: 120,
					size: 4096,
					cost: { amount: 0.003, currency: "USD" },
				});
				endTurn(id);
			}
			break;
		}
		case "_goose/unstable/session/steer":
		case "_pulsar/vibe/steer":
		case "_session/steering": {
			if (steerFallback) {
				if (
					promptId === undefined ||
					!params.prompt[0]?.text.includes("fallback-urgent")
				)
					throw new Error("Fixture expected a run-scoped urgent delivery");
				if (steerFallback === "goose") {
					if (
						method !== "_goose/unstable/session/steer" ||
						params.expectedRunId !== fallbackRun
					)
						throw new Error("Fixture expected exact Goose run");
					rpcErr(id, -32602, "Invalid params", "no active run to steer");
				} else if (steerFallback === "vibe") {
					if (method !== "_pulsar/vibe/steer" || params.sessionId !== sid)
						throw new Error("Fixture expected exact Vibe session");
					reply(id, { outcome: "promptRequired", reason: "noRunningTurn" });
				} else {
					if (
						method !== "_session/steering" ||
						params._meta?.steering?.idleBehavior !== "promptRequired"
					)
						throw new Error("Fixture expected host-owned OMP fallback");
					reply(id, { outcome: "promptRequired", queue: "steering" });
				}
				endTurn(promptId);
				promptId = undefined;
				break;
			}
			if (
				mode !== "steer" ||
				params._meta.steering.idleBehavior !== "promptRequired"
			)
				throw new Error("Fixture expected host-owned steering");
			const text = params.prompt[0].text as string;
			if (text.includes("fixture-normal-while-busy"))
				throw new Error("Fixture received a normal message as a steer");
			if (
				text.includes("fixture-steer") &&
				params.prompt[1]?.data !== PNG_BASE64
			)
				throw new Error(
					"Fixture expected the verified PNG in the steering request",
				);
			if (text.includes("fixture-unconfirmed"))
				reply(id, { outcome: "failed" });
			else if (text.includes("fixture-next-turn")) {
				reply(id, { outcome: "promptRequired", reason: "noRunningTurn" });
				if (promptId !== undefined) endTurn(promptId);
			} else {
				reply(id, { outcome: "injected" });
				update("Steered inside holding turn");
			}
			break;
		}
		case "session/cancel":
			if (params.sessionId === childSid) {
				emitU(sid, "subagent_update", {
					sessionId: childSid,
					state: { state: "idle", stopReason: "cancelled" },
				});
				break;
			}
			if (params.sessionId !== sid) throw new Error("Unexpected cancel target");
			if (stopBehav && promptId !== undefined) {
				const b = stopBehav,
					orig = promptId;
				process.stderr.write(`Fixture cancel received ${b}\n`);
				setTimeout(
					() => {
						endTurn(orig, b === "delayed" ? "cancelled" : "end_turn");
						stopBehav = undefined;
					},
					b === "ignored" ? 2300 : 70,
				);
			} else if (promptId !== undefined) endTurn(promptId, "cancelled");
			break;
		case "session/close":
			if (mode === "collision-watch" || providerArchive)
				process.stderr.write("Fixture received session/close\n");
			mcp?.kill();
			reply(id, {});
			break;
		default:
			if ([ID.childPerm, ID.childWait, ID.stranger, ID.foreign].includes(id))
				process.stderr.write(
					`Fixture permission ${id} ${result?.outcome?.optionId ?? result?.outcome?.outcome}\n`,
				);
			if (id === ID.childQ)
				process.stderr.write(
					`Fixture grandchild got ${result?.content?.value}\n`,
				);
			if (id === ID.detached) {
				if (result?.outcome?.outcome === "cancelled")
					process.stderr.write("Detached question cancelled\n");
				else
					update(result?.outcome?.optionId === "late-yes" ? "hello." : "bye.");
				emitU(sid, "usage_update", { used: 121, size: 4096 });
			}
			if (id === ID.form && promptId !== undefined) {
				if (result?.action === "accept")
					say(promptId, `Form selected ${JSON.stringify(result.content)}`);
				else process.stderr.write(`Fixture elicitation ${result?.action}\n`);
			}
			if (id === ID.qPerm && promptId !== undefined)
				say(promptId, `Question selected ${result?.outcome?.optionId}`);
			if (id === ID.perm && promptId !== undefined)
				say(
					promptId,
					`Permission ${result.outcome.optionId ?? result.outcome.outcome}`,
				);
	}
}
mcp?.kill();
