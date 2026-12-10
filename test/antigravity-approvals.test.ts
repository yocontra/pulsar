import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ANTIGRAVITY_APPROVAL_HOOK_TIMEOUT_S } from "../src/harnesses/antigravity-hook-config.ts";
import {
	loadAntigravityPermissionSettings,
	matchesAntigravityRule,
	normalizeAntigravityApprovalTool,
	shouldPromptAntigravityTool,
} from "../src/harnesses/antigravity-permission.ts";
import { antigravityPermissionHook } from "../src/harnesses/antigravity-permission-hook.ts";
import type { Approval } from "../src/http/wire.ts";
import { socketPathFor } from "../src/paths.ts";
import type { Principal } from "../src/service/caller.ts";
import type { PulsarService } from "../src/service/index.ts";
import { undoAction } from "../src/setup/actions.ts";
import {
	antigravityApprovalHookIsCurrent,
	installAntigravityApprovalHook,
	installedAntigravityApprovalHook,
	removeAntigravityApprovalHook,
} from "../src/setup/antigravity.ts";
import { loadJsonc } from "../src/setup/jsonc.ts";
import { restoreEnv, startDaemon } from "./helpers.ts";
import { SoftAuthenticator } from "./webauthn.ts";

const ORIGIN = "http://localhost:4100";
const rp = { rpId: "localhost", origins: [ORIGIN] };
const user: Principal = {
	kind: "human",
	login: "me@example.com",
	node: "phone",
	os: "iOS",
	verified: true,
};

const cleanups: (() => void | Promise<void>)[] = [];
async function runCleanups() {
	for (const fn of cleanups.splice(0).reverse()) await fn();
}

function makeTempDir(prefix: string) {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

const SESSION_ID = "ec33ebf9-0cba-4100-8142-c61503f6c587";

function preToolRaw(over: Record<string, unknown> = {}) {
	return JSON.stringify({
		hookEventName: "PreToolUse",
		conversationId: SESSION_ID,
		cwd: "/tmp/repo",
		workspacePaths: ["/tmp/repo"],
		transcriptPath: "/tmp/transcript.jsonl",
		stepIdx: 12,
		toolCall: {
			id: "toolu_01",
			name: "run_command",
			args: { CommandLine: "bun test", toolSummary: "Run tests" },
		},
		...over,
	});
}

function nextPending(service: PulsarService): Promise<Approval> {
	return new Promise((resolve) => {
		const off = service.events.on("approval", ({ approval }) => {
			if (approval.state !== "pending") return;
			off();
			resolve(approval);
		});
	});
}

async function enroll(service: PulsarService) {
	const auth = new SoftAuthenticator({ origin: ORIGIN, rpId: "localhost" });
	const options = await service.approvals.passkeys.registrationOptions(
		"me@example.com",
		rp,
		{ label: "iPhone" },
	);
	await service.approvals.passkeys.verifyRegistration(
		"me@example.com",
		rp,
		auth.register(options),
	);
	return auth;
}

async function decide(
	service: PulsarService,
	auth: SoftAuthenticator,
	id: string,
	decision: "allow-once" | "allow-session" | "deny",
	note?: string,
) {
	const options = await service.approvals.options(user, rp, id, decision, {
		note: note ?? null,
	});
	return service.approvals.decide(user, rp, id, {
		decision,
		...(note ? { note } : {}),
		assertion: auth.assert(
			(options as { options: { challenge: string } }).options,
		),
	});
}

describe("antigravity permission rules", () => {
	afterEach(runCleanups);
	test("evaluates safe tools, workspace boundaries, allow/deny/ask rules, and modes", async () => {
		const home = makeTempDir("ag-perms-home-");
		const workspace = join(home, "repo");
		mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });
		mkdirSync(join(workspace, ".gemini"), { recursive: true });
		writeFileSync(
			join(home, ".gemini", "antigravity-cli", "settings.json"),
			JSON.stringify({
				allowNonWorkspaceAccess: false,
				permissions: {
					allow: ["mcp(pulsar/*)", "command(bun install)", "command(git *)"],
					deny: ["command(rm -rf *)"],
				},
			}),
		);
		writeFileSync(
			join(workspace, ".gemini", "settings.json"),
			JSON.stringify({
				permissions: {
					ask: ["command(git push*)"],
				},
			}),
		);

		const settings = await loadAntigravityPermissionSettings({
			cwd: workspace,
			workspacePaths: [workspace],
			home,
		});

		expect(
			matchesAntigravityRule("command(git *)", "run_command", {
				CommandLine: "git status",
			}),
		).toBe(true);
		expect(
			matchesAntigravityRule("command(git *)", "run_command", {
				CommandLine: "git",
			}),
		).toBe(true);

		expect(
			shouldPromptAntigravityTool({
				toolName: "grep_search",
				args: { Query: "foo" },
				cwd: workspace,
				workspacePaths: [workspace],
				settings,
			}).prompt,
		).toBe(false);

		expect(
			shouldPromptAntigravityTool({
				toolName: "read_file",
				args: { Path: join(workspace, "src", "index.ts") },
				cwd: workspace,
				workspacePaths: [workspace],
				settings,
			}).prompt,
		).toBe(false);

		expect(
			shouldPromptAntigravityTool({
				toolName: "read_file",
				args: { Path: "/etc/passwd" },
				cwd: workspace,
				workspacePaths: [workspace],
				settings,
			}),
		).toEqual({ prompt: true, reason: "non-workspace-read" });

		expect(
			shouldPromptAntigravityTool({
				toolName: "read_file",
				args: { Path: "/etc/passwd" },
				cwd: workspace,
				workspacePaths: [workspace],
				settings: { ...settings, allowNonWorkspaceAccess: true },
			}).prompt,
		).toBe(false);

		expect(
			shouldPromptAntigravityTool({
				toolName: "call_mcp_tool",
				args: { ServerName: "pulsar", ToolName: "send" },
				cwd: workspace,
				workspacePaths: [workspace],
				settings,
			}).prompt,
		).toBe(false);

		expect(
			shouldPromptAntigravityTool({
				toolName: "run_command",
				args: { CommandLine: "bun install" },
				cwd: workspace,
				workspacePaths: [workspace],
				settings,
			}).prompt,
		).toBe(false);

		// Workspace ask rule beats global allow glob `command(git *)`.
		expect(
			shouldPromptAntigravityTool({
				toolName: "run_command",
				args: { CommandLine: "git push origin main" },
				cwd: workspace,
				workspacePaths: [workspace],
				settings,
			}),
		).toEqual({ prompt: true, reason: "ask-rule" });

		// Deny rule short-circuits without opening an approval card.
		expect(
			shouldPromptAntigravityTool({
				toolName: "run_command",
				args: { CommandLine: "rm -rf /tmp/foo" },
				cwd: workspace,
				workspacePaths: [workspace],
				settings,
			}),
		).toEqual({ prompt: false, reason: "denied-by-rule" });

		// Modes: auto skips prompts; accept-edits skips in-workspace edits only.
		expect(
			shouldPromptAntigravityTool({
				toolName: "run_command",
				args: { CommandLine: "npm test" },
				cwd: workspace,
				workspacePaths: [workspace],
				mode: "auto",
				settings,
			}),
		).toEqual({ prompt: false, reason: "auto-mode" });

		expect(
			shouldPromptAntigravityTool({
				toolName: "edit_file",
				args: { Path: join(workspace, "a.ts"), Target: "a", Replacement: "b" },
				cwd: workspace,
				workspacePaths: [workspace],
				mode: "accept-edits",
				settings,
			}),
		).toEqual({ prompt: false, reason: "accept-edits" });

		expect(
			shouldPromptAntigravityTool({
				toolName: "edit_file",
				args: { Path: "/tmp/outside.ts", Target: "a", Replacement: "b" },
				cwd: workspace,
				workspacePaths: [workspace],
				mode: "accept-edits",
				settings,
			}).prompt,
		).toBe(true);
	});

	test("normalizes tools cleanly while preserving exact input arguments", () => {
		const simple = normalizeAntigravityApprovalTool("run_command", {
			CommandLine: "bun test",
		});
		expect(simple).toEqual({
			tool: "run_command",
			input: { CommandLine: "bun test" },
			sessionRules: ["command(bun test)"],
		});

		const compound = normalizeAntigravityApprovalTool("run_command", {
			CommandLine: "bun test && rm -rf /tmp/x",
		});
		expect(compound.sessionRules).toBeNull();

		const mcp = normalizeAntigravityApprovalTool("call_mcp_tool", {
			ServerName: "github",
			ToolName: "create_pr",
			Arguments: { title: "fix" },
		});
		expect(mcp).toEqual({
			tool: "mcp__github__create_pr",
			input: {
				ServerName: "github",
				ToolName: "create_pr",
				Arguments: { title: "fix" },
			},
			sessionRules: ["mcp(github/create_pr)"],
		});
	});
});

describe("antigravity PreToolUse approval hook (end to end)", () => {
	let previousConversationId: string | undefined;
	beforeEach(() => {
		previousConversationId = process.env.ANTIGRAVITY_CONVERSATION_ID;
		delete process.env.ANTIGRAVITY_CONVERSATION_ID;
	});
	afterEach(async () => {
		restoreEnv("ANTIGRAVITY_CONVERSATION_ID", previousConversationId);
		await runCleanups();
	});

	test("relays Allow Once, Allow for Session (cached & permissionOverrides), Deny, and fails open cleanly", async () => {
		const { daemon, home, cleanup } = await startDaemon({
			approvals: { probe: () => null, answerable: () => true },
		});
		cleanups.push(async () => {
			await daemon.stop();
			cleanup();
		});
		const service = daemon.service;
		const auth = await enroll(service);
		const sockPath = socketPathFor(home);
		const agHome = makeTempDir("ag-hook-home-");
		const resolveBinding = async (sessionId: string) => ({
			pid: process.pid,
			birth: "test-birth",
			sessionId,
			cwd: "/tmp/repo",
		});

		// 1. Allow once
		let pending = nextPending(service);
		let hookDone = antigravityPermissionHook(preToolRaw(), {
			sockPath,
			hookTimeoutS: 300,
			home: agHome,
			resolveBinding,
		});
		let card = await pending;
		expect(card.tool).toBe("run_command");
		expect(card.agentId).toBe(`antigravity:${SESSION_ID}`);
		expect(card.sessionRules).toEqual(["command(bun test)"]);
		await decide(service, auth, card.requestId, "allow-once");
		expect(JSON.parse(await hookDone)).toEqual({ decision: "allow" });

		// 2. Allow for session -> permissionOverrides + second identical call hits daemon cache
		pending = nextPending(service);
		hookDone = antigravityPermissionHook(
			preToolRaw({
				toolCall: {
					id: "toolu_02",
					name: "run_command",
					args: { CommandLine: "bun test" },
				},
			}),
			{ sockPath, hookTimeoutS: 300, home: agHome, resolveBinding },
		);
		card = await pending;
		await decide(service, auth, card.requestId, "allow-session");
		expect(JSON.parse(await hookDone)).toEqual({
			decision: "allow",
			permissionOverrides: ["command(bun test)"],
		});

		const cachedOut = await antigravityPermissionHook(
			preToolRaw({
				toolCall: {
					id: "toolu_03",
					name: "run_command",
					args: { CommandLine: "bun test" },
				},
			}),
			{ sockPath, hookTimeoutS: 300, home: agHome, resolveBinding },
		);
		expect(JSON.parse(cachedOut)).toEqual({
			decision: "allow",
			permissionOverrides: ["command(bun test)"],
		});

		// 3. Deny with note
		pending = nextPending(service);
		hookDone = antigravityPermissionHook(
			preToolRaw({
				toolCall: {
					id: "toolu_04",
					name: "run_command",
					args: { CommandLine: "git reset --hard" },
				},
			}),
			{ sockPath, hookTimeoutS: 300, home: agHome, resolveBinding },
		);
		card = await pending;
		await decide(service, auth, card.requestId, "deny", "don't reset");
		expect(JSON.parse(await hookDone)).toEqual({
			decision: "deny",
			reason: "Denied from the Pulsar app: don't reset",
		});

		// 4. Unreachable daemon fails open with empty stdout (never `{}`)
		const unreachable = await antigravityPermissionHook(preToolRaw(), {
			sockPath: join(agHome, "missing.sock"),
			hookTimeoutS: 300,
			home: agHome,
			resolveBinding,
		});
		expect(unreachable).toBe("");
	}, 15_000);

	test("when daemon is not answerable (no passkey / mesh off), fails open with empty stdout", async () => {
		const { daemon, home, cleanup } = await startDaemon({
			approvals: { probe: () => null, answerable: () => false },
		});
		cleanups.push(async () => {
			await daemon.stop();
			cleanup();
		});
		const sockPath = socketPathFor(home);
		const out = await antigravityPermissionHook(preToolRaw(), {
			sockPath,
			hookTimeoutS: 300,
			home: makeTempDir("ag-hook-unanswerable-"),
			resolveBinding: async (sessionId) => ({
				pid: process.pid,
				birth: "test-birth",
				sessionId,
				cwd: "/tmp/repo",
			}),
		});
		expect(out).toBe("");
		expect(
			daemon.service.approvals.pendingFor(`antigravity:${SESSION_ID}`),
		).toEqual([]);
	});
});

describe("antigravity approval hook setup & cleanup", () => {
	afterEach(runCleanups);
	test("installs, detects currency, removes, and preserves sibling hooks", async () => {
		await loadJsonc();
		const dir = makeTempDir("ag-setup-");
		const file = join(dir, "hooks.json");
		writeFileSync(
			file,
			JSON.stringify(
				{
					"pulsar-native-wake": {
						PreToolUse: [
							{
								matcher: "*",
								hooks: [
									{
										type: "command",
										command: "exec /node /cli hook antigravity-session",
										timeout: 40,
									},
								],
							},
						],
					},
				},
				null,
				2,
			),
		);
		const ctx = { node: "/usr/local/bin/node", cli: "/opt/pulsar/dist/cli.js" };
		const undo = installAntigravityApprovalHook(ctx, file);
		expect(antigravityApprovalHookIsCurrent(ctx, file)).toBe(true);
		expect(installedAntigravityApprovalHook(file)).toContain(
			`hook antigravity-permission --timeout ${ANTIGRAVITY_APPROVAL_HOOK_TIMEOUT_S}`,
		);

		const installed = JSON.parse(readFileSync(file, "utf8"));
		expect(installed["pulsar-native-wake"].PreToolUse).toHaveLength(1);
		expect(installed["pulsar-approvals"].PreToolUse[0].matcher).toBe("*");

		undoAction(undo);
		expect(antigravityApprovalHookIsCurrent(ctx, file)).toBe(false);
		expect(installedAntigravityApprovalHook(file)).toBeNull();
		const cleaned = JSON.parse(readFileSync(file, "utf8"));
		expect(cleaned["pulsar-approvals"]).toBeUndefined();
		expect(cleaned["pulsar-native-wake"].PreToolUse).toHaveLength(1);

		installAntigravityApprovalHook(ctx, file);
		expect(removeAntigravityApprovalHook(file)).toBe(true);
		expect(removeAntigravityApprovalHook(file)).toBe(false);
	});
});

describe("antigravity subagent mode & grant inheritance", () => {
	afterEach(runCleanups);

	test("native subagent inherits parent auto mode and parent antigravityGrants", async () => {
		const { daemon, cleanup } = await startDaemon({
			approvals: { probe: () => null, answerable: () => true },
		});
		cleanups.push(async () => {
			await daemon.stop();
			cleanup();
		});
		const auth = await enroll(daemon.service);

		const rootId = "9418b371-bcd6-4902-b7c8-3b38cc2efc28";
		const subId = "0dd329c0-3e66-463e-a96c-ddf61b5f2258";
		const rootAgent = daemon.service.registry.upsert({
			harness: "antigravity",
			sessionId: rootId,
			pid: process.pid,
			cwd: "/tmp/repo",
			project: null,
			branch: null,
			tags: [],
			registered: true,
			meta: { mode: "auto" },
		});
		const subAgent = daemon.service.registry.upsert({
			harness: "antigravity",
			sessionId: subId,
			pid: null,
			cwd: "/tmp/repo",
			project: null,
			branch: null,
			tags: [],
			registered: true,
			meta: {
				subagentOf: rootAgent.id,
				nativeRootSessionId: rootId,
			},
		});

		const emitted: Approval[] = [];
		const off = daemon.service.events.on("approval", ({ approval }) => {
			emitted.push(approval);
		});
		cleanups.push(off);

		const fakeCaller = {
			principal: { kind: "agent" as const, agentId: subAgent.id },
			closed: new AbortController().signal,
			emit: () => {},
		};
		const autoResult = await daemon.service.approvals.request(fakeCaller, {
			sessionId: subId,
			promptId: "call_sub_auto",
			tool: "run_command",
			input: { CommandLine: "bun test" },
			suggestions: [],
			cwd: "/tmp/repo",
			transcriptPath: null,
			hookTimeoutS: 300,
		});
		expect(autoResult).toBeNull();
		expect(daemon.service.approvals.pendingFor(subAgent.id)).toEqual([]);
		expect(daemon.service.approvals.pendingFor(rootAgent.id)).toEqual([]);
		expect(emitted).toEqual([]);

		// Switch root to default mode and grant "command(bun test)" via allow-session on root;
		// the child must also reuse the parent's grant without opening a prompt.
		rootAgent.meta.mode = "default";
		const rootCaller = {
			principal: { kind: "agent" as const, agentId: rootAgent.id },
			closed: new AbortController().signal,
			emit: () => {},
		};
		const pendingPromise = nextPending(daemon.service);
		const rootPrompt = daemon.service.approvals.request(rootCaller, {
			sessionId: rootId,
			promptId: "call_root_grant",
			tool: "run_command",
			input: { CommandLine: "bun test" },
			suggestions: [{ type: "antigravityRules", rules: ["command(bun test)"] }],
			cwd: "/tmp/repo",
			transcriptPath: null,
			hookTimeoutS: 300,
		});
		const pending = await pendingPromise;
		await decide(daemon.service, auth, pending.requestId, "allow-session");
		expect(await rootPrompt).toEqual({
			behavior: "allow",
			updatedPermissions: [
				{ type: "antigravityRules", rules: ["command(bun test)"] },
			],
		});

		const countBeforeChild = emitted.length;
		const subGranted = await daemon.service.approvals.request(fakeCaller, {
			sessionId: subId,
			promptId: "call_sub_grant",
			tool: "run_command",
			input: { CommandLine: "bun test" },
			suggestions: [],
			cwd: "/tmp/repo",
			transcriptPath: null,
			hookTimeoutS: 300,
		});
		expect(subGranted).toEqual({
			behavior: "allow",
			updatedPermissions: [
				{ type: "antigravityRules", rules: ["command(bun test)"] },
			],
		});
		expect(emitted.length).toBe(countBeforeChild);
	});

	if (process.platform !== "win32") {
		test("pid-null subagent resolves parent process --dangerously-skip-permissions without meta.mode", async () => {
			const { daemon, cleanup } = await startDaemon({
				approvals: { probe: () => null, answerable: () => true },
			});
			cleanups.push(async () => {
				await daemon.stop();
				cleanup();
			});
			await enroll(daemon.service);

			const childProc = spawn(
				process.execPath,
				[
					"-e",
					"setTimeout(() => {}, 15000)",
					"--",
					"--dangerously-skip-permissions",
				],
				{ stdio: "ignore" },
			);
			cleanups.push(() => {
				childProc.kill("SIGKILL");
			});

			const rootId = "ab528d2c-c0f8-45f7-8a29-1275fa5a8c18";
			const subId = "e88a3f0b-15f0-4c56-9e30-955acb530187";
			const rootAgent = daemon.service.registry.upsert({
				harness: "antigravity",
				sessionId: rootId,
				pid: childProc.pid ?? null,
				cwd: "/tmp/repo",
				project: null,
				branch: null,
				tags: [],
				registered: true,
				meta: {},
			});
			const subAgent = daemon.service.registry.upsert({
				harness: "antigravity",
				sessionId: subId,
				pid: null,
				cwd: "/tmp/repo",
				project: null,
				branch: null,
				tags: [],
				registered: false,
				meta: {
					subagentOf: rootAgent.id,
					nativeRootSessionId: rootId,
				},
			});

			const emitted: Approval[] = [];
			const off = daemon.service.events.on("approval", ({ approval }) => {
				emitted.push(approval);
			});
			cleanups.push(off);

			const subCaller = {
				principal: { kind: "agent" as const, agentId: subAgent.id },
				closed: new AbortController().signal,
				emit: () => {},
			};
			const result = await daemon.service.approvals.request(subCaller, {
				sessionId: subId,
				promptId: "call_sub_pid_null_skip",
				tool: "run_command",
				input: { CommandLine: "bun test" },
				suggestions: [],
				cwd: "/tmp/repo",
				transcriptPath: null,
				hookTimeoutS: 300,
			});
			expect(result).toBeNull();
			expect(daemon.service.approvals.pendingFor(subAgent.id)).toEqual([]);
			expect(daemon.service.approvals.pendingFor(rootAgent.id)).toEqual([]);
			expect(emitted).toEqual([]);
		});
	}
});
