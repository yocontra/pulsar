import type {
	ApprovalDecision,
	InteractionAnswer,
	InteractionKind,
	InteractionPrompt,
} from "../http/wire.ts";

export interface InteractionRequest {
	ref: string;
	kind: InteractionKind;
	tool: string;
	input: Record<string, unknown>;
	prompt: InteractionPrompt | null;
	sessionRules: string[] | null;
	timeoutMs: number | null;
	readOnly?: boolean;
	manualOnly?: boolean;
	allowOnce?: boolean;
}

export interface InteractionResult {
	decision: ApprovalDecision;
	answer: InteractionAnswer | null;
	note: string | null;
}
