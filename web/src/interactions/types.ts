import type { ComponentType } from "react";
import type {
	AgentRow,
	Approval,
	InteractionAnswer,
	InteractionKind,
	InteractionPrompt,
} from "../api/types.ts";

export interface InteractionRendererProps<
	P extends InteractionPrompt = InteractionPrompt,
> {
	approval: Approval;
	prompt: P;
	agent?: AgentRow;
	mobile: boolean;
	disabled: boolean;
	submit: (answer: InteractionAnswer) => void;
}

export type InteractionRenderer<
	P extends InteractionPrompt = InteractionPrompt,
> = ComponentType<InteractionRendererProps<P>>;

export type PromptOf<K extends InteractionPrompt["kind"]> = Extract<
	InteractionPrompt,
	{ kind: K }
>;

export type RendererMap = {
	[K in Exclude<InteractionKind, "permission">]?: InteractionRenderer<
		Extract<InteractionPrompt, { kind: K }>
	>;
};

export type { HarnessUi } from "../harnesses/types.ts";
