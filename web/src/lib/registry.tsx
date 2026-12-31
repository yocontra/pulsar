import type { ComponentType, ReactNode, RefObject } from "react";
import type {
	WebComponentOverrideProps,
	WebComponentToken,
} from "../../../src/web-plugin-sdk.ts";
import type {
	AgentRow,
	MessageSearchResponse,
	SubagentRow,
	TranscriptEvent,
} from "../api/types.ts";
import { observer, type Signal, signal } from "../base/signals.ts";
import type { ComposerDraft } from "./composer-draft.ts";
import { type Route, registerPageName, unregisterPageName } from "./hash.ts";
import { lazy, PageWait } from "./lazy.tsx";
import { navigate } from "./router.ts";
import type { Target } from "./target.ts";

interface Entry {
	id: string;
	order?: number;
}

export class Registry<T extends Entry> {
	readonly entries: Signal<T[]> = signal<T[]>([]);

	add(entry: T): () => void {
		if (this.entries.value.some((e) => e.id === entry.id))
			throw new Error(`duplicate registration: ${entry.id}`);
		this.entries.value = [...this.entries.value, entry]
			.map((e, i) => ({ e, i }))
			.sort((a, b) => (a.e.order ?? 0) - (b.e.order ?? 0) || a.i - b.i)
			.map(({ e }) => e);
		return () => {
			this.entries.value = this.entries.value.filter((e) => e !== entry);
		};
	}

	list(): T[] {
		return this.entries.value;
	}
}

export interface ComposerSlotProps {
	runCommand(line: string): void;
	target: Target;
	viaParent?: boolean;
	compact: boolean;
	busy: boolean;
	hasText: boolean;
	textarea: RefObject<HTMLTextAreaElement | null>;
	draft: ComposerDraft;
	/** Set it to take a submit before the composer sends it to the agent.
	 * Return true when it took the text; `accept` clears that revision. */
	intercept: RefObject<
		((text: string, accept: (revision: string) => void) => boolean) | null
	>;
}

export interface SlotProps {
	"sidebar.header": { mobile: boolean };
	"sidebar.nav": { mobile: boolean };
	"session.header": { agent: AgentRow; mobile: boolean };
	"session.footer": {
		agent: AgentRow | SubagentRow;
		mobile: boolean;
		archived?: boolean;
	};
	"archive.header": { agent: AgentRow; mobile: boolean };
	"subagent.header": { agent: SubagentRow; mobile: boolean };
	"session.archive": { agent: AgentRow };
	"session.resume": { agent: AgentRow; mobile: boolean };
	"session.voice": {
		events: readonly TranscriptEvent[];
		streamingIds: ReadonlySet<string>;
		agentId: string;
		loaded: boolean;
	};
	"composer.left": ComposerSlotProps;
	"composer.right": ComposerSlotProps;
	"composer.end": ComposerSlotProps;
	"composer.top": ComposerSlotProps;
	"composer.controls": ComposerSlotProps;
	"home.search": { query: string };
	"home.fab": object;
}

export type SlotName = keyof SlotProps;

export interface SlotEntry<K extends SlotName> extends Entry {
	component: ComponentType<SlotProps[K]>;
	only?: "desktop" | "phone";
}

const slots: { [K in SlotName]: Registry<SlotEntry<K>> } = {
	"sidebar.header": new Registry(),
	"sidebar.nav": new Registry(),
	"session.header": new Registry(),
	"session.footer": new Registry(),
	"archive.header": new Registry(),
	"subagent.header": new Registry(),
	"session.archive": new Registry(),
	"session.resume": new Registry(),
	"session.voice": new Registry(),
	"composer.left": new Registry(),
	"composer.right": new Registry(),
	"composer.top": new Registry(),
	"composer.controls": new Registry(),
	"composer.end": new Registry(),
	"home.search": new Registry(),
	"home.fab": new Registry(),
};

export function registerSlot<K extends SlotName>(
	name: K,
	entry: SlotEntry<K>,
): () => void {
	return slots[name].add(entry);
}

export function slotEntries<K extends SlotName>(name: K): SlotEntry<K>[] {
	return slots[name].list();
}

function SlotImpl({ name, props }: { name: SlotName; props: object }) {
	const mobile = (props as { mobile?: boolean }).mobile;
	const list = (slots[name].list() as SlotEntry<SlotName>[]).filter(
		(e) => !e.only || mobile === undefined || (e.only === "phone") === mobile,
	);
	if (list.length === 0) return null;
	return (
		<>
			{list.map((e) => {
				const C = e.component as ComponentType<object>;
				return <C key={e.id} {...props} />;
			})}
		</>
	);
}
const ObservedSlot = observer(SlotImpl);

export function Slot<K extends SlotName>({
	name,
	...props
}: { name: K } & SlotProps[K]) {
	return <ObservedSlot name={name} props={props} />;
}

export interface SettingsSection extends Entry {
	title: string;
	desktop?: ComponentType<{ close: () => void }>;
	phone?: ComponentType;
	when?: () => boolean;
}

export const settingsSections = new Registry<SettingsSection>();

export function registerSettingsSection(s: SettingsSection): () => void {
	return settingsSections.add(s);
}

export function shownSettingsSections(mobile: boolean): SettingsSection[] {
	return settingsSections
		.list()
		.filter((s) => (mobile ? s.phone : s.desktop) && (s.when?.() ?? true));
}

export interface PaletteCommand extends Entry {
	label: string;
	group?: string;
	icon?: ReactNode;
	keys?: string[];
	keywords?: string[];
	when?: () => boolean;
	run: () => void;
}

export interface PaletteResult {
	key: string;
	label: string;
	sub?: ReactNode;
	icon?: ReactNode;
	trail?: ReactNode;
	run: () => void;
}

export type PaletteSearch =
	| PaletteResult[]
	| {
			items: PaletteResult[];
			missing?: string[];
			limited?: boolean;
			nextCursor?: string;
			savedCoverage?: MessageSearchResponse["savedCoverage"];
	  };

export interface PaletteProvider extends Entry {
	group: string;
	search: (q: string, signal: AbortSignal) => Promise<PaletteSearch>;
}

export const paletteCommands = new Registry<PaletteCommand>();
export const paletteProviders = new Registry<PaletteProvider>();

export function registerCommand(c: PaletteCommand): () => void {
	return paletteCommands.add(c);
}

export function registerPaletteProvider(p: PaletteProvider): () => void {
	return paletteProviders.add(p);
}

export function matchingCommands(q: string): PaletteCommand[] {
	const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
	return paletteCommands.list().filter((c) => {
		if (!(c.when?.() ?? true)) return false;
		if (words.length === 0) return true;
		const hay = [c.label, ...(c.keywords ?? [])].join(" ").toLowerCase();
		return words.every((w) => hay.includes(w));
	});
}

export interface PageProps {
	arg: string;
	params: Record<string, string>;
}

export interface PageEntry {
	name: string;
	desktop?: ComponentType<PageProps> & { preload?: () => Promise<unknown> };
	phone?: ComponentType<PageProps> & { preload?: () => Promise<unknown> };
}

const pages = new Map<string, PageEntry>();
export const pagesVersion = signal(0);

export function registerPage(p: PageEntry): () => void {
	if (pages.has(p.name)) throw new Error(`duplicate page: ${p.name}`);
	pages.set(p.name, p);
	registerPageName(p.name);
	pagesVersion.value++;
	return () => {
		if (pages.get(p.name) === p) {
			pages.delete(p.name);
			unregisterPageName(p.name);
			pagesVersion.value++;
		}
	};
}

type PageLoader = () => Promise<{ default: ComponentType<PageProps> }>;

export function registerDualPage(
	name: string,
	desktop: PageLoader,
	phone: PageLoader,
) {
	const d = lazy<PageProps>(desktop, PageWait);
	const p = lazy<PageProps>(phone, PageWait);
	const dispose = registerPage({ name, desktop: d, phone: p });
	return { desktop: d, phone: p, dispose };
}

export function pageFor(r: Route): PageEntry | undefined {
	void pagesVersion.value;
	return r.view === "page" ? pages.get(r.name) : undefined;
}

export function pageProps(r: Extract<Route, { view: "page" }>): PageProps {
	return { arg: r.arg ?? "", params: r.params ?? {} };
}

// --- Web UI Plugin Extension Registries ---

export const pluginsReady = signal<"pending" | "ready">("pending");
export const themeVersion = signal(0);

export interface PluginViewEntry extends Entry {
	pluginId: string;
	viewId: string;
	title: string;
	icon?: string;
	iframeUrl?: string;
	fullscreen?: boolean;
	mount?: (
		container: HTMLElement,
		props: { pluginId: string; viewId: string },
	) =>
		| undefined
		| (() => void)
		| {
				update?: (props: { pluginId: string; viewId: string }) => void;
				unmount?: () => void;
		  };
}

export interface PluginThemeEntry {
	key: string;
	id: string;
	pluginId: string;
	label: string;
	colorScheme?: "light" | "dark";
	themeColor?: string;
	mode: "selectable" | "override";
	cssUrl: string;
}

export const pluginViews = new Registry<PluginViewEntry>();
export const pluginThemes = signal<PluginThemeEntry[]>([]);
export const selectedPluginTheme = signal<string | null>(null);

export const findPluginView = (pluginId: string, viewId: string) =>
	pluginViews
		.list()
		.find((v) => v.pluginId === pluginId && v.viewId === viewId);

export function safePluginFullscreenUrl(
	v: Pick<PluginViewEntry, "fullscreen" | "iframeUrl">,
): string | null {
	if (!v.fullscreen || !v.iframeUrl) return null;
	return /^\/(?![\\/])/.test(v.iframeUrl) ? v.iframeUrl : null;
}

export function openPluginView(v: PluginViewEntry): void {
	const fullUrl = safePluginFullscreenUrl(v);
	if (fullUrl) {
		window.location.assign(fullUrl);
		return;
	}
	navigate({ view: "plugin", pluginId: v.pluginId, viewId: v.viewId });
}

// --- Component Override Tokens ---

export const COMPONENT_TOKENS: readonly WebComponentToken[] = [
	"SessionHeader",
	"ComposerFooter",
	"MessageFooter",
	"SidebarRow",
	"RunSummaryLine",
];

export interface ComponentOverrideEntry extends Entry {
	pluginId?: string;
	mount: (
		container: HTMLElement,
		props: WebComponentOverrideProps,
	) =>
		| undefined
		| (() => void)
		| {
				update?: (props: WebComponentOverrideProps) => void;
				unmount?: () => void;
		  };
}

const overrides = new Map<
	WebComponentToken,
	Registry<ComponentOverrideEntry>
>();
const overrideReg = (t: WebComponentToken) => {
	let r = overrides.get(t);
	if (!r) {
		r = new Registry();
		overrides.set(t, r);
	}
	return r;
};
export const componentOverridesVersion = signal(0);

export function registerComponentOverride(
	token: WebComponentToken,
	entry: ComponentOverrideEntry,
): () => void {
	const off = overrideReg(token).add(entry);
	componentOverridesVersion.value++;
	return () => {
		off();
		componentOverridesVersion.value++;
	};
}

export function getComponentOverride(
	token: WebComponentToken,
): ComponentOverrideEntry | undefined {
	const list = overrides.get(token)?.list();
	return list?.length ? list[list.length - 1] : undefined;
}

export function useComponentOverride(
	token: WebComponentToken,
): ComponentOverrideEntry | undefined {
	void componentOverridesVersion.value;
	return getComponentOverride(token);
}

export function clearComponentOverrides(): void {
	for (const r of overrides.values()) r.entries.value = [];
	componentOverridesVersion.value++;
}

const LazyMount = lazy<{
	label: string;
	pluginId?: string;
	mount: ComponentOverrideEntry["mount"];
	props: WebComponentOverrideProps;
}>(
	() =>
		import("../components/PluginMount.tsx").then((m) => ({
			default: m.PluginMount as ComponentType<{
				label: string;
				pluginId?: string;
				mount: ComponentOverrideEntry["mount"];
				props: WebComponentOverrideProps;
			}>,
		})),
	() => <></>,
);

export const OverridableComponent = observer(function OverridableComponent({
	token,
	props,
	children,
	renderBuiltIn,
}: {
	token: WebComponentToken;
	props?: Record<string, unknown>;
	children?: ReactNode;
	renderBuiltIn?: (container: HTMLElement) => () => void;
}) {
	const ov = useComponentOverride(token);
	if (!ov) return <>{children ?? null}</>;
	return (
		<LazyMount
			label={ov.id}
			pluginId={ov.pluginId}
			mount={ov.mount}
			props={{
				...props,
				renderBuiltIn:
					renderBuiltIn ??
					((el) => {
						if (children == null) return () => {};
						let dead = false;
						let off: (() => void) | undefined;
						void import("../components/PluginMount.tsx").then((m) => {
							if (!dead) off = m.mountReactIntoContainer(children, el);
						});
						return () => {
							dead = true;
							off?.();
						};
					}),
			}}
		/>
	);
});
