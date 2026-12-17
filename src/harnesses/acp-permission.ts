import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import { cleanPrompt } from "../service/interactions.ts";

export function antigravityPermissionChild(
	toolCallId: unknown,
): string | undefined {
	if (typeof toolCallId !== "string" || toolCallId.length !== 73) return;
	return /^([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}):[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.exec(
		toolCallId,
	)?.[1];
}

const SECURITY_WARNING_LIMIT = 512;

export function antigravitySecurityWarning(
	option: RequestPermissionRequest["options"][number],
): string | undefined {
	const meta = (option as { _meta?: unknown })._meta;
	if (!meta || typeof meta !== "object" || Array.isArray(meta)) return;
	const raw = (meta as Record<string, unknown>)["agy.security.warning"];
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
	const obj = raw as { message?: unknown; title?: unknown };
	const message = typeof obj.message === "string" ? obj.message.trim() : "";
	const title = typeof obj.title === "string" ? obj.title.trim() : "";
	const text = message || title;
	if (!text) return;
	if (text.length <= SECURITY_WARNING_LIMIT) return text;
	const prefix = text
		.slice(0, SECURITY_WARNING_LIMIT - 3)
		.replace(/[\uD800-\uDBFF]$/u, "");
	return `${prefix}...`;
}

const COMMAND_KEYS = [
	"CommandLine",
	"command_line",
	"commandLine",
	"command",
] as const;

function firstCommandField(
	value: unknown,
): { key: (typeof COMMAND_KEYS)[number]; cmd: string } | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return;
	const rec = value as Record<string, unknown>;
	for (const key of COMMAND_KEYS) {
		const raw = rec[key];
		if (typeof raw === "string" && raw.trim()) return { key, cmd: raw };
	}
}

export function antigravityPermissionArguments(
	tool: RequestPermissionRequest["toolCall"],
	pendingInput?: unknown,
): unknown {
	const base = permissionArguments(tool);
	if (base === undefined) return pendingInput;
	const raw = firstCommandField(base);
	const full = firstCommandField(pendingInput);
	if (
		raw &&
		full &&
		full.cmd.length > raw.cmd.length &&
		(full.cmd.startsWith(raw.cmd) ||
			(raw.cmd.endsWith("...") && full.cmd.startsWith(raw.cmd.slice(0, -3))))
	)
		return { ...(base as Record<string, unknown>), [raw.key]: full.cmd };
	return base;
}

export function permissionArguments(
	tool: RequestPermissionRequest["toolCall"],
): unknown {
	if (tool.rawInput != null) return tool.rawInput;
	if (tool.kind !== "edit" || !tool.content?.length) return undefined;
	const changes = [];
	for (const item of tool.content) {
		if (
			item.type !== "diff" ||
			!item.path?.trim() ||
			typeof item.newText !== "string"
		)
			return undefined;
		changes.push({
			path: item.path,
			oldText: item.oldText ?? null,
			newText: item.newText,
		});
	}
	return { changes };
}

export function codexAcpPlan(request: RequestPermissionRequest) {
	const { rawInput, kind, toolCallId } = request.toolCall;
	const plan = (rawInput as { plan?: unknown } | null)?.plan;
	if (
		!/^plan-review:.+/.test(toolCallId) ||
		kind !== "switch_mode" ||
		typeof plan !== "string" ||
		!plan.trim()
	)
		return null;
	const approve = request.options.find(
		(option) =>
			option.optionId === "implement_plan" && option.kind === "allow_once",
	);
	const revise = request.options.find(
		(option) =>
			option.optionId === "revise_plan" && option.kind === "reject_once",
	);
	if (!approve || !revise) return null;
	return cleanPrompt({
		kind: "plan",
		plan,
		planFile: null,
		choices: [
			{ id: approve.optionId, label: approve.name, approves: true },
			{ id: revise.optionId, label: revise.name, approves: false },
		],
	});
}

const scopeNames: Record<string, string> = {
	allow_once: "Allow once",
	allow_always: "Always allow",
	reject_once: "Deny once",
	reject_always: "Always deny",
};

export function permissionChoices(
	options: RequestPermissionRequest["options"],
	missingInput: boolean,
) {
	const ids = new Map<string, string>();
	const prompt = cleanPrompt({
		kind: "select",
		title: missingInput
			? "The provider omitted the tool arguments. Choose a permission."
			: "Choose a permission.",
		options: options.map((option, index) => {
			const { name, kind, optionId } = option;
			// Select answers use labels. Keep the ordinal even after label truncation.
			const label =
				`${index + 1}. ${Object.hasOwn(scopeNames, kind) ? scopeNames[kind] : kind} — ${name}`.slice(
					0,
					500,
				);
			const description = antigravitySecurityWarning(option);
			ids.set(label, optionId);
			return description ? { label, description } : { label };
		}),
	});
	if (prompt?.kind !== "select" || prompt.options.length !== options.length)
		return null;
	return { prompt, ids };
}
