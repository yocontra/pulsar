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
		options: options.map(({ name, kind, optionId }, index) => {
			// Select answers use labels. Keep the ordinal even after label truncation.
			const label =
				`${index + 1}. ${Object.hasOwn(scopeNames, kind) ? scopeNames[kind] : kind} — ${name}`.slice(
					0,
					500,
				);
			ids.set(label, optionId);
			return { label };
		}),
	});
	if (prompt?.kind !== "select" || prompt.options.length !== options.length)
		return null;
	return { prompt, ids };
}
