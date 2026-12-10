import { APPROVAL_RETRY_MS, approvalAttempt, giveUpMs } from "../hook.ts";
import { checkedSocketPath } from "../paths.ts";
import type { Registration } from "../types.ts";
import {
	loadAntigravityPermissionSettings,
	normalizeAntigravityApprovalTool,
	shouldPromptAntigravityTool,
} from "./antigravity-permission.ts";
import {
	antigravityBinding,
	antigravityParent,
	type NativeBinding,
	validHookSession,
} from "./antigravity-wake.ts";

interface PreToolHookInput {
	hookEventName?: unknown;
	conversationId?: unknown;
	rootConversationId?: unknown;
	cwd?: unknown;
	workspacePaths?: unknown;
	transcriptPath?: unknown;
	stepIdx?: unknown;
	toolCall?: {
		id?: unknown;
		name?: unknown;
		args?: unknown;
	};
}

const str = (v: unknown) => (typeof v === "string" && v ? v : null);

function isPlainObject(v: unknown): v is Record<string, unknown> {
	return v !== null && typeof v === "object" && !Array.isArray(v);
}

function antigravityPreToolOutput(decision: unknown): string {
	if (!isPlainObject(decision)) return "";
	if (decision.behavior === "deny") {
		const reason =
			typeof decision.message === "string" && decision.message
				? decision.message
				: "Denied from the Pulsar app";
		return JSON.stringify({ decision: "deny", reason });
	}
	if (decision.behavior === "allow") {
		const permissionOverrides: string[] = [];
		if (Array.isArray(decision.updatedPermissions)) {
			for (const item of decision.updatedPermissions) {
				if (
					isPlainObject(item) &&
					item.type === "antigravityRules" &&
					Array.isArray(item.rules)
				) {
					for (const rule of item.rules) {
						if (typeof rule === "string" && rule)
							permissionOverrides.push(rule);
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

/**
 * `pulsar hook antigravity-permission`: Antigravity CLI's `PreToolUse` approval relay.
 *
 * Prints `{"decision":"allow",...}` or `{"decision":"deny","reason":"..."}`, or `""`
 * (empty stdout) so Antigravity falls open into its normal permission engine and
 * terminal prompt. Never outputs `{}` because agy >= 1.5.25 treats it as a deny.
 */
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
	const args = isPlainObject(input.toolCall?.args) ? input.toolCall.args : {};
	const cwd = str(input.cwd);
	const workspacePaths = Array.isArray(input.workspacePaths)
		? input.workspacePaths.filter(
				(p): p is string => typeof p === "string" && !!p,
			)
		: [];
	const rootConversationId = str(input.rootConversationId);

	const settings = await loadAntigravityPermissionSettings({
		cwd,
		workspacePaths,
		...(opts.home ? { home: opts.home } : {}),
	});
	const check = shouldPromptAntigravityTool({
		toolName,
		args,
		cwd,
		workspacePaths,
		mode: null,
		settings,
	});
	if (!check.prompt) return "";

	const binding = opts.resolveBinding
		? await opts.resolveBinding(conversationId)
		: await antigravityBinding(conversationId, await antigravityParent());
	if (!binding) return "";
	const rootMismatch =
		rootConversationId &&
		rootConversationId !== conversationId &&
		binding.rootSessionId &&
		binding.rootSessionId !== rootConversationId;
	if (rootMismatch) return "";

	let sock: string;
	try {
		sock = opts.sockPath ?? (await checkedSocketPath());
	} catch {
		return "";
	}

	const normalized = normalizeAntigravityApprovalTool(toolName, args, {
		cwd: cwd ?? binding.cwd,
		workspacePaths,
	});
	const registration: Registration = {
		role: "cli",
		harness: "antigravity",
		sessionId: binding.sessionId,
		pid: binding.pid,
		...(binding.rootSessionId
			? { meta: { nativeRootSessionId: binding.rootSessionId } }
			: {}),
		cwd: binding.cwd,
		project: null,
		branch: null,
		tags: [],
	};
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
