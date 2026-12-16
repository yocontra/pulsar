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
const SID = "ec33ebf9-0cba-4100-8142-c61503f6c587";
const cleanups: (() => void | Promise<void>)[] = [];
const runCleanups = async () => {
	for (const fn of cleanups.splice(0).reverse()) await fn();
};
const mkTmp = (prefix: string) => {
	const d = mkdtempSync(join(tmpdir(), prefix));
	cleanups.push(() => rmSync(d, { recursive: true, force: true }));
	return d;
};
const preToolRaw = (
	id = "toolu_01",
	name = "run_command",
	args: Record<string, unknown> = {
		CommandLine: "bun test",
		BypassSandbox: true,
	},
) =>
	JSON.stringify({
		hookEventName: "PreToolUse",
		conversationId: SID,
		cwd: "/tmp/repo",
		workspacePaths: ["/tmp/repo"],
		transcriptPath: "/tmp/transcript.jsonl",
		stepIdx: 12,
		toolCall: { id, name, args },
	});
const nextPending = (service: PulsarService): Promise<Approval> =>
	new Promise((resolve) => {
		const off = service.events.on("approval", ({ approval }) => {
			if (approval.state === "pending") {
				off();
				resolve(approval);
			}
		});
	});

async function startRig(answerable: () => boolean) {
	const { daemon, home, cleanup } = await startDaemon({
		approvals: { probe: () => null, answerable },
	});
	cleanups.push(async () => {
		await daemon.stop();
		cleanup();
	});
	const auth = new SoftAuthenticator({ origin: ORIGIN, rpId: "localhost" });
	await daemon.service.approvals.passkeys.verifyRegistration(
		"me@example.com",
		rp,
		auth.register(
			await daemon.service.approvals.passkeys.registrationOptions(
				"me@example.com",
				rp,
				{ label: "iPhone" },
			),
		),
	);
	return { home, service: daemon.service, auth };
}
async function decide(
	service: PulsarService,
	auth: SoftAuthenticator,
	id: string,
	decision: "allow-once" | "allow-session" | "deny",
	note?: string,
) {
	const opts = await service.approvals.options(user, rp, id, decision, {
		note: note ?? null,
	});
	return service.approvals.decide(user, rp, id, {
		decision,
		...(note && { note }),
		assertion: auth.assert(
			(opts as { options: { challenge: string } }).options,
		),
	});
}

describe("antigravity permission rules", () => {
	afterEach(runCleanups);
	test("evaluates safe tools, workspace boundaries, rules, modes & normalizes input", async () => {
		const home = mkTmp("ag-perms-home-");
		const ws = join(home, "repo");
		mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });
		mkdirSync(join(ws, ".gemini"), { recursive: true });
		writeFileSync(
			join(home, ".gemini", "antigravity-cli", "settings.json"),
			JSON.stringify({
				allowNonWorkspaceAccess: false,
				permissions: {
					allow: ["mcp(pulsar/*)", "command(git *)"],
					deny: ["command(rm -rf *)"],
				},
			}),
		);
		writeFileSync(
			join(ws, ".gemini", "settings.json"),
			JSON.stringify({ permissions: { ask: ["command(git push*)"] } }),
		);
		const settings = await loadAntigravityPermissionSettings({
			cwd: ws,
			workspacePaths: [ws],
			home,
		});

		const chk = (
			toolName: string,
			args: Record<string, unknown>,
			over: Record<string, unknown>,
			want: Record<string, unknown>,
		) =>
			expect(
				shouldPromptAntigravityTool({
					toolName,
					args,
					cwd: ws,
					workspacePaths: [ws],
					settings,
					...over,
				}),
			).toMatchObject(want);
		chk("grep_search", { Query: "foo" }, {}, { prompt: false });
		chk(
			"read_file",
			{ Path: "/etc/passwd" },
			{},
			{ prompt: true, reason: "non-workspace-read" },
		);
		chk(
			"run_command",
			{ CommandLine: "bun test" },
			{},
			{ prompt: false, reason: "sandboxed-command" },
		);
		chk(
			"run_command",
			{ CommandLine: "bun test", BypassSandbox: false },
			{},
			{ prompt: false, reason: "sandboxed-command" },
		);
		chk(
			"run_command",
			{ CommandLine: "bun test", BypassSandbox: true },
			{},
			{ prompt: true, reason: "tool" },
		);
		chk(
			"run_command",
			{ CommandLine: "git status", BypassSandbox: true },
			{},
			{ prompt: false, reason: "allowed-by-rule" },
		);
		chk(
			"run_command",
			{ CommandLine: "git push origin main" },
			{},
			{ prompt: true, reason: "ask-rule" },
		);
		chk(
			"run_command",
			{ CommandLine: "rm -rf /tmp/foo" },
			{},
			{ prompt: false, reason: "denied-by-rule" },
		);
		chk(
			"edit_file",
			{ Path: join(ws, "a.ts"), Target: "a", Replacement: "b" },
			{ mode: "accept-edits" },
			{ prompt: false, reason: "accept-edits" },
		);
		chk(
			"edit_file",
			{ Path: join(ws, "a.ts"), Target: "a", Replacement: "b" },
			{ mode: null },
			{ prompt: false, reason: "workspace-edit" },
		);
		chk(
			"write_file",
			{ Path: "/tmp/outside.ts", Content: "x" },
			{ mode: null },
			{ prompt: true, reason: "non-workspace-edit" },
		);

		expect([
			normalizeAntigravityApprovalTool("run_command", {
				CommandLine: "bun test",
			}),
			normalizeAntigravityApprovalTool("run_command", {
				CommandLine: "bun test && rm -rf /tmp/x",
			}),
			normalizeAntigravityApprovalTool("call_mcp_tool", {
				ServerName: "github",
				ToolName: "create_pr",
				Arguments: { title: "fix" },
			}),
		]).toEqual([
			{
				tool: "run_command",
				input: { CommandLine: "bun test" },
				sessionRules: ["command(bun test)"],
			},
			expect.objectContaining({ sessionRules: null }),
			expect.objectContaining({
				tool: "mcp__github__create_pr",
				sessionRules: ["mcp(github/create_pr)"],
			}),
		]);
	});
});

describe("antigravity PreToolUse hook & setup", () => {
	let prevConv: string | undefined;
	beforeEach(() => {
		prevConv = process.env.ANTIGRAVITY_CONVERSATION_ID;
		delete process.env.ANTIGRAVITY_CONVERSATION_ID;
	});
	afterEach(async () => {
		restoreEnv("ANTIGRAVITY_CONVERSATION_ID", prevConv);
		await runCleanups();
	});

	test("relays allow-once, allow-session, deny, and fails open when unanswerable/unreachable", async () => {
		let canAnswer = true;
		const { home, service, auth } = await startRig(() => canAnswer);
		const agHome = mkTmp("ag-hook-home-");
		const opts = {
			sockPath: socketPathFor(home),
			hookTimeoutS: 300,
			home: agHome,
			resolveBinding: async (sessionId: string) => ({
				pid: process.pid,
				birth: "test-birth",
				sessionId,
				cwd: "/tmp/repo",
			}),
		};
		const runHook = async (
			id: string,
			cmd: string,
			decision?: "allow-once" | "allow-session" | "deny",
			note?: string,
		) => {
			const pending = decision ? nextPending(service) : null;
			const done = antigravityPermissionHook(
				preToolRaw(id, "run_command", {
					CommandLine: cmd,
					BypassSandbox: true,
				}),
				opts,
			);
			if (decision && pending) {
				const card = await pending;
				if (id === "toolu_01")
					expect(card).toMatchObject({
						tool: "run_command",
						agentId: `antigravity:${SID}`,
						sessionRules: ["command(bun test)"],
					});
				await decide(service, auth, card.requestId, decision, note);
			}
			return JSON.parse(await done);
		};

		expect(await runHook("toolu_01", "bun test", "allow-once")).toEqual({
			decision: "allow",
		});
		expect(await runHook("toolu_02", "bun test", "allow-session")).toEqual({
			decision: "allow",
			permissionOverrides: ["command(bun test)"],
		});
		expect(
			await runHook("toolu_04", "git reset --hard", "deny", "don't reset"),
		).toEqual({
			decision: "deny",
			reason: "Denied from the Pulsar app: don't reset",
		});
		canAnswer = false;
		expect([
			await antigravityPermissionHook(preToolRaw(), {
				...opts,
				sockPath: join(agHome, "missing.sock"),
			}),
			await antigravityPermissionHook(
				preToolRaw("toolu_05", "run_command", {
					CommandLine: "pytest",
					BypassSandbox: true,
				}),
				{
					...opts,
					home: mkTmp("ag-hook-un-"),
				},
			),
			await antigravityPermissionHook(
				JSON.stringify({
					hookEventName: "PreToolUse",
					conversationId: SID,
					cwd: "/tmp/repo",
					workspacePaths: ["/tmp/repo"],
					artifactDirectoryPath: `/Users/demo/.gemini/antigravity-cli/brain/${SID}/artifacts`,
					toolCall: {
						id: "toolu_06",
						name: "write_file",
						args: {
							Path: `/Users/demo/.gemini/antigravity-cli/brain/${SID}/scratch/notes.md`,
							Content: "hi",
						},
					},
				}),
				{
					...opts,
					resolveBinding: async () => {
						throw new Error("should not bind");
					},
				},
			),
			service.approvals.pendingFor(`antigravity:${SID}`),
		]).toEqual(["", "", "", []]);
	}, 15_000);

	test("installs, detects currency, removes & preserves sibling hooks", async () => {
		await loadJsonc();
		const file = join(mkTmp("ag-setup-"), "hooks.json");
		writeFileSync(
			file,
			JSON.stringify({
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
			}),
		);
		const ctx = { node: "/usr/local/bin/node", cli: "/opt/pulsar/dist/cli.js" };
		const undo = installAntigravityApprovalHook(ctx, file);
		expect(antigravityApprovalHookIsCurrent(ctx, file)).toBe(true);
		expect(installedAntigravityApprovalHook(file)).toContain(
			`hook antigravity-permission --timeout ${ANTIGRAVITY_APPROVAL_HOOK_TIMEOUT_S}`,
		);
		const installed = JSON.parse(readFileSync(file, "utf8"));
		expect([
			installed["pulsar-native-wake"].PreToolUse.length,
			installed["pulsar-approvals"].PreToolUse[0].matcher,
		]).toEqual([1, "*"]);
		undoAction(undo);
		expect([
			antigravityApprovalHookIsCurrent(ctx, file),
			installedAntigravityApprovalHook(file),
		]).toEqual([false, null]);
		installAntigravityApprovalHook(ctx, file);
		expect(removeAntigravityApprovalHook(file)).toBe(true);
	});
});

describe("antigravity subagent mode & grant inheritance", () => {
	afterEach(runCleanups);
	test("native subagent inherits auto mode, grants & pid-null skip-permissions", async () => {
		const { service, auth } = await startRig(() => true);
		const emitted: Approval[] = [];
		cleanups.push(
			service.events.on("approval", ({ approval }) => emitted.push(approval)),
		);
		const rootId = "9418b371-bcd6-4902-b7c8-3b38cc2efc28";
		const subId = "0dd329c0-3e66-463e-a96c-ddf61b5f2258";
		const upsert = (
			sessionId: string,
			pid: number | null,
			meta: Record<string, string>,
			registered = true,
		) =>
			service.registry.upsert({
				harness: "antigravity",
				sessionId,
				pid,
				cwd: "/tmp/repo",
				project: null,
				branch: null,
				tags: [],
				registered,
				meta,
			});
		const ask = (
			agentId: string,
			sessionId: string,
			promptId: string,
			suggestions: Array<{ type: "antigravityRules"; rules: string[] }> = [],
		) =>
			service.approvals.request(
				{
					principal: { kind: "agent", agentId },
					closed: new AbortController().signal,
					emit: () => {},
				},
				{
					sessionId,
					promptId,
					tool: "run_command",
					input: { CommandLine: "bun test" },
					suggestions,
					cwd: "/tmp/repo",
					transcriptPath: null,
					hookTimeoutS: 300,
				},
			);

		const rootAgent = upsert(rootId, process.pid, { mode: "auto" });
		const subAgent = upsert(subId, null, {
			subagentOf: rootAgent.id,
			nativeRootSessionId: rootId,
		});
		expect([await ask(subAgent.id, subId, "call_sub_auto"), emitted]).toEqual([
			null,
			[],
		]);

		rootAgent.meta.mode = "default";
		const pendingPromise = nextPending(service);
		const rootPrompt = ask(rootAgent.id, rootId, "call_root_grant", [
			{ type: "antigravityRules", rules: ["command(bun test)"] },
		]);
		await decide(
			service,
			auth,
			(await pendingPromise).requestId,
			"allow-session",
		);
		const expectedGrant = {
			behavior: "allow" as const,
			updatedPermissions: [
				{ type: "antigravityRules", rules: ["command(bun test)"] },
			],
		};
		expect(await rootPrompt).toEqual(expectedGrant);
		const countBeforeChild = emitted.length;
		expect([
			await ask(subAgent.id, subId, "call_sub_grant"),
			emitted.length,
		]).toEqual([expectedGrant, countBeforeChild]);

		if (process.platform !== "win32") {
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
			const skipRoot = upsert(
				"ab528d2c-c0f8-45f7-8a29-1275fa5a8c18",
				childProc.pid ?? null,
				{},
			);
			const skipSub = upsert(
				"e88a3f0b-15f0-4c56-9e30-955acb530187",
				null,
				{ subagentOf: skipRoot.id, nativeRootSessionId: skipRoot.sessionId! },
				false,
			);
			expect([
				await ask(skipSub.id, skipSub.sessionId!, "call_sub_pid_null_skip"),
				emitted.length,
			]).toEqual([null, countBeforeChild]);
		}
	});
});
