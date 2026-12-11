import type { ComponentType, ReactNode } from "react";
import type { ToolKind } from "../../../src/transcripts/describe.ts";
import type { Approval } from "../api/types.ts";
import type { RendererMap } from "../interactions/types.ts";
import type { BodyProps } from "../session/tools/bodies.tsx";

export interface HarnessUi {
	id: string;
	name?: string;
	icon?: HarnessIcon;
	toolCards?: ToolCardMap;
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

export interface ToolCard {
	kind?: ToolKind;
	Body?: ComponentType<BodyProps>;
	Head?: ComponentType<ToolHeadProps>;
	icon?: ReactNode;
	className?: string;
}

export interface ToolHeadProps {
	name: string;
	input: unknown;
	output: string;
	isError: boolean;
	done: boolean;
	ms?: number;
	stateFacts?: string[];
}

export type ToolCardMap = Readonly<Record<string, ToolCard>>;
