import type { ComponentProps } from "react";
import { memo, useSyncExternalStore } from "react";
import { Streamdown } from "streamdown";
import { cn } from "@/lib/utils";
import {
	applyChatTextTransforms,
	chatExtensionsVersion,
	hasChatTextTransforms,
} from "../lib/chat-ext.ts";
import { useSafeStreamdown } from "./streamdown.tsx";

const subscribeChatExt = (fn: () => void) =>
	chatExtensionsVersion.subscribe(fn);
const getChatExtVer = () => chatExtensionsVersion.peek();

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
		useSyncExternalStore(subscribeChatExt, getChatExtVer, getChatExtVer);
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
