import { useSyncExternalStore } from "react";
import { signal } from "../base/signals.ts";

export interface ChatExtContext {
	kind: "message" | "tool";
	role?: string;
	toolName?: string;
	agent?: { id?: string; name: string; harness?: string | null } | null;
	isStreaming?: boolean;
	event: Record<string, unknown>;
}

export interface ChatRendererEntry {
	id: string;
	order?: number;
	match: (ctx: ChatExtContext) => boolean;
	mount: (
		container: HTMLElement,
		props: ChatExtContext,
	) =>
		| undefined
		| (() => void)
		| {
				update?: (props: Record<string, unknown>) => void;
				unmount?: () => void;
		  };
}

export type ChatTextTransform = (
	text: string,
	ctx: Pick<ChatExtContext, "role" | "agent" | "isStreaming">,
) => string;

export const chatExtensionsVersion = signal(0);
const subscribe = (fn: () => void) => chatExtensionsVersion.subscribe(fn);
const version = () => chatExtensionsVersion.peek();
/** Draws the component again when a plugin adds or removes an extension. */
export const useChatExtVersion = () =>
	useSyncExternalStore(subscribe, version, version);

const renderers: ChatRendererEntry[] = [];
const transforms: ChatTextTransform[] = [];

export function registerChatRenderer(entry: ChatRendererEntry): () => void {
	renderers.push(entry);
	renderers.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
	chatExtensionsVersion.value++;
	return () => {
		const i = renderers.indexOf(entry);
		if (i >= 0) {
			renderers.splice(i, 1);
			chatExtensionsVersion.value++;
		}
	};
}

export function registerChatTextTransform(fn: ChatTextTransform): () => void {
	transforms.push(fn);
	chatExtensionsVersion.value++;
	return () => {
		const i = transforms.indexOf(fn);
		if (i >= 0) {
			transforms.splice(i, 1);
			chatExtensionsVersion.value++;
		}
	};
}

export function hasChatTextTransforms(): boolean {
	return transforms.length > 0;
}

export function applyChatTextTransforms(
	text: string,
	ctx: Pick<ChatExtContext, "role" | "agent" | "isStreaming">,
): string {
	let out = text;
	for (const fn of transforms) {
		try {
			const next = fn(out, ctx);
			if (typeof next === "string") out = next;
		} catch {}
	}
	return out;
}

export function matchChatRenderer(
	ctx: ChatExtContext,
): ChatRendererEntry | undefined {
	for (const r of renderers) {
		try {
			if (r.match(ctx)) return r;
		} catch {}
	}
	return undefined;
}
