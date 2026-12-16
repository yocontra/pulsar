import { basename, dirname } from "node:path";
import { APPROVAL_RETRY_MS, approvalAttempt, giveUpMs } from "../hook.ts";
import { checkedSocketPath } from "../paths.ts";
import {
	loadAntigravityPermissionSettings,
	normalizeAntigravityApprovalTool,
	shouldPromptAntigravityTool,
} from "./antigravity-permission.ts";
import {
	antigravityBinding,
	antigravityCliRegistration,
	antigravityParent,
	antigravityRootMismatch,
	type NativeBinding,
	validHookSession,
} from "./antigravity-wake.ts";
import { str as rawStr, rec } from "./shared.ts";

interface PreToolHookInput {
	hookEventName?: unknown;
	conversationId?: unknown;
	rootConversationId?: unknown;
	cwd?: unknown;
	workspacePaths?: unknown;
	artifactDirectoryPath?: unknown;
	transcriptPath?: unknown;
	stepIdx?: unknown;
	mode?: unknown;
	permissionMode?: unknown;
	toolCall?: {
		id?: unknown;
		name?: unknown;
		args?: unknown;
	};
}

const str = (v: unknown) => rawStr(v) || null;

function antigravityPreToolOutput(decision: unknown): string {
	const d = rec(decision);
	if (!d) return "";
	if (d.behavior === "deny") {
		const reason = str(d.message) ?? "Denied from the Pulsar app";
		return JSON.stringify({ decision: "deny", reason });
	}
	if (d.behavior === "allow") {
		const permissionOverrides: string[] = [];
		if (Array.isArray(d.updatedPermissions)) {
			for (const item of d.updatedPermissions) {
				const obj = rec(item);
				if (obj?.type === "antigravityRules" && Array.isArray(obj.rules)) {
					for (const rule of obj.rules) {
						const r = str(rule);
						if (r) permissionOverrides.push(r);
					}
				}
			}
		}
		return JSON.stringify({
			decision: "allow",
			...(permissionOverrides.length ? { permissionOverrides } : {}),
		});
	}
	return "";
}

export async function antigravityPermissionHook(
	raw: string,
	opts: {
		sockPath?: string;
		hookTimeoutS?: number | null;
		home?: string;
		now?: () => number;
		resolveBinding?: (sessionId: string) => Promise<NativeBinding | null>;
	} = {},
): Promise<string> {
	const now = opts.now ?? Date.now;
	const started = now();
	let input: PreToolHookInput;
	try {
		input = JSON.parse(raw) as PreToolHookInput;
	} catch {
		return "";
	}
	if (input?.hookEventName !== "PreToolUse") return "";
	const conversationId = str(input.conversationId);
	const toolName = str(input.toolCall?.name);
	if (!conversationId || !toolName || !validHookSession(conversationId))
		return "";
	const args = rec(input.toolCall?.args) ?? {};
	const cwd = str(input.cwd);
	const workspacePaths = Array.isArray(input.workspacePaths)
		? input.workspacePaths.filter(
				(p): p is string => typeof p === "string" && !!p,
			)
		: [];
	const rootConversationId = str(input.rootConversationId);
	const artifactDir = str(input.artifactDirectoryPath);
	const effectiveWorkspacePaths = [...workspacePaths];
	if (artifactDir) {
		effectiveWorkspacePaths.push(artifactDir);
		const parent = dirname(artifactDir);
		const parentName = basename(parent);
		if (
			basename(artifactDir) === "artifacts" ||
			parentName === conversationId ||
			(rootConversationId && parentName === rootConversationId)
		) {
			effectiveWorkspacePaths.push(parent);
		}
	}

	const settings = await loadAntigravityPermissionSettings({
		cwd,
		workspacePaths: effectiveWorkspacePaths,
		...(opts.home ? { home: opts.home } : {}),
	});
	const check = shouldPromptAntigravityTool({
		toolName,
		args,
		cwd,
		workspacePaths: effectiveWorkspacePaths,
		mode: str(input.mode) ?? str(input.permissionMode) ?? null,
		settings,
	});
	if (!check.prompt) return "";

	const binding = opts.resolveBinding
		? await opts.resolveBinding(conversationId)
		: await antigravityBinding(conversationId, await antigravityParent());
	if (
		!binding ||
		antigravityRootMismatch(rootConversationId, conversationId, binding)
	)
		return "";

	let sock: string;
	try {
		sock = opts.sockPath ?? (await checkedSocketPath());
	} catch {
		return "";
	}

	const normalized = normalizeAntigravityApprovalTool(toolName, args, {
		cwd: cwd ?? binding.cwd,
		workspacePaths: effectiveWorkspacePaths,
	});
	const registration = antigravityCliRegistration(binding);
	const promptId =
		str(input.toolCall?.id) ??
		(Number.isSafeInteger(input.stepIdx) ? `step:${input.stepIdx}` : null);
	const request = {
		sessionId: binding.sessionId,
		promptId,
		tool: normalized.tool,
		input: normalized.input,
		suggestions: normalized.sessionRules
			? [{ type: "antigravityRules", rules: normalized.sessionRules }]
			: [],
		cwd: cwd ?? binding.cwd,
		transcriptPath: str(input.transcriptPath),
		...(opts.hookTimeoutS ? { hookTimeoutS: opts.hookTimeoutS } : {}),
	};

	const hookTimeoutS = opts.hookTimeoutS ?? null;
	const deadline = started + giveUpMs(hookTimeoutS);
	let connected = false;
	for (let tries = 0; ; tries++) {
		const elapsedMs = now() - started;
		const r = await approvalAttempt(
			sock,
			registration,
			tries ? { ...request, elapsedMs } : request,
			connected,
		);
		if (r.kind === "answer") return antigravityPreToolOutput(r.decision);
		connected ||= r.connected;
		if (!connected && tries >= 3) return "";
		const wait =
			APPROVAL_RETRY_MS[Math.min(tries, APPROVAL_RETRY_MS.length - 1)]!;
		if (now() + wait >= deadline) return "";
		await new Promise((res) => setTimeout(res, wait));
	}
}
