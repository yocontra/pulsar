import { DaemonClient } from "../client.ts";
import { startNativeWake } from "../native-wake.ts";
import { PROTOCOL_VERSION } from "../types.ts";
import {
	ANTIGRAVITY_HOOK_TIMEOUT_SECONDS,
	antigravityHookConfig,
} from "./antigravity-hook-config.ts";
import {
	antigravityBinding,
	antigravityParent,
	validHookSession,
} from "./antigravity-wake.ts";

type HookOutput = {
	injectSteps?: Array<{ userMessage: string }>;
	terminationBehavior?: "terminate" | "force_continue";
	decision?: "continue" | "deny";
	reason?: string;
};
type HookMessage = { id: string; text: string };

/**
 * Antigravity reads one JSON object from stdout before it invokes the model.
 * `PreToolUse` is different: agy 1.5.25 treats `{}` (no `decision`) as a deny,
 * and `"allow"` would skip the user's own permission rules. Empty stdout fails
 * open into the normal permission flow, so that hook writes nothing (`null`)
 * unless the operator asked to stop.
 */
export async function antigravitySessionHook(
	raw: string,
	write: (result: HookOutput | null) => Promise<void>,
) {
	const client = new DaemonClient();
	const deadline = Date.now() + (ANTIGRAVITY_HOOK_TIMEOUT_SECONDS - 2) * 1000;
	const remaining = () => Math.max(1, deadline - Date.now());
	let messages: HookMessage[] = [];
	let afterInvocation = false;
	let pre = false;
	// Unknown until stdin parses; unparsed input must never print `{}`.
	let preTool = true;
	let continueTurn = false;
	let terminate = false;
	let denyTool = false;
	try {
		const input = JSON.parse(raw);
		const start = input.hookEventName === "SessionStart";
		afterInvocation = input.hookEventName === "PostInvocation";
		pre = input.hookEventName === "PreInvocation";
		preTool = input?.hookEventName === "PreToolUse";
		const end = input.hookEventName === "Stop";
		// Protojson omits default proto3 values (`0`, `false`, `""`).
		const invocationNum =
			pre && input.invocationNum === undefined ? 0 : input.invocationNum;
		const executionNum =
			end && input.executionNum === undefined ? 0 : input.executionNum;
		const continuationInactive =
			input.continuationActive === false ||
			input.continuationActive === undefined;
		const noError = input.error === "" || input.error === undefined;
		const status =
			pre && Number.isSafeInteger(invocationNum) && invocationNum >= 0
				? "busy"
				: end && input.fullyIdle === true && continuationInactive
					? "idle"
					: undefined;
		const interrupted =
			end &&
			status === "idle" &&
			((typeof input.terminationReason === "string" &&
				input.terminationReason !== "" &&
				input.terminationReason !== "NO_TOOL_CALL") ||
				(typeof input.error === "string" && input.error !== ""));
		const stop =
			end &&
			input.terminationReason === "NO_TOOL_CALL" &&
			input.fullyIdle === true &&
			continuationInactive &&
			noError &&
			Number.isSafeInteger(executionNum) &&
			executionNum >= 0;
		if (
			(start || afterInvocation || pre || end || preTool) &&
			typeof input.conversationId === "string" &&
			validHookSession(input.conversationId)
		) {
			await client.connect(false);
			const parent = await antigravityParent();
			const probe =
				parent !== null &&
				(preTool || (!process.env.ANTIGRAVITY_LS_ADDRESS && !start))
					? await client.call<{ nativeHookIdle?: boolean }>(
							"hello",
							{
								protocol: PROTOCOL_VERSION,
								nativeHookIdle: {
									startsTurn: pre && invocationNum === 0,
									preTool: preTool || undefined,
									status,
									pid: parent,
									sessionId: input.conversationId,
								},
							},
							remaining(),
						)
					: null;
			const binding = probe?.nativeHookIdle
				? null
				: await antigravityBinding(input.conversationId, parent);
			const rootMismatch =
				typeof input.rootConversationId === "string" &&
				input.rootConversationId !== input.conversationId &&
				binding?.rootSessionId &&
				binding.rootSessionId !== input.rootConversationId;
			if (binding && !rootMismatch) {
				if (!end && !preTool)
					await startNativeWake(
						"antigravity",
						binding.sessionId,
						binding,
						start,
					);
				const { agent } = await client.call<{ agent: { id: string } }>(
					"hello",
					{
						protocol: PROTOCOL_VERSION,
						registration: {
							harness: "antigravity",
							role: "cli",
							pid: binding.pid,
							sessionId: binding.sessionId,
							...(binding.rootSessionId
								? { meta: { nativeRootSessionId: binding.rootSessionId } }
								: {}),
							cwd: binding.cwd,
							project: null,
							branch: null,
							tags: [],
						},
					},
					remaining(),
				);
				const expected = binding.rootSessionId
					? `antigravity:${binding.rootSessionId}/sub:${binding.sessionId}`
					: `antigravity:${binding.sessionId}`;
				if (agent.id === expected) {
					const config = await antigravityHookConfig();
					({
						messages,
						continueTurn = false,
						terminate = false,
						denyTool = false,
					} = await client.call<{
						messages: HookMessage[];
						continueTurn?: boolean;
						terminate?: boolean;
						denyTool?: boolean;
					}>(
						stop ? "native.hook.continue" : "native.hook.collect",
						{
							pid: binding.pid,
							sessionId: binding.sessionId,
							phase: preTool
								? "pre-tool"
								: end
									? "end"
									: afterInvocation
										? "post"
										: pre
											? "pre"
											: "start",
							status,
							...(interrupted && { interrupted: true }),
							initialNumSteps: input.initialNumSteps,
							invocationNum,
							first: pre && invocationNum === 0,
							...(pre &&
							Number.isSafeInteger(invocationNum) &&
							invocationNum >= 0
								? { invocation: invocationNum }
								: {}),
							...(stop ? { stopExecution: executionNum } : {}),
							hookRevision: config?.installed ? config.revision : undefined,
						},
						remaining(),
					));
				}
			}
		}
	} catch {
		// A missing daemon or an unidentified session must never block the host.
	}
	try {
		await write(
			preTool
				? denyTool
					? { decision: "deny", reason: "Stopped by the Pulsar operator." }
					: null
				: terminate && (afterInvocation || pre)
					? { terminationBehavior: "terminate" }
					: continueTurn
						? {
								decision: "continue",
								reason: "Check for the next queued user message.",
							}
						: messages.length
							? {
									injectSteps: messages.map(({ text }) => ({
										userMessage: text,
									})),
									...(afterInvocation && {
										terminationBehavior: "force_continue" as const,
									}),
								}
							: {},
		);
		await Promise.allSettled(
			messages.map(({ id }) =>
				client.call("ack", { messageId: id, via: "native-hook" }, 500),
			),
		);
	} finally {
		client.close();
	}
}
