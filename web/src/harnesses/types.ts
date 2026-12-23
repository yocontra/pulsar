import type { ComponentType } from "react";
import type {
	AgentRow,
	Approval,
	InteractionAnswer,
	InteractionKind,
	InteractionPrompt,
} from "../api/types.ts";

export interface HarnessUi {
	id: string;
	name?: string;
	icon?: HarnessIcon;
	interactions?: RendererMap;
	title?(approval: Approval): string | null;
}

export type HarnessIcon =
	| { symbol: string }
	| {
			viewBox: string;
			paths: readonly string[];
			stroke?: boolean;
			evenOdd?: boolean;
	  };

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
