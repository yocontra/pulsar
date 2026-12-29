import {
	type ComponentProps,
	createContext,
	type ReactNode,
	useContext,
	useEffect,
	useMemo,
	useState,
	useSyncExternalStore,
} from "react";
import { harden } from "rehype-harden";
import {
	type DiagramPlugin,
	defaultComponents,
	defaultRehypePlugins,
	type MathPlugin,
	type StreamdownProps,
} from "streamdown";
import { API_HEADER } from "../api/types.ts";
import { heldMedia, mediaSaver, savedMedia } from "../data/saved.ts";
import "streamdown/styles.css";
import { insideFolder } from "../lib/file-links.ts";
import { CodeBlock } from "./CodeBlock.tsx";
import { dollarGuard } from "./dollars.ts";
import {
	FileRef,
	FileRefAgent,
	fileLine,
	filePath,
	isFileHref,
	parseInlineFileRef,
	resolvePath,
} from "./file-ref.tsx";

const origin =
	typeof location === "undefined" ? "http://localhost" : location.origin;

export const rehypePlugins: NonNullable<StreamdownProps["rehypePlugins"]> = [
	defaultRehypePlugins.raw!,
	fileUrls,
	defaultRehypePlugins.sanitize!,
	fileLinks,
	[
		harden,
		{
			defaultOrigin: origin,
			allowedLinkPrefixes: ["*"],
			allowedProtocols: ["https", "http", "mailto"],
			allowedImagePrefixes: [`${origin}/api/`, "blob:", "data:image/"],
			allowDataImages: true,
		},
	],
	externalLinks,
];

type HastEl = {
	type: string;
	tagName?: string;
	value?: string;
	properties?: Record<string, unknown>;
	children?: HastEl[];
};

function eachLink(fn: (a: HastEl, href: string) => void) {
	const walk = (n: HastEl) => {
		const href = n.properties?.href;
		if (n.type === "element" && n.tagName === "a" && typeof href === "string")
			fn(n, href);
		for (const c of n.children ?? []) walk(c);
	};
	return (tree: HastEl) => walk(tree);
}

function fileUrls() {
	return eachLink((a, href) => {
		if (!/^file:/i.test(href)) return;
		try {
			const url = new URL(href);
			a.properties!.href = url.pathname + url.hash;
		} catch {
			a.properties!.href = filePath(href);
		}
	});
}

function fileLinks() {
	return eachLink((a, href) => {
		if (href.startsWith("#")) {
			a.tagName = "span";
			a.properties = {};
		} else if (isFileHref(href)) {
			a.tagName = "file-ref";
			a.properties = { path: filePath(href), line: fileLine(href) };
		}
	});
}

const LINK_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

export function allowedLink(href: string): boolean {
	try {
		return LINK_PROTOCOLS.has(new URL(href, origin).protocol);
	} catch {
		return false;
	}
}

function externalLinks() {
	return eachLink((a, href) => {
		if (!href) return;
		if (allowedLink(href)) {
			a.properties!.target = "_blank";
			a.properties!.rel = ["noopener", "noreferrer"];
		} else {
			a.tagName = "span";
			a.properties = { title: "Blocked URL", className: ["text-gray-500"] };
			a.children = [
				...(a.children ?? []),
				{ type: "text", value: " [blocked]" },
			];
		}
	});
}

type Changed = () => void;
const listeners = new Set<Changed>();
const notify = () => {
	for (const l of listeners) l();
};
const subscribe = (fn: Changed) => {
	listeners.add(fn);
	return () => listeners.delete(fn);
};

const MERMAID_FONT = 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
type MermaidCfg = Parameters<DiagramPlugin["getMermaid"]>[0];
let mermaidConfig: MermaidCfg = {};
const mermaid: DiagramPlugin = {
	name: "mermaid",
	type: "diagram",
	language: "mermaid",
	getMermaid(config) {
		if (config) mermaidConfig = config;
		return {
			initialize(cfg) {
				mermaidConfig = cfg;
			},
			async render(id, source) {
				const m = (await import("mermaid")).default;
				reserveCytoscapeSheet();
				m.initialize({
					startOnLoad: false,
					theme: "base",
					fontFamily: MERMAID_FONT,
					themeVariables: {
						fontFamily: MERMAID_FONT,
						fontSize: "14px",
						...mermaidPalette(),
					},
					suppressErrorRendering: true,
					...(mermaidConfig as object),
					securityLevel: "strict",
				});
				const held = holdStyles(id);
				try {
					const out = await m.render(id, source);
					return { svg: cspSafeSvg(out.svg, id, held.rules) };
				} finally {
					held.release();
				}
			},
		};
	},
};

const CYTOSCAPE_SHEET = "__________cytoscape_stylesheet";
function reserveCytoscapeSheet() {
	if (document.getElementById(CYTOSCAPE_SHEET)) return;
	const marker = document.createElement("meta");
	marker.id = CYTOSCAPE_SHEET;
	document.head.append(marker);
}

const held = new Map<string, string[]>();
let insertBefore: typeof Node.prototype.insertBefore | null = null;

function holdStyles(id: string): { rules: string[]; release(): void } {
	const rules: string[] = [];
	held.set(id, rules);
	if (!insertBefore) {
		const original = Node.prototype.insertBefore;
		insertBefore = original;
		Node.prototype.insertBefore = function <T extends Node>(
			this: Node,
			node: T,
			child: Node | null,
		): T {
			const into =
				node instanceof HTMLStyleElement && this instanceof SVGSVGElement
					? held.get(this.id)
					: undefined;
			if (!into) return original.call(this, node, child) as T;
			into.push(node.textContent ?? "");
			return node;
		};
	}
	return {
		rules,
		release() {
			if (held.get(id) === rules) held.delete(id);
			if (held.size === 0 && insertBefore) {
				Node.prototype.insertBefore = insertBefore;
				insertBefore = null;
			}
		},
	};
}

function mermaidPalette(): Record<string, string | boolean> {
	const cs = getComputedStyle(document.documentElement);
	const t = (n: string, d: string) => cs.getPropertyValue(n).trim() || d;
	const dark =
		document.documentElement.dataset.theme === "dark" ||
		(document.documentElement.dataset.theme !== "light" &&
			matchMedia("(prefers-color-scheme: dark)").matches);
	const surface = t("--ds-surface-2", dark ? "#201f1e" : "#f6f5f3");
	const text = t("--ds-text", dark ? "#f2f1ef" : "#1c1917");
	const line = dark ? "#66625d" : "#a8a29e";
	return {
		darkMode: dark,
		background: t("--ds-surface", dark ? "#191918" : "#ffffff"),
		primaryColor: surface,
		primaryTextColor: text,
		primaryBorderColor: line,
		secondaryColor: t("--ds-surface-3", surface),
		tertiaryColor: t("--ds-surface", surface),
		lineColor: line,
		textColor: text,
		mainBkg: surface,
		nodeBorder: line,
		clusterBkg: t("--ds-surface", surface),
		actorBkg: surface,
		actorBorder: line,
		actorTextColor: text,
		actorLineColor: line,
		signalColor: text,
		signalTextColor: text,
		labelBoxBkgColor: surface,
		labelBoxBorderColor: line,
		labelTextColor: text,
		noteBkgColor: dark ? "#3a2a12" : "#fff1e3",
		noteBorderColor: dark ? "#8a5a1e" : "#f5b56f",
		noteTextColor: text,
		activationBkgColor: t("--ds-surface-3", surface),
		activationBorderColor: line,
	};
}

const diagramSheets: CSSStyleSheet[] = [];
const sheetIds = new WeakMap<CSSStyleSheet, string>();
const MAX_SHEETS = 40;

export function evictSheets<T>(
	sheets: T[],
	max: number,
	live: (sheet: T) => boolean,
): T[] {
	const over = Math.max(0, sheets.length - max);
	const dropped = sheets.slice(0, over).filter((s) => !live(s));
	const kept = sheets.filter((s) => !dropped.includes(s));
	sheets.splice(0, sheets.length, ...kept);
	return dropped;
}

const RENAMED_STYLE = "data-pulsar-css";

function renameStyles(svg: string): string {
	return svg.replace(/<[a-zA-Z][^>]*>/g, (tag) =>
		tag.replace(/(\s)style=("[^"]*"|'[^']*')/g, `$1${RENAMED_STYLE}=$2`),
	);
}

function cspSafeSvg(svg: string, id: string, heldRules: string[] = []): string {
	try {
		const doc = new DOMParser().parseFromString(renameStyles(svg), "text/html");
		const root = doc.body.querySelector("svg");
		if (!root || !("adoptedStyleSheets" in document)) return svg;
		const sheet = new CSSStyleSheet();
		const scope = `#${CSS.escape(root.id || id)}`;
		const styles = Array.from(root.querySelectorAll("style"));
		for (const css of [
			...heldRules,
			...styles.map((st) => st.textContent ?? ""),
		]) {
			const parsed = new CSSStyleSheet();
			try {
				parsed.replaceSync(css);
			} catch {}
			for (const rule of Array.from(parsed.cssRules)) {
				if (
					rule instanceof CSSStyleRule &&
					rule.selectorText.split(",").every((s) => s.trim().startsWith(scope))
				)
					sheet.insertRule(rule.cssText, sheet.cssRules.length);
			}
		}
		for (const st of styles) st.remove();
		let n = 0;
		const styled = `[style],[${RENAMED_STYLE}]`;
		for (const el of [root, ...Array.from(root.querySelectorAll(styled))]) {
			const css = [el.getAttribute(RENAMED_STYLE), el.getAttribute("style")]
				.filter(Boolean)
				.join(";");
			el.removeAttribute(RENAMED_STYLE);
			el.removeAttribute("style");
			if (!css) continue;
			const key = `${id}-${n++}`;
			el.setAttribute("data-pulsar-style", key);
			const i = sheet.insertRule(
				`[data-pulsar-style="${CSS.escape(key)}"]{}`,
				sheet.cssRules.length,
			);
			(sheet.cssRules[i] as CSSStyleRule).style.cssText = css;
		}
		diagramSheets.push(sheet);
		sheetIds.set(sheet, root.id || id);
		const dropped = evictSheets(
			diagramSheets,
			MAX_SHEETS,
			(s) => !!document.getElementById(sheetIds.get(s) ?? "")?.isConnected,
		);
		document.adoptedStyleSheets = [
			...document.adoptedStyleSheets.filter((s) => !dropped.includes(s)),
			sheet,
		];
		return root.outerHTML;
	} catch {
		return svg;
	}
}

let realMath: MathPlugin | null = null;
let mathLoading = false;
const MATH = /\$\$[\s\S]+?\$\$|(^|[^\\$\w])\$[^\s$][^$\n]*\$(?!\w)|\\\(|\\\[/;
function loadMath() {
	if (mathLoading) return;
	mathLoading = true;
	void Promise.all([
		import("@streamdown/math"),
		import("katex/dist/katex.min.css"),
	]).then(([m]) => {
		const base = m.createMathPlugin({ singleDollarTextMath: true });
		realMath = {
			...base,
			remarkPlugin: { plugins: [base.remarkPlugin, dollarGuard] },
		} as unknown as MathPlugin;
		notify();
	});
}

export function useSafeStreamdown(text: unknown): Partial<StreamdownProps> {
	const math = useSyncExternalStore(subscribe, () => realMath);
	if (!math && typeof text === "string" && MATH.test(text)) loadMath();
	return useMemo(
		() => ({
			plugins: math ? { mermaid, math } : { mermaid },
			rehypePlugins,
			components,
			linkSafety: { enabled: false },
			controls: {
				table: false,
				mermaid: { copy: true, download: false, fullscreen: true },
			},
		}),
		[math],
	);
}

export type ApiImage = {
	src?: string;
	error?: "missing" | "too-large" | "type" | "failed";
};

export const isTranscriptMedia = (pathname: string) =>
	/^\/api\/v1\/agents\/[^/]+\/transcript\/images\/[^/]+$/.test(pathname);

const REVOKE_MS = 60_000;
function revokeLater(url: string) {
	setTimeout(() => {
		// The lightbox can still show an image after its thumbnail unmounts.
		if (document.querySelector(`[src="${url}"]`)) revokeLater(url);
		else URL.revokeObjectURL(url);
	}, REVOKE_MS);
}

export function useApiImage(url: string | undefined): ApiImage {
	return useApiBlob(url, /^image\/(png|jpeg|gif|webp)$/);
}

export function useApiBlob(url: string | undefined, allow: RegExp): ApiImage {
	const [state, setState] = useState<ApiImage>({});
	const source = allow.source;
	useEffect(() => {
		setState({});
		if (!url) return;
		const ok = new RegExp(source);
		let abs: URL;
		try {
			abs = new URL(url, location.href);
		} catch {
			return;
		}
		if (abs.origin !== location.origin) {
			setState({ error: "failed" });
			return;
		}
		if (!abs.pathname.startsWith("/api/")) {
			setState({ src: abs.href });
			return;
		}
		if (!isTranscriptMedia(abs.pathname)) {
			setState({ error: "failed" });
			return;
		}
		let live = true;
		const blobUrls: string[] = [];
		const abort = new AbortController();
		const show = (b: Blob) => {
			if (!live || !ok.test(b.type)) return;
			const src = URL.createObjectURL(b);
			blobUrls.push(src);
			setState({ src });
		};
		const close = () => {
			live = false;
			abort.abort();
			for (const src of blobUrls) revokeLater(src);
		};
		const held = heldMedia(abs.href);
		if (held && ok.test(held.type)) {
			show(held);
			return close;
		}
		const save = mediaSaver();
		let fresh = false;
		void savedMedia(abs.href)
			.then((b) => {
				if (b && !fresh) show(b);
			})
			.catch(() => {});
		fetch(abs.href, {
			headers: { [API_HEADER]: "1" },
			credentials: "omit",
			cache: "no-store",
			signal: abort.signal,
		})
			.then(async (r) => {
				if (!live) return;
				if (!r.ok) {
					if (r.status >= 500 && blobUrls.length) return;
					fresh = true;
					if (r.status === 404)
						dispatchEvent(new Event("pulsar:transcript-stale"));
					setState({
						error:
							(
								{
									404: "missing",
									413: "too-large",
									415: "type",
								} as const
							)[r.status] ?? "failed",
					});
					return;
				}
				const b = await r.blob();
				if (!live) return;
				if (!ok.test(b.type)) {
					setState({ error: "type" });
					return;
				}
				fresh = true;
				save(abs.href, b);
				show(b);
			})
			.catch(() => live && !blobUrls.length && setState({ error: "failed" }));
		return close;
	}, [url, source]);
	return state;
}

export function ImageUnavailable({ why }: { why?: ApiImage["error"] }) {
	return (
		<span
			className="image-unavailable"
			role="img"
			aria-label="Image unavailable"
		>
			Image unavailable
			{why === "too-large"
				? " (over 10 MB)"
				: why === "type"
					? " (unsupported type)"
					: ""}
		</span>
	);
}

function MarkdownImage({
	src,
	alt,
	node: _node,
	...rest
}: ComponentProps<"img"> & { node?: unknown }) {
	const isBlobOrData =
		typeof src === "string" && /^(blob:|data:image\/)/.test(src);
	const fetched = useApiImage(
		isBlobOrData ? undefined : (src as string | undefined),
	);
	const finalSrc = isBlobOrData ? (src as string) : fetched.src;
	if (fetched.error) return <ImageUnavailable why={fetched.error} />;
	if (!finalSrc)
		return (
			<span className="md-image-pending">[image: {alt || "loading"}]</span>
		);
	return (
		<img
			{...rest}
			src={finalSrc}
			alt={alt ?? ""}
			className="h-auto max-w-full rounded-md"
		/>
	);
}

const DefaultCode = defaultComponents.code!;

function InlineCodeRef({
	className,
	children,
	node,
	...props
}: ComponentProps<NonNullable<typeof defaultComponents.code>>) {
	const agent = useContext(FileRefAgent);
	const inPre = useContext(InPreContext);
	const isBlock = "data-block" in props;
	const codeEl = (
		<DefaultCode {...props} className={className} node={node}>
			{children}
		</DefaultCode>
	);
	if (isBlock || inPre) return codeEl;
	const text = typeof children === "string" ? children : null;
	const parsed =
		agent?.id && agent.cwd && text && !className?.includes("language-")
			? parseInlineFileRef(text)
			: null;
	const inside =
		parsed && agent?.cwd
			? insideFolder(resolvePath(parsed.path, agent.cwd), agent.cwd)
			: null;
	if (parsed && inside !== null) {
		return (
			<FileRef path={parsed.path} line={parsed.line}>
				{codeEl}
			</FileRef>
		);
	}
	return codeEl;
}

const InPreContext = createContext(false);

export const components: StreamdownProps["components"] = {
	img: MarkdownImage,
	code: InlineCodeRef,
	// Streamdown's text-primary utility outranks the .ds-conv a rule, and the
	// primary fill fails AA as text on the dark theme.
	a: ({ className, ...props }) => (
		<defaultComponents.a
			{...props}
			className={`${className ?? ""} text-[color:var(--ds-link)]`}
		/>
	),
	pre: (props) => {
		const [child] = props.node?.children ?? [];
		if (child?.type === "element" && child.tagName === "code") {
			const classes = child.properties.className;
			const lang = Array.isArray(classes)
				? classes
						.find((c) => typeof c === "string" && c.startsWith("language-"))
						?.toString()
						.slice(9)
				: undefined;
			if (
				lang !== "mermaid" &&
				child.children.every((part) => part.type === "text")
			) {
				return (
					<CodeBlock
						code={child.children.map((part) => part.value).join("")}
						lang={lang}
						className="ds-markdown-code"
					/>
				);
			}
		}
		return (
			<InPreContext.Provider value={true}>
				<defaultComponents.pre {...props} />
			</InPreContext.Provider>
		);
	},
	...({
		"file-ref": ({
			path,
			line,
			children,
		}: {
			path?: string;
			line?: number;
			children?: ReactNode;
		}) => (
			<FileRef path={path ?? ""} line={line}>
				{children}
			</FileRef>
		),
	} as StreamdownProps["components"]),
};
