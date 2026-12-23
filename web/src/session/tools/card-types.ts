import type { ComponentType, ReactNode } from "react";
import type { ToolKind } from "../../../../src/transcripts/describe.ts";
import type { BodyProps } from "./bodies.tsx";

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
