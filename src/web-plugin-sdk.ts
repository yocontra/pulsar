/**
 * DOM-typed Web UI plugin SDK (`import type { WebPluginModule } from "pulsar/web-plugin"`).
 */

import type { PulsarBrowserClient } from "./browser-sdk.ts";

export type PluginMountHandle<TProps = Record<string, unknown>> =
	| undefined
	| (() => void)
	| {
			update?: (props: TProps) => void;
			unmount?: () => void;
	  };

export type PluginMountFn<TProps = Record<string, unknown>> = (
	container: HTMLElement,
	props: TProps,
) => PluginMountHandle<TProps>;

export interface WebThemeInfo {
	readonly id: string;
	readonly pluginId: string;
	readonly label: string;
	readonly colorScheme?: "light" | "dark";
	readonly themeColor?: string;
	readonly mode: "selectable" | "override";
	readonly cssUrl: string;
}

export interface WebViewRegistration {
	readonly id: string;
	readonly title: string;
	readonly icon?: string;
	readonly order?: number;
	readonly mount?: PluginMountFn<{ pluginId: string; viewId: string }>;
	readonly iframeUrl?: string;
	readonly fullscreen?: boolean;
}

export interface WebSlotRegistration {
	readonly id: string;
	readonly order?: number;
	readonly only?: "desktop" | "phone";
	readonly mount: PluginMountFn<Record<string, unknown>>;
}

export interface WebPaletteRegistration {
	readonly id: string;
	readonly label: string;
	readonly group?: string;
	readonly keys?: string[];
	readonly keywords?: string[];
	readonly when?: () => boolean;
	readonly run: () => void;
}

export interface WebSettingsRegistration {
	readonly id: string;
	readonly title: string;
	readonly order?: number;
	readonly when?: () => boolean;
	readonly mount: PluginMountFn<{ close?: () => void }>;
}

export interface ChatRendererMatchContext {
	readonly kind: "message" | "tool";
	readonly role?: string;
	readonly toolName?: string;
	readonly agent?: {
		id?: string;
		name: string;
		harness?: string | null;
	} | null;
	readonly isStreaming?: boolean;
	readonly event: Record<string, unknown>;
}

export interface ChatRendererRegistration {
	readonly id: string;
	readonly order?: number;
	readonly match: (ctx: ChatRendererMatchContext) => boolean;
	readonly mount: PluginMountFn<ChatRendererMatchContext>;
}

export interface ChatTransformContext {
	readonly role?: string;
	readonly agent?: {
		id?: string;
		name: string;
		harness?: string | null;
	} | null;
	readonly isStreaming?: boolean;
}

export type ChatTextTransformFn = (
	text: string,
	ctx: ChatTransformContext,
) => string;

export type WebComponentToken =
	| "SessionHeader"
	| "ComposerFooter"
	| "MessageFooter"
	| "SidebarRow"
	| "RunSummaryLine";

export interface WebComponentOverrideProps {
	readonly renderBuiltIn: (container: HTMLElement) => () => void;
	readonly [key: string]: unknown;
}

export interface WebComponentOverrideRegistration {
	readonly id: string;
	readonly order?: number;
	readonly mount: PluginMountFn<WebComponentOverrideProps>;
}

export interface PulsarWebApi {
	readonly pluginId: string;
	readonly client: PulsarBrowserClient;
	readonly slots: {
		register(slotName: string, entry: WebSlotRegistration): () => void;
	};
	readonly components: {
		replace(
			token: WebComponentToken,
			entry: WebComponentOverrideRegistration,
		): () => void;
	};
	readonly views: {
		register(view: WebViewRegistration): () => void;
	};
	readonly palette: {
		register(cmd: WebPaletteRegistration): () => void;
	};
	readonly settings: {
		register(section: WebSettingsRegistration): () => void;
	};
	readonly chat: {
		registerRenderer(renderer: ChatRendererRegistration): () => void;
		/** Transform sanitized Markdown text inside transcript messages only (never approval/plan dialogs). */
		registerTextTransform(fn: ChatTextTransformFn): () => void;
	};
	readonly themes: {
		current(): string | null;
		list(): WebThemeInfo[];
		select(themeKey: string | null): void;
	};
	readonly api: {
		fetch(path: string, init?: RequestInit): Promise<Response>;
		json<T = unknown>(path: string, init?: RequestInit): Promise<T>;
	};
	readonly events: {
		subscribePlugin(
			pluginId: string,
			onEvent: (event: string, data: unknown) => void,
		): () => void;
	};
	navigate(path: string): void;
}

export interface WebPluginModule {
	setup(
		web: PulsarWebApi,
	): undefined | (() => void) | Promise<undefined | (() => void)>;
}
