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
const steeringFallback =
	mode === "omp-steer-fallback"
		? "omp"
		: mode === "mistral-vibe-steer-fallback"
			? "vibe"
			: mode === "goose-steer-fallback"
				? "goose"
				: undefined;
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
const reply = (id: number, result: unknown) =>
	process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
const emit = (method: string, params: unknown, id?: number) =>
	process.stdout.write(
		`${JSON.stringify({ jsonrpc: "2.0", method, params, id })}\n`,
	);
const emitUpdate = (sessionId: string, update: unknown) =>
	emit("session/update", { sessionId, update });
const update = (text: string) =>
	emit("session/update", {
		sessionId,
		update: {
			sessionUpdate: "agent_message_chunk",
			content: { type: "text", text },
		},
	});
const lines = createInterface({ input: process.stdin });
let mcp: ReturnType<typeof spawn> | undefined;
let mcpResult: ((text: string) => void) | undefined;
let promptId: number | undefined;
let stopBehavior: string | undefined;
const permissionId = 987;
const questionPermissionId = 988;
const elicitationId = 989;
const detachedPermissionId = 990;
const childPermissionId = 991;
const childWaitingPermissionId = 992;
const childQuestionId = 993;
const strangerPermissionId = 994;
const foreignPermissionId = 995;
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
const modelOption = () => ({
	id: "fixture.model",
	name: "Model",
	category: "model",
	type: "select",
	currentValue:
		currentModel ?? (currentMode === "ask" ? "fixture-base" : "fixture-plan"),
	options: [
		{
			group: "models",
			name: "Fixture models",
			options: [
				{ value: "fixture-base", name: "Base" },
				{ value: "fixture-plan", name: "Planner" },
			],
		},
	],
});
const effortOption = () => ({
	id: "fixture.thinking",
	name: "Reasoning",
	category: "thought_level",
	type: "select",
	currentValue: currentEffort,
	options: [
		{ value: "low", name: "Low" },
		{ value: "high", name: "High" },
	],
});
const collaborationOption = () => ({
	id: "fixture.collaboration",
	name: "Collaboration mode",
	category: "collaboration_mode",
	type: "select",
	currentValue: collaboration,
	options: [
		{ value: "default", name: "Default" },
		{ value: "plan", name: "Plan" },
	],
});
const selectors = () => [modelOption(), effortOption(), collaborationOption()];
const config = () => [
	...selectors(),
	{
		id: "fixture.mode",
		name: "Session mode",
		category: "mode",
		type: "select",
		currentValue: currentMode,
		options: [
			{
				group: "modes",
				name: "Modes",
				options: [
					{ value: "ask", name: "Ask" },
					{ value: "plan-v2", name: "Plan" },
				],
			},
		],
	},
];

if (mode === "launch-settings-drift") {
	const clearConfig = () =>
		emitUpdate(sessionId, {
			sessionUpdate: "config_option_update",
			configOptions: [],
		});
	const switchBase = () => {
		currentModel = "fixture-base";
		emit("session/update", {
			sessionId,
			update: {
				sessionUpdate: "config_option_update",
				configOptions: selectors(),
			},
		});
	};
	if (process.platform === "win32") {
		setInterval(() => {
			try {
				unlinkSync(".acp-drift-clear");
				clearConfig();
			} catch {}
			try {
				unlinkSync(".acp-drift-base");
				switchBase();
			} catch {}
		}, 25).unref();
	} else {
		process.on("SIGUSR2", clearConfig);
		process.on("SIGUSR1", switchBase);
	}
}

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
				...(mode === "process-local-load"
					? { agentInfo: { name: "deepagents-acp", version: "0.0.1" } }
					: {}),
				...(mode === "vibe-detached"
					? {
							agentInfo: {
								name: "@mistralai/mistral-vibe",
								version: "3.1.5",
							},
						}
					: {}),
				...(mode === "antigravity-overlap"
					? { agentInfo: { name: "Antigravity ACP Server", version: "1.5.20" } }
					: {}),
				...(steeringFallback
					? steeringFallback === "omp"
						? {
								agentInfo: { name: "omp", version: "19.1.1" },
								_meta: { steering: { supported: true } },
							}
						: steeringFallback === "vibe"
							? {
									agentInfo: {
										name: "@mistralai/mistral-vibe",
										version: "3.1.5",
									},
									_meta: { "pulsar.vibe.activeSteer": true },
								}
							: { agentInfo: { name: "goose", version: "1.61.1" } }
					: {}),
				...(openCodeSteeringVersion
					? {
							agentInfo: { name: "OpenCode", version: openCodeSteeringVersion },
							_meta: { steering: { supported: true } },
						}
					: {}),
				...(mode === "steer"
					? {
							agentInfo: {
								name: "@agentclientprotocol/codex-acp",
								version: "2.12.0",
							},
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
				const expectsResume = mode === "provider-archive-resume";
				if (method !== (expectsResume ? "session/resume" : "session/load"))
					throw new Error("Fixture expected provider archive load or resume");
				for (const [sessionUpdate, messageId, text] of [
					["user_message_chunk", "u1", "Provider archive question"],
					["agent_thought_chunk", "t1", "Provider archive thought"],
					["agent_message_chunk", "a1", "Provider archive "],
					["agent_message_chunk", "a1", "answer"],
				])
					emitUpdate(sessionId, {
						sessionUpdate,
						messageId,
						content: { type: "text", text },
					});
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
					emitUpdate(sessionId, {
						sessionUpdate: "user_message_chunk",
						messageId: "attachments",
						content,
					});
				emitUpdate(sessionId, {
					sessionUpdate: "user_message_chunk",
					messageId: "saved-image",
					content: { type: "text", text: "Saved photo" },
				});
				emitUpdate(sessionId, {
					sessionUpdate: "user_message_chunk",
					messageId: "saved-image",
					content: { type: "image", data: JPEG_BASE64, mimeType: "image/jpeg" },
				});
				emitUpdate(sessionId, {
					sessionUpdate: "user_message_chunk",
					messageId: "saved-image",
					content: pdfLink,
				});
				emitUpdate(sessionId, {
					sessionUpdate: "subagent_update",
					sessionId: "image-child",
					title: "Saved diagram",
					state: { state: "idle" },
				});
				emitUpdate("image-child", {
					sessionUpdate: "agent_message_chunk",
					messageId: "saved-diagram",
					content: {
						type: "image",
						mimeType: "image/png",
						data: PNG_BASE64,
					},
				});
				emitUpdate("image-child", {
					sessionUpdate: "agent_message_chunk",
					messageId: "saved-diagram",
					content: pdfResource,
				});
				if (mode === "provider-archive-load")
					emitUpdate("image-child", {
						sessionUpdate: "agent_message_chunk",
						messageId: "oversized-child-history",
						content: { type: "text", text: "c".repeat(1_100_000) },
					});
				emitUpdate("fixture/unrelated", {
					sessionUpdate: "agent_message_chunk",
					content: { type: "text", text: "Wrong archive data" },
				});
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
					for (const [sessionUpdate, text] of [
						["user_message_chunk", `Archive question ${turn}`],
						["agent_message_chunk", `Archive answer ${turn}`],
					])
						emitUpdate(sessionId, {
							sessionUpdate,
							messageId: `${sessionUpdate}-${turn}`,
							content: { type: "text", text },
						});
				}
				if (mode !== "provider-archive-cap")
					emitUpdate(sessionId, {
						sessionUpdate: "agent_message_chunk",
						content: {
							type: "text",
							text: `Oversized history chunk ${"z".repeat(1_100_000)}`,
						},
					});
				emitUpdate(sessionId, {
					sessionUpdate: "user_message_chunk",
					content: { type: "text", text: "Final archive question" },
				});
				emitUpdate(sessionId, {
					sessionUpdate: "agent_message_chunk",
					content: { type: "text", text: "Final archive answer" },
				});
				if (mode === "provider-archive-cap") {
					const text = "x".repeat(900_000);
					for (let chunk = 0; chunk < 20; chunk++)
						emitUpdate(sessionId, {
							sessionUpdate: "agent_message_chunk",
							messageId: "long-answer",
							content: { type: "text", text },
						});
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
				for (const [sessionUpdate, text] of [
					["user_message_chunk", "Scheduled prompt from history"],
					["agent_message_chunk", "Scheduled reply from history"],
				])
					emitUpdate(sessionId, {
						sessionUpdate,
						content: { type: "text", text },
					});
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
			const write = (id: number, method: string, params: unknown) =>
				child.stdin.write(
					`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
				);
			const mcpLines = createInterface({ input: child.stdout });
			write(1, "initialize", {
				protocolVersion: "2025-03-26",
				capabilities: {},
				clientInfo: { name: "fixture", version: "1" },
			});
			mcpLines.on("line", (message) => {
				const data = JSON.parse(message);
				if (data.id === 1) {
					if (method === "session/load" && mode !== "vibe-detached") {
						for (let i = 0; i < 201; i++)
							emitUpdate(sessionId, {
								sessionUpdate: "agent_message_chunk",
								content: { type: "text", text: "Previously recorded" },
							});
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
					emit("session/update", {
						sessionId,
						update: {
							sessionUpdate: "session_info_update",
							title: "Early conversation title",
						},
					});
					// Providers can wait for child MCP initialization before returning the session id.
					emit("session/update", {
						sessionId,
						update: {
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
						},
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
			emit("session/update", {
				sessionId,
				update: {
					sessionUpdate: "current_mode_update",
					currentModeId: currentMode,
				},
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
			if (steeringFallback) {
				const text = params.prompt[0]?.text as string | undefined;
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
					emitUpdate(sessionId, {
						sessionUpdate: "agent_message_chunk",
						content: { type: "text", text: "Urgent delivered as new prompt" },
					});
					reply(id, { stopReason: "end_turn" });
				} else throw new Error("Unexpected fallback fixture prompt");
				break;
			}
			if (mode === "antigravity-overlap") {
				const text = params.prompt[0]?.text as string | undefined;
				const emitText = (value: string) =>
					emitUpdate(sessionId, {
						sessionUpdate: "agent_message_chunk",
						content: { type: "text", text: value },
					});
				if (text?.includes("fixture-initial")) {
					if (promptId !== undefined)
						throw new Error("Original prompt replayed");
					promptId = id;
					emitText("Original model request active");
				} else if (text?.includes("fixture-urgent")) {
					if (promptId === undefined)
						throw new Error("Urgent prompt didn't overlap");
					void fetch(process.env.ACP_FIXTURE_STEER_GATE!).then(() => {
						promptId = undefined;
						emitText("Urgent reply complete");
						reply(id, { stopReason: "end_turn" });
					});
					reply(promptId, { stopReason: "end_turn" });
					emitText("Original response settled");
				} else {
					if (promptId !== undefined || !text?.includes("fixture-next"))
						throw new Error(
							"Unexpected prompt before Antigravity steering settled",
						);
					emitText("Next turn complete");
					reply(id, { stopReason: "end_turn" });
				}
				break;
			}
			promptId = id;
			const text = params.prompt[0].text as string;
			const attachment = /^Attached: (.+) \(text\/plain, \d+ B\)$/m.exec(
				text,
			)?.[1];
			if (text.includes("fixture-unobserved-cancel")) {
				promptId = undefined;
				reply(id, { stopReason: "cancelled" });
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
					emitUpdate(sessionId, {
						sessionUpdate: "agent_message_chunk",
						messageId: "preview",
						content,
					});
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
				reply(id, { stopReason: "end_turn" });
			} else if (text.includes("fixture-image-content")) {
				update(
					`Fixture image blocks ${JSON.stringify(params.prompt.slice(1).map((block: { type: string; mimeType: string; data: string }) => [block.type, block.mimeType, Buffer.from(block.data, "base64").toString("hex")]))}`,
				);
				reply(id, { stopReason: "end_turn" });
			} else if (text.includes("fixture-first-settings")) {
				update(
					`First prompt used ${modelOption().currentValue} with ${currentEffort} reasoning`,
				);
				reply(id, { stopReason: "end_turn" });
			} else if (attachment) {
				update(await readFile(attachment, "utf8"));
				reply(id, { stopReason: "end_turn" });
			} else if (text.includes("/model fixture-base")) {
				update("Fixture received model syntax as prompt text");
				reply(id, { stopReason: "end_turn" });
			} else if (text === "/effort" || text === "/effort status") {
				update(`Fixture native effort command called: ${currentEffort}`);
				reply(id, { stopReason: "end_turn" });
			} else if (text === "/model") {
				update("Fixture native model command called");
				reply(id, { stopReason: "end_turn" });
			} else if (text.startsWith("/fixture-command")) {
				update("Fixture command called");
				reply(id, { stopReason: "end_turn" });
			} else if (text.startsWith("/skill:fixture-native-skill")) {
				update("Fixture received native skill syntax");
				reply(id, { stopReason: "end_turn" });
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
				update(
					`Fixture read installed skill: ${text.split("\n\nUser request: ")[1] ?? ""}`,
				);
				reply(id, { stopReason: "end_turn" });
			} else if (text.includes("fixture-idle-wake")) {
				update("Fixture woke from idle");
				reply(id, { stopReason: "end_turn" });
			} else if (text.includes("fixture-uncertain-prompt")) {
				process.stdout.write(
					`${JSON.stringify({ jsonrpc: "2.0", id, error: { code: text.includes("custom-error") ? -32099 : -32603, message: "Fixture lost the result after accepting input" } })}\n`,
				);
			} else if (text.includes("fixture-rejected")) {
				process.stdout.write(
					`${JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32602, message: "Fixture prompt rejected" } })}\n`,
				);
			} else if (text.includes("fixture-stop-behavior-")) {
				stopBehavior = text.match(
					/fixture-stop-behavior-(ignored|natural|delayed)/,
				)?.[1];
				update(`Prepared Stop test ${stopBehavior}`);
			} else if (text.includes("fixture-hold")) {
				update("Holding");
			} else if (text.includes("fixture-child")) {
				emitUpdate(childSessionId, {
					sessionUpdate: "agent_message_chunk",
					content: { type: "text", text: "Unannounced text" },
				});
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
				emitUpdate(sessionId, {
					sessionUpdate: "compaction_update",
					compactionId: "summary-1",
					status: "in_progress",
				});
				emitUpdate(sessionId, {
					sessionUpdate: "compaction_update",
					compactionId: "summary-1",
					status: "completed",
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
				emitUpdate(childSessionId, {
					sessionUpdate: "agent_message_chunk",
					messageId: "child-drawing",
					content: {
						type: "image",
						mimeType: "image/png",
						data: PNG_BASE64,
					},
				});
				for (const text of ["Exact ", "child reply"])
					emitUpdate(childSessionId, {
						sessionUpdate: "agent_message_chunk",
						messageId: "child-reply",
						content: { type: "text", text },
					});
				emitUpdate(sessionId, {
					sessionUpdate: "session_message",
					messageId: "from-child",
					senderSessionId: childSessionId,
					recipientSessionId: sessionId,
					content: [{ type: "text", text: "Status for parent" }],
				});
				const permissions = [
					{ optionId: "child-allow", name: "Allow once", kind: "allow_once" },
					{ optionId: "child-deny", name: "Deny", kind: "reject_once" },
				];
				emitUpdate(childSessionId, {
					sessionUpdate: "tool_call",
					toolCallId: String(childWaitingPermissionId),
					title: "Buffered child action",
					rawInput: { operation: "exact-child" },
				});
				for (const [id, target, title] of [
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
					emit(
						"session/request_permission",
						{
							sessionId: id === childPermissionId ? sessionId : target,
							options: permissions,
							toolCall: {
								title,
								toolCallId:
									id === childPermissionId
										? `${target}:22222222-2222-4222-8222-222222222222`
										: String(id),
								...(id === childWaitingPermissionId
									? {}
									: { rawInput: { operation: "fixture-only" } }),
							},
						},
						id,
					);
				emit(
					"session/request_permission",
					{
						sessionId,
						options: permissions,
						toolCall: {
							title: "Foreign namespaced permission",
							toolCallId:
								"55555555-5555-4555-8555-555555555555:22222222-2222-4222-8222-222222222222",
							rawInput: { operation: "must not use the parent" },
						},
					},
					foreignPermissionId,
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
				reply(id, { stopReason: "end_turn" });
				promptId = undefined;
				setTimeout(() => {
					emitUpdate(sessionId, {
						sessionUpdate: "user_message_chunk",
						content: { type: "text", text: "Scheduled fixture prompt" },
					});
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
					emit(
						"session/request_permission",
						{
							sessionId,
							toolCall: {
								toolCallId: "vibe-scheduled-permission",
							},
							options: [
								{ optionId: "allow", name: "Allow once", kind: "allow_once" },
								{ optionId: "deny", name: "Reject once", kind: "reject_once" },
							],
						},
						detachedPermissionId,
					);
				}, 60);
			} else if (text.includes("fixture-detached")) {
				emit("session/update", {
					sessionId,
					update: {
						sessionUpdate: "tool_call",
						toolCallId: "late-tool",
						title: "Background watcher",
						status: "in_progress",
					},
				});
				emit("session/update", {
					sessionId,
					update: {
						sessionUpdate: "tool_call_update",
						toolCallId: "late-tool",
						rawOutput: "Buffered background result",
					},
				});
				reply(id, { stopReason: "end_turn" });
				promptId = undefined;
				setTimeout(() => {
					emit("session/update", {
						sessionId: "unrelated-session",
						update: {
							sessionUpdate: "agent_message_chunk",
							content: { type: "text", text: "Foreign detached content" },
						},
					});
					emit("session/update", {
						sessionId,
						update: {
							sessionUpdate: "tool_call_update",
							toolCallId: "late-tool",
							status: "completed",
						},
					});
					if (!text.includes("request-only")) update("Detached says ");
					emit(
						"session/request_permission",
						{
							sessionId,
							toolCall: {
								toolCallId: "interaction_detached",
								title: "Choose after the turn",
							},
							options: [
								{ optionId: "late-yes", name: "Yes", kind: "allow_once" },
								{ optionId: "late-no", name: "No", kind: "reject_once" },
							],
						},
						detachedPermissionId,
					);
				}, 60);
			} else if (text.includes("fixture-legacy-question")) {
				emit(
					"session/request_permission",
					{
						sessionId,
						toolCall: {
							toolCallId: "interaction_fixture",
							title: "Which branch?",
						},
						options: [
							{ optionId: "a", name: "Stable", kind: "allow_once" },
							{ optionId: "b", name: "Preview", kind: "reject_once" },
						],
					},
					questionPermissionId,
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
				update("Queued turn ran");
				reply(id, { stopReason: "end_turn" });
			} else if (text.includes("fixture-normal-while-busy")) {
				update("Normal turn ran separately");
				reply(id, { stopReason: "end_turn" });
			} else if (text.includes("fixture-plan-review")) {
				emit(
					"session/request_permission",
					{
						sessionId,
						toolCall: {
							title: "Implement this plan?",
							kind: "switch_mode",
							toolCallId: "plan-review:fixture",
							rawInput: { plan: "# Fixture plan\n\nWrite a local test." },
						},
						options: [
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
					},
					permissionId,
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
				emit(
					"session/request_permission",
					{
						sessionId,
						toolCall: {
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
						options: [
							{ optionId: "allow", kind: "allow_once", name: "Allow" },
							...(text.includes("fixture-permission-always")
								? [
										{
											optionId: "allow-session",
											kind: "allow_always" as const,
											name: "Always allow in session",
										},
									]
								: []),
							{ optionId: "deny", kind: "reject_once", name: "Deny" },
						],
					},
					permissionId,
				);
			} else if (text.includes("fixture-long-result")) {
				update("A".repeat(32 * 1024 - 1));
				update(`🚀${"B".repeat(40 * 1024)}`);
				update("end-of-reply");
				const tool = (update: unknown) =>
					emit("session/update", { sessionId, update });
				tool({
					sessionUpdate: "tool_call",
					toolCallId: "read",
					title: "Read file",
				});
				tool({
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
				tool({
					sessionUpdate: "tool_call_update",
					toolCallId: "read",
					status: "completed",
				});
				tool({
					sessionUpdate: "tool_call",
					toolCallId: "write",
					title: "Edit file",
					status: "completed",
					content: [
						{ type: "diff", path: "file.ts", oldText: "old", newText: "new" },
					],
				});
				reply(id, { stopReason: "end_turn" });
			} else if (text.includes("fixture-tools")) {
				mcpResult = (message) => {
					update(message);
					reply(id, { stopReason: "end_turn" });
				};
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
				emit("session/update", {
					sessionId,
					update: {
						sessionUpdate: "usage_update",
						used: 120,
						size: 4096,
						cost: { amount: 0.003, currency: "USD" },
					},
				});
				reply(id, { stopReason: "end_turn" });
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
					process.stdout.write(
						`${JSON.stringify({
							jsonrpc: "2.0",
							id,
							error: {
								code: -32602,
								message: "Invalid params",
								data: "no active run to steer",
							},
						})}\n`,
					);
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
				reply(promptId, { stopReason: "end_turn" });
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
				if (promptId !== undefined) reply(promptId, { stopReason: "end_turn" });
			} else {
				reply(id, { outcome: "injected" });
				update("Steered inside holding turn");
			}
			break;
		}
		case "session/cancel":
			if (params.sessionId === childSessionId) {
				emit("session/update", {
					sessionId,
					update: {
						sessionUpdate: "subagent_update",
						sessionId: childSessionId,
						state: { state: "idle", stopReason: "cancelled" },
					},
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
						reply(original, {
							stopReason: behavior === "delayed" ? "cancelled" : "end_turn",
						});
						stopBehavior = undefined;
					},
					behavior === "ignored" ? 2300 : 70,
				);
			} else if (promptId !== undefined)
				reply(promptId, { stopReason: "cancelled" });
			break;
		case "session/close":
			if (mode === "collision-watch" || providerArchive)
				process.stderr.write("Fixture received session/close\n");
			mcp?.kill();
			reply(id, {});
			break;
		default:
			if (
				id === childPermissionId ||
				id === childWaitingPermissionId ||
				id === strangerPermissionId ||
				id === foreignPermissionId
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
				emit("session/update", {
					sessionId,
					update: { sessionUpdate: "usage_update", used: 121, size: 4096 },
				});
			}
			if (id === elicitationId && promptId !== undefined) {
				if (result?.action === "accept") {
					update(`Form selected ${JSON.stringify(result.content)}`);
					reply(promptId, { stopReason: "end_turn" });
				} else {
					process.stderr.write(`Fixture elicitation ${result?.action}\n`);
				}
			}
			if (id === questionPermissionId && promptId !== undefined) {
				update(`Question selected ${result?.outcome?.optionId}`);
				reply(promptId, { stopReason: "end_turn" });
			}
			if (id === permissionId && promptId !== undefined) {
				update(
					`Permission ${result.outcome.optionId ?? result.outcome.outcome}`,
				);
				reply(promptId, { stopReason: "end_turn" });
			}
	}
}
mcp?.kill();
