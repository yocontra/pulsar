import { spawn } from "node:child_process";
import { unlinkSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";

import { JPEG_BASE64, PNG_BASE64 } from "./acp-image-samples.ts";

import { SAMPLE_PDF } from "./sample-pdf.ts";

const pdfResource = {
	type: "resource",
	resource: {
		uri: "file:///fixture/field-guide.pdf",
		mimeType: "application/pdf",
		blob: Buffer.from(SAMPLE_PDF).toString("base64"),
	},
} as const;
const pdfLink = {
	type: "resource_link",
	name: "field-guide.pdf",
	mimeType: "application/pdf",
	uri: `data:application/pdf;base64,${pdfResource.resource.blob}`,
} as const;

const mode = process.env.ACP_FIXTURE_MODE;
const openCodeSteeringVersion = mode?.match(/^opencode-steering-(.+)$/)?.[1];
const steeringFallback = (
	{
		"omp-steer-fallback": "omp",
		"mistral-vibe-steer-fallback": "vibe",
		"goose-steer-fallback": "goose",
	} as const
)[mode ?? ""];
const fallbackRun = "run_11111111-1111-4111-8111-111111111111";
const providerArchive = mode?.startsWith("provider-archive");
const loadOnly = [
	"load",
	"wrong-load",
	"process-local-load",
	"vibe-detached",
].includes(mode ?? "");
const sessionId = openCodeSteeringVersion
	? `fixture/opencode-${openCodeSteeringVersion}`
	: providerArchive
		? mode === "provider-archive-cap"
			? "fixture/provider-archive-cap"
			: "fixture/provider-archive"
		: mode?.startsWith("launch-settings")
			? mode === "launch-settings-drift"
				? "fixture/drift"
				: "fixture/configured"
			: "fixture/acp";
const childSessionId = "11111111-1111-4111-8111-111111111111";
const grandchildSessionId = "fixture/grandchild";
const sendRpc = (msg: object) =>
	process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
const reply = (id: number, result: unknown) => sendRpc({ id, result });
const rpcErr = (id: number, code: number, message: string, data?: unknown) =>
	sendRpc({
		id,
		error: { code, message, ...(data !== undefined ? { data } : {}) },
	});
const emit = (method: string, params: unknown, id?: number) =>
	sendRpc({ method, params, id });
const emitUpdate = (target: string, u: unknown) =>
	emit("session/update", { sessionId: target, update: u });
const emitChunk = (
	target: string,
	sessionUpdate: string,
	content: unknown,
	messageId?: string,
) =>
	emitUpdate(target, {
		sessionUpdate,
		...(messageId ? { messageId } : {}),
		content:
			typeof content === "string" ? { type: "text", text: content } : content,
	});
const update = (text: string, target = sessionId, messageId?: string) =>
	emitChunk(target, "agent_message_chunk", text, messageId);
const endTurn = (id: number, stopReason = "end_turn") =>
	reply(id, { stopReason });
const say = (id: number, text: string) => {
	update(text);
	endTurn(id);
};
const emitPerm = (
	target: string,
	reqId: number,
	toolCall: Record<string, unknown>,
	options: Array<{ optionId: string; name: string; kind: string }>,
) =>
	emit(
		"session/request_permission",
		{ sessionId: target, toolCall, options },
		reqId,
	);

const lines = createInterface({ input: process.stdin });
let mcp: ReturnType<typeof spawn> | undefined;
let mcpResult: ((text: string) => void) | undefined;
let promptId: number | undefined;
let stopBehavior: string | undefined;
const [
	permissionId,
	questionPermissionId,
	elicitationId,
	detachedPermissionId,
	childPermissionId,
	childWaitingPermissionId,
	childQuestionId,
	strangerPermissionId,
	foreignPermissionId,
] = [987, 988, 989, 990, 991, 992, 993, 994, 995];
let currentMode = "ask";
let currentModel: string | undefined;
let currentEffort = "low";
let collaboration = "default";
const modes = () => ({
	currentModeId: currentMode,
	availableModes: [
		{ id: "ask", name: "Ask" },
		{ id: "plan-v2", name: "Plan" },
	],
});
const selectOpt = <T>(
	id: string,
	name: string,
	category: string,
	currentValue: string,
	options: T[],
) => ({ id, name, category, type: "select", currentValue, options });
const modelOption = () =>
	selectOpt(
		"fixture.model",
		"Model",
		"model",
		currentModel ?? (currentMode === "ask" ? "fixture-base" : "fixture-plan"),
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
const effortOption = () =>
	selectOpt("fixture.thinking", "Reasoning", "thought_level", currentEffort, [
		{ value: "low", name: "Low" },
		{ value: "high", name: "High" },
	]);
const collaborationOption = () =>
	selectOpt(
		"fixture.collaboration",
		"Collaboration mode",
		"collaboration_mode",
		collaboration,
		[
			{ value: "default", name: "Default" },
			{ value: "plan", name: "Plan" },
		],
	);
const selectors = () => [modelOption(), effortOption(), collaborationOption()];
const config = () => [
	...selectors(),
	selectOpt("fixture.mode", "Session mode", "mode", currentMode, [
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
	const clearConfig = () =>
		emitUpdate(sessionId, {
			sessionUpdate: "config_option_update",
			configOptions: [],
		});
	const switchBase = () => {
		currentModel = "fixture-base";
		emitUpdate(sessionId, {
			sessionUpdate: "config_option_update",
			configOptions: selectors(),
		});
	};
	if (process.platform === "win32") {
		setInterval(() => {
			for (const [f, fn] of [
				[".acp-drift-clear", clearConfig],
				[".acp-drift-base", switchBase],
			] as const) {
				try {
					unlinkSync(f);
					fn();
				} catch {}
			}
		}, 25).unref();
	} else {
		process.on("SIGUSR2", clearConfig);
		process.on("SIGUSR1", switchBase);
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

const CHILD_PERMS = [
	{ optionId: "child-allow", name: "Allow once", kind: "allow_once" },
	{ optionId: "child-deny", name: "Deny", kind: "reject_once" },
];

for await (const line of lines) {
	const { id, method, params, result } = JSON.parse(line);
	switch (method) {
		case "initialize":
			if (!params.clientCapabilities.elicitation?.form)
				throw new Error("Fixture expected form capability");
			if (!params.clientCapabilities.plan)
				throw new Error("Missing plan capability");
			if (!params.clientCapabilities.subagents)
				throw new Error("Fixture expected exposed subagent support");
			reply(id, {
				protocolVersion: 1,
				...(INIT_INFO[mode ?? ""] ?? {}),
				...(openCodeSteeringVersion
					? {
							agentInfo: { name: "OpenCode", version: openCodeSteeringVersion },
							_meta: { steering: { supported: true } },
						}
					: {}),
				agentCapabilities:
					mode === "unsupported"
						? {}
						: {
								promptCapabilities: { image: mode !== "load" },
								loadSession: loadOnly || providerArchive === true,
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
				for (const [kind, messageId, text] of [
					["user_message_chunk", "u1", "Provider archive question"],
					["agent_thought_chunk", "t1", "Provider archive thought"],
					["agent_message_chunk", "a1", "Provider archive "],
					["agent_message_chunk", "a1", "answer"],
				] as const)
					emitChunk(sessionId, kind, text, messageId);
				emitUpdate(sessionId, {
					sessionUpdate: "compaction_summary_chunk",
					compactionId: "archive-summary",
					content: { type: "text", text: "Archive context" },
				});
				emitUpdate(sessionId, {
					sessionUpdate: "compaction_update",
					compactionId: "archive-summary",
					status: "completed",
				});
				for (const content of [
					{
						type: "resource",
						resource: { uri: "file:///notes", text: "Attached notes" },
					},
					{
						type: "image",
						data: "QUJD".repeat(300_000),
						mimeType: "image/png",
					},
					{
						type: "resource_link",
						name: "report",
						uri: "data:text/plain;base64,cHJpdmF0ZQ==",
					},
				])
					emitChunk(sessionId, "user_message_chunk", content, "attachments");
				for (const content of [
					{ type: "text", text: "Saved photo" },
					{ type: "image", data: JPEG_BASE64, mimeType: "image/jpeg" },
					pdfLink,
				])
					emitChunk(sessionId, "user_message_chunk", content, "saved-image");
				emitUpdate(sessionId, {
					sessionUpdate: "subagent_update",
					sessionId: "image-child",
					title: "Saved diagram",
					state: { state: "idle" },
				});
				for (const content of [
					{ type: "image", mimeType: "image/png", data: PNG_BASE64 },
					pdfResource,
				])
					emitChunk(
						"image-child",
						"agent_message_chunk",
						content,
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
				emitUpdate(sessionId, {
					sessionUpdate: "tool_call",
					toolCallId: "archive-tool",
					title: "Saved tool",
					status: "in_progress",
				});
				emitUpdate(sessionId, {
					sessionUpdate: "tool_call_update",
					toolCallId: "archive-tool",
					status: "completed",
					rawOutput: "Provider archive tool result",
				});
				for (let turn = 0; turn < 225; turn++) {
					emitChunk(
						sessionId,
						"user_message_chunk",
						`Archive question ${turn}`,
						`user_message_chunk-${turn}`,
					);
					emitChunk(
						sessionId,
						"agent_message_chunk",
						`Archive answer ${turn}`,
						`agent_message_chunk-${turn}`,
					);
				}
				if (mode !== "provider-archive-cap")
					update(`Oversized history chunk ${"z".repeat(1_100_000)}`);
				emitChunk(sessionId, "user_message_chunk", "Final archive question");
				update("Final archive answer");
				if (mode === "provider-archive-cap") {
					const text = "x".repeat(900_000);
					for (let chunk = 0; chunk < 20; chunk++)
						update(text, sessionId, "long-answer");
				}
				reply(id, {
					...(mode === "provider-archive-mismatch"
						? { sessionId: "other" }
						: {}),
					modes: modes(),
				});
				break;
			}
			if (mode === "vibe-detached" && method !== "session/new") {
				if (method !== "session/load")
					throw new Error("Fixture expected session/load");
				emitChunk(
					sessionId,
					"user_message_chunk",
					"Scheduled prompt from history",
				);
				update("Scheduled reply from history");
			}
			if (mode === "invalid-id") {
				reply(id, { sessionId: { invalid: true } });
				break;
			}
			if (method !== "session/new" && params.sessionId !== sessionId)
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
				(item: { name: string }) => item.name === "pulsar",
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
				`${JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "initialize",
					params: {
						protocolVersion: "2025-03-26",
						capabilities: {},
						clientInfo: { name: "fixture", version: "1" },
					},
				})}\n`,
			);
			createInterface({ input: child.stdout }).on("line", (message) => {
				const data = JSON.parse(message);
				if (data.id === 1) {
					if (method === "session/load" && mode !== "vibe-detached") {
						for (let i = 0; i < 201; i++) update("Previously recorded");
						for (let i = 0; i <= 200; i++)
							emitUpdate(sessionId, {
								sessionUpdate: "plan_update",
								plan: {
									type: "markdown",
									planId: "restore",
									content: `Loaded plan revision ${i}`,
								},
							});
						emitUpdate(sessionId, {
							sessionUpdate: "usage_update",
							used: 511,
							size: 4096,
						});
					}
					emitUpdate(sessionId, {
						sessionUpdate: "session_info_update",
						title: "Early conversation title",
					});
					// Providers can wait for child MCP initialization before returning the session id.
					emitUpdate(sessionId, {
						sessionUpdate: "available_commands_update",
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
						...(method === "session/new" ? { sessionId } : {}),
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
			currentMode = params.modeId;
			emitUpdate(sessionId, {
				sessionUpdate: "current_mode_update",
				currentModeId: currentMode,
			});
			reply(id, {});
			break;
		case "session/set_config_option":
			if (params.configId === "fixture.model") {
				if (
					!modelOption().options[0]?.options.some(
						({ value }) => value === params.value,
					)
				)
					throw new Error("Unknown ACP model sent to provider");
				currentModel = params.value;
			} else if (params.configId === "fixture.thinking") {
				if (!effortOption().options.some(({ value }) => value === params.value))
					throw new Error("Unexpected reasoning effort");
				currentEffort = params.value;
				if (mode === "launch-settings-conflict") currentModel = "fixture-base";
			} else if (params.configId === "fixture.collaboration") {
				if (params.value !== "default" && params.value !== "plan")
					throw new Error("Unexpected collaboration mode");
				collaboration = params.value;
			} else {
				if (mode !== "resume" || params.configId !== "fixture.mode")
					throw new Error("Fixture expected legacy mode selection");
				currentMode = params.value;
			}
			reply(id, {
				configOptions: mode === "resume" ? config() : selectors(),
			});
			break;
		case "session/prompt": {
			const text = params.prompt[0]?.text as string;
			if (steeringFallback) {
				if (text?.includes("fallback-initial")) {
					promptId = id;
					if (steeringFallback === "goose")
						emitUpdate(sessionId, {
							sessionUpdate: "session_info_update",
							_meta: { goose: { activeRunId: fallbackRun } },
						});
				} else if (
					text?.includes("fallback-urgent") &&
					promptId === undefined
				) {
					say(id, "Urgent delivered as new prompt");
				} else throw new Error("Unexpected fallback fixture prompt");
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
			if (text.includes("fixture-unobserved-cancel")) {
				promptId = undefined;
				endTurn(id, "cancelled");
			} else if (text.includes("fixture-return-preview")) {
				for (const content of [
					{ type: "text", text: "Photo from ACP" },
					pdfResource,
					{ type: "image", data: PNG_BASE64, mimeType: "image/png" },
					{ type: "image", data: JPEG_BASE64, mimeType: "image/jpeg" },
					{
						type: "image",
						data: "ZmlsZTovLy9ldGMvcGFzc3dk",
						mimeType: "image/png",
					},
				])
					emitChunk(sessionId, "agent_message_chunk", content, "preview");
				emitUpdate(sessionId, {
					sessionUpdate: "tool_call",
					toolCallId: "root-image-tool",
					title: "Preview tool",
					kind: "read",
					status: "completed",
					content: [
						{ type: "content", content: pdfLink },
						{
							type: "content",
							content: {
								type: "image",
								mimeType: "image/png",
								data: PNG_BASE64,
							},
						},
					],
				});
				endTurn(id);
			} else if (text.includes("fixture-image-content")) {
				say(
					id,
					`Fixture image blocks ${JSON.stringify(params.prompt.slice(1).map((b: { type: string; mimeType: string; data: string }) => [b.type, b.mimeType, Buffer.from(b.data, "base64").toString("hex")]))}`,
				);
			} else if (text.includes("fixture-first-settings")) {
				say(
					id,
					`First prompt used ${modelOption().currentValue} with ${currentEffort} reasoning`,
				);
			} else if (attachment) {
				say(id, await readFile(attachment, "utf8"));
			} else if (text.includes("/model fixture-base")) {
				say(id, "Fixture received model syntax as prompt text");
			} else if (text === "/effort" || text === "/effort status") {
				say(id, `Fixture native effort command called: ${currentEffort}`);
			} else if (text === "/model") {
				say(id, "Fixture native model command called");
			} else if (text.startsWith("/fixture-command")) {
				say(id, "Fixture command called");
			} else if (text.startsWith("/skill:fixture-native-skill")) {
				say(id, "Fixture received native skill syntax");
			} else if (text.startsWith("Read the installed Antigravity skill at ")) {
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
			} else if (text.includes("fixture-idle-wake")) {
				say(id, "Fixture woke from idle");
			} else if (text.includes("fixture-uncertain-prompt")) {
				rpcErr(
					id,
					text.includes("custom-error") ? -32099 : -32603,
					"Fixture lost the result after accepting input",
				);
			} else if (text.includes("fixture-rejected")) {
				rpcErr(id, -32602, "Fixture prompt rejected");
			} else if (text.includes("fixture-stop-behavior-")) {
				stopBehavior = text.match(
					/fixture-stop-behavior-(ignored|natural|delayed)/,
				)?.[1];
				update(`Prepared Stop test ${stopBehavior}`);
			} else if (text.includes("fixture-hold")) {
				update("Holding");
			} else if (text.includes("fixture-child")) {
				update("Unannounced text", childSessionId);
				emitUpdate(sessionId, {
					sessionUpdate: "subagent_update",
					sessionId: childSessionId,
					title: "Fixture child",
					cwd: `${process.cwd()}/child-worktree`,
					capabilities: { cancel: {} },
					state: { state: "requires_action" },
				});
				emitUpdate(sessionId, {
					sessionUpdate: "session_info_update",
					title: "Updated conversation title",
					_meta: { name: "spoofed-name" },
				});
				emitUpdate(sessionId, {
					sessionUpdate: "session_info_update",
					updatedAt: "2026-11-25T00:00:00Z",
				});
				emitUpdate(childSessionId, {
					sessionUpdate: "session_info_update",
					title: "Child subject",
				});
				emitUpdate(childSessionId, {
					sessionUpdate: "config_option_update",
					configOptions: [{ ...modelOption(), currentValue: "fixture-plan" }],
				});
				for (const [target, label] of [
					[sessionId, "Root step"],
					[childSessionId, "Child step"],
					["unannounced-session", "Foreign step"],
				]) {
					for (const status of ["pending", "completed", "completed"])
						emitUpdate(target!, {
							sessionUpdate: "plan",
							entries: [{ content: label, priority: "high", status }],
						});
				}
				emitUpdate("unannounced-session", {
					sessionUpdate: "session_info_update",
					title: "Wrong subject",
				});
				for (const status of ["in_progress", "completed"])
					emitUpdate(sessionId, {
						sessionUpdate: "compaction_update",
						compactionId: "summary-1",
						status,
					});
				emitUpdate(sessionId, {
					sessionUpdate: "notice",
					severity: "warning",
					title: "Temporary provider warning",
				});
				emitUpdate(childSessionId, {
					sessionUpdate: "subagent_update",
					sessionId: grandchildSessionId,
					title: "Fixture grandchild",
					state: { state: "running" },
				});
				emitUpdate(grandchildSessionId, {
					sessionUpdate: "subagent_update",
					sessionId: childSessionId,
					title: "Wrong parent",
				});
				emitUpdate(childSessionId, {
					sessionUpdate: "session_message",
					messageId: "from-parent",
					senderSessionId: sessionId,
					recipientSessionId: childSessionId,
					content: [{ type: "text", text: "Work for child" }],
				});
				emitUpdate(grandchildSessionId, {
					sessionUpdate: "session_message",
					messageId: "unrelated-transcript",
					senderSessionId: sessionId,
					recipientSessionId: childSessionId,
					content: [{ type: "text", text: "Wrong transcript" }],
				});
				emitUpdate(grandchildSessionId, {
					sessionUpdate: "session_message",
					messageId: "partial-participants",
					recipientSessionId: grandchildSessionId,
					content: [{ type: "text", text: "Unlinked task" }],
				});
				emitChunk(
					childSessionId,
					"agent_message_chunk",
					{ type: "image", mimeType: "image/png", data: PNG_BASE64 },
					"child-drawing",
				);
				for (const part of ["Exact ", "child reply"])
					update(part, childSessionId, "child-reply");
				emitUpdate(sessionId, {
					sessionUpdate: "session_message",
					messageId: "from-child",
					senderSessionId: childSessionId,
					recipientSessionId: sessionId,
					content: [{ type: "text", text: "Status for parent" }],
				});
				emitUpdate(childSessionId, {
					sessionUpdate: "tool_call",
					toolCallId: String(childWaitingPermissionId),
					title: "Buffered child action",
					rawInput: { operation: "exact-child" },
				});
				for (const [reqId, target, title] of [
					[childPermissionId, childSessionId, "Fixture child permission"],
					[
						childWaitingPermissionId,
						childSessionId,
						"Fixture child cancellable permission",
					],
					[
						strangerPermissionId,
						"unannounced-session",
						"Unannounced permission",
					],
				] as const)
					emitPerm(
						reqId === childPermissionId ? sessionId : target,
						reqId,
						{
							title,
							toolCallId:
								reqId === childPermissionId
									? `${target}:22222222-2222-4222-8222-222222222222`
									: String(reqId),
							...(reqId === childWaitingPermissionId
								? {}
								: { rawInput: { operation: "fixture-only" } }),
						},
						CHILD_PERMS,
					);
				emitPerm(
					sessionId,
					foreignPermissionId,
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
						sessionId: grandchildSessionId,
						mode: "form",
						message: "Pick a fixture",
						requestedSchema: {
							type: "object",
							required: ["value"],
							properties: {
								value: { type: "string", enum: ["Grandchild answer"] },
							},
						},
					},
					childQuestionId,
				);
				update("Parent is still working");
			} else if (text.includes("fixture-vibe-schedule")) {
				endTurn(id);
				promptId = undefined;
				setTimeout(() => {
					emitChunk(
						sessionId,
						"user_message_chunk",
						"Scheduled fixture prompt",
					);
					update("Scheduled fixture ");
					emitUpdate(sessionId, {
						sessionUpdate: "usage_update",
						used: 42,
						size: 1024,
					});
					update("reply");
					emitUpdate(sessionId, {
						sessionUpdate: "tool_call",
						toolCallId: "vibe-scheduled-permission",
						title: "Check fixture workspace",
						status: "pending",
						rawInput: { path: "fixture.txt" },
					});
					emitPerm(
						sessionId,
						detachedPermissionId,
						{ toolCallId: "vibe-scheduled-permission" },
						[
							{ optionId: "allow", name: "Allow once", kind: "allow_once" },
							{ optionId: "deny", name: "Reject once", kind: "reject_once" },
						],
					);
				}, 60);
			} else if (text.includes("fixture-detached")) {
				emitUpdate(sessionId, {
					sessionUpdate: "tool_call",
					toolCallId: "late-tool",
					title: "Background watcher",
					status: "in_progress",
				});
				emitUpdate(sessionId, {
					sessionUpdate: "tool_call_update",
					toolCallId: "late-tool",
					rawOutput: "Buffered background result",
				});
				endTurn(id);
				promptId = undefined;
				setTimeout(() => {
					update("Foreign detached content", "unrelated-session");
					emitUpdate(sessionId, {
						sessionUpdate: "tool_call_update",
						toolCallId: "late-tool",
						status: "completed",
					});
					if (!text.includes("request-only")) update("Detached says ");
					emitPerm(
						sessionId,
						detachedPermissionId,
						{
							toolCallId: "interaction_detached",
							title: "Choose after the turn",
						},
						[
							{ optionId: "late-yes", name: "Yes", kind: "allow_once" },
							{ optionId: "late-no", name: "No", kind: "reject_once" },
						],
					);
				}, 60);
			} else if (text.includes("fixture-legacy-question")) {
				emitPerm(
					sessionId,
					questionPermissionId,
					{ toolCallId: "interaction_fixture", title: "Which branch?" },
					[
						{ optionId: "a", name: "Stable", kind: "allow_once" },
						{ optionId: "b", name: "Preview", kind: "reject_once" },
					],
				);
			} else if (text.includes("fixture-form-question")) {
				emit(
					"elicitation/create",
					{
						sessionId,
						mode: "form",
						message: "Pick the environment and a reason",
						requestedSchema: {
							type: "object",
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
							required: ["env", "reason", "repeats", "confirm"],
						},
					},
					elicitationId,
				);
			} else if (text.includes("fixture-next-turn")) {
				say(id, "Queued turn ran");
			} else if (text.includes("fixture-normal-while-busy")) {
				say(id, "Normal turn ran separately");
			} else if (text.includes("fixture-plan-review")) {
				emitPerm(
					sessionId,
					permissionId,
					{
						title: "Implement this plan?",
						kind: "switch_mode",
						toolCallId: "plan-review:fixture",
						rawInput: { plan: "# Fixture plan\n\nWrite a local test." },
					},
					[
						{
							optionId: "implement_plan",
							kind: "allow_once",
							name: "Implement plan",
						},
						{
							optionId: "revise_plan",
							kind: "reject_once",
							name: "Revise plan",
						},
					],
				);
			} else if (text.includes("fixture-permission")) {
				const byId = text.includes("fixture-permission-id");
				if (byId)
					emitUpdate(sessionId, {
						sessionUpdate: "tool_call",
						toolCallId: "test",
						title: "Buffered root action",
						rawInput: { command: "fixture-only" },
					});
				emitPerm(
					sessionId,
					permissionId,
					{
						title: "Fixture action",
						toolCallId: "test",
						...(text.includes("fixture-permission-diff")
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
						{ optionId: "allow", kind: "allow_once", name: "Allow" },
						...(text.includes("fixture-permission-always")
							? [
									{
										optionId: "allow-session",
										kind: "allow_always",
										name: "Always allow in session",
									},
								]
							: []),
						{ optionId: "deny", kind: "reject_once", name: "Deny" },
					],
				);
			} else if (text.includes("fixture-long-result")) {
				update("A".repeat(32 * 1024 - 1));
				update(`🚀${"B".repeat(40 * 1024)}`);
				update("end-of-reply");
				emitUpdate(sessionId, {
					sessionUpdate: "tool_call",
					toolCallId: "read",
					title: "Read file",
				});
				emitUpdate(sessionId, {
					sessionUpdate: "tool_call_update",
					toolCallId: "read",
					status: "in_progress",
					locations: [{ path: "fixture.ts" }],
					rawInput: { offset: 4 },
					content: [
						{
							type: "content",
							content: { type: "text", text: "file contents" },
						},
					],
				});
				emitUpdate(sessionId, {
					sessionUpdate: "tool_call_update",
					toolCallId: "read",
					status: "completed",
				});
				emitUpdate(sessionId, {
					sessionUpdate: "tool_call",
					toolCallId: "write",
					title: "Edit file",
					status: "completed",
					content: [
						{ type: "diff", path: "file.ts", oldText: "old", newText: "new" },
					],
				});
				endTurn(id);
			} else if (text.includes("fixture-tools")) {
				mcpResult = (message) => say(id, message);
				mcp?.stdin?.write(
					`${JSON.stringify({
						jsonrpc: "2.0",
						id: 2,
						method: "tools/call",
						params: { name: "set_identity", arguments: {} },
					})}\n`,
				);
			} else {
				update("Fixture ");
				update("ready");
				emitUpdate(sessionId, {
					sessionUpdate: "usage_update",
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
			if (steeringFallback) {
				if (
					promptId === undefined ||
					!params.prompt[0]?.text.includes("fallback-urgent")
				)
					throw new Error("Fixture expected a run-scoped urgent delivery");
				if (steeringFallback === "goose") {
					if (
						method !== "_goose/unstable/session/steer" ||
						params.expectedRunId !== fallbackRun
					)
						throw new Error("Fixture expected exact Goose run");
					rpcErr(id, -32602, "Invalid params", "no active run to steer");
				} else if (steeringFallback === "vibe") {
					if (method !== "_pulsar/vibe/steer" || params.sessionId !== sessionId)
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
			if (text.includes("fixture-unconfirmed")) {
				reply(id, { outcome: "failed" });
			} else if (text.includes("fixture-next-turn")) {
				reply(id, { outcome: "promptRequired", reason: "noRunningTurn" });
				if (promptId !== undefined) endTurn(promptId);
			} else {
				reply(id, { outcome: "injected" });
				update("Steered inside holding turn");
			}
			break;
		}
		case "session/cancel":
			if (params.sessionId === childSessionId) {
				emitUpdate(sessionId, {
					sessionUpdate: "subagent_update",
					sessionId: childSessionId,
					state: { state: "idle", stopReason: "cancelled" },
				});
				break;
			}
			if (params.sessionId !== sessionId)
				throw new Error("Unexpected cancel target");
			if (stopBehavior && promptId !== undefined) {
				const behavior = stopBehavior,
					original = promptId;
				process.stderr.write(`Fixture cancel received ${behavior}\n`);
				setTimeout(
					() => {
						endTurn(
							original,
							behavior === "delayed" ? "cancelled" : "end_turn",
						);
						stopBehavior = undefined;
					},
					behavior === "ignored" ? 2300 : 70,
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
			if (
				[
					childPermissionId,
					childWaitingPermissionId,
					strangerPermissionId,
					foreignPermissionId,
				].includes(id)
			)
				process.stderr.write(
					`Fixture permission ${id} ${result?.outcome?.optionId ?? result?.outcome?.outcome}\n`,
				);
			if (id === childQuestionId)
				process.stderr.write(
					`Fixture grandchild got ${result?.content?.value}\n`,
				);
			if (id === detachedPermissionId) {
				if (result?.outcome?.outcome === "cancelled")
					process.stderr.write("Detached question cancelled\n");
				else
					update(result?.outcome?.optionId === "late-yes" ? "hello." : "bye.");
				emitUpdate(sessionId, {
					sessionUpdate: "usage_update",
					used: 121,
					size: 4096,
				});
			}
			if (id === elicitationId && promptId !== undefined) {
				if (result?.action === "accept")
					say(promptId, `Form selected ${JSON.stringify(result.content)}`);
				else process.stderr.write(`Fixture elicitation ${result?.action}\n`);
			}
			if (id === questionPermissionId && promptId !== undefined)
				say(promptId, `Question selected ${result?.outcome?.optionId}`);
			if (id === permissionId && promptId !== undefined)
				say(
					promptId,
					`Permission ${result.outcome.optionId ?? result.outcome.outcome}`,
				);
	}
}
mcp?.kill();
