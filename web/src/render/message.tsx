import type { ComponentProps } from "react";
import { memo } from "react";
import { Streamdown } from "streamdown";
import { cn } from "@/lib/utils";
import {
	applyChatTextTransforms,
	hasChatTextTransforms,
	useChatExtVersion,
} from "../lib/chat-ext.ts";
import { useSafeStreamdown } from "./streamdown.tsx";

export type MessageResponseProps = ComponentProps<typeof Streamdown> & {
	/** Opt-in: apply plugin chat text transforms (transcript messages only, never approval/plan dialogs). */
	applyChatTransforms?: boolean;
	chatTransformContext?: {
		role?: string;
		agent?: { id?: string; name: string; harness?: string | null } | null;
		isStreaming?: boolean;
	};
};

export const MessageResponse = memo(
	({
		className,
		applyChatTransforms,
		chatTransformContext,
		children,
		...props
	}: MessageResponseProps) => {
		useChatExtVersion();
		const transformed =
			applyChatTransforms &&
			typeof children === "string" &&
			hasChatTextTransforms()
				? applyChatTextTransforms(children, chatTransformContext ?? {})
				: children;
		const safe = useSafeStreamdown(transformed);
		return (
			<Streamdown
				className={cn(
					"size-full [&>*:first-child]:mt-0 [&>*:last-child]:mb-0",
					className,
				)}
				{...safe}
				{...props}
			>
				{transformed}
			</Streamdown>
		);
	},
	(prevProps, nextProps) =>
		prevProps.children === nextProps.children &&
		nextProps.isAnimating === prevProps.isAnimating &&
		prevProps.applyChatTransforms === nextProps.applyChatTransforms,
);

MessageResponse.displayName = "MessageResponse";
