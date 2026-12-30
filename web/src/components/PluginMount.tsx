import {
	Component,
	type ErrorInfo,
	type ReactNode,
	useEffect,
	useRef,
} from "react";
import { createRoot, type Root } from "react-dom/client";

type MountHandle<TProps> =
	| undefined
	| (() => void)
	| {
			update?: (props: TProps) => void;
			unmount?: () => void;
	  };

export type MountFn<TProps> = (
	container: HTMLElement,
	props: TProps,
) => MountHandle<TProps>;

export interface PluginErrorReport {
	pluginId: string;
	message: string;
	stack?: string;
	source?: string;
}

const reportedErrors = new Set<string>();

function inferPluginId(label: string, explicit?: string): string {
	if (explicit?.trim()) return explicit.trim();
	const colon = label.indexOf(":");
	return (colon > 0 ? label.slice(0, colon) : label).trim() || "unknown";
}

export function reportPluginError(
	report: PluginErrorReport,
	fetcher?: typeof fetch,
): void {
	const pluginId = inferPluginId(report.pluginId);
	const message = (report.message || "Unknown plugin error").slice(0, 1000);
	const key = `${pluginId}:${report.source ?? ""}:${message}`;
	if (reportedErrors.has(key)) return;
	reportedErrors.add(key);
	if (reportedErrors.size > 200) {
		const first = reportedErrors.values().next().value;
		if (first) reportedErrors.delete(first);
	}
	const doFetch =
		fetcher ??
		(typeof globalThis.fetch === "function"
			? globalThis.fetch.bind(globalThis)
			: null);
	if (!doFetch) return;
	try {
		const payload: PluginErrorReport = {
			pluginId,
			message,
			...(report.stack ? { stack: report.stack.slice(0, 4000) } : {}),
			...(report.source ? { source: report.source.slice(0, 200) } : {}),
		};
		void Promise.resolve(
			doFetch("/api/plugins/web/errors", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"X-Pulsar": "1",
				},
				body: JSON.stringify(payload),
			}),
		).catch(() => {});
	} catch {}
}

export function resetReportedPluginErrors(): void {
	reportedErrors.clear();
}

export function mountReactIntoContainer(
	node: ReactNode,
	container: HTMLElement,
): () => void {
	let root: Root | null = null;
	try {
		root = createRoot(container);
		root.render(node);
	} catch {
		return () => {};
	}
	return () => {
		const current = root;
		root = null;
		if (!current) return;
		try {
			queueMicrotask(() => {
				try {
					current.unmount();
				} catch {}
			});
		} catch {}
	};
}

function disposeHandle<TProps>(h: MountHandle<TProps>) {
	try {
		if (typeof h === "function") h();
		else h?.unmount?.();
	} catch {}
}

export class PluginErrorBoundary extends Component<
	{ label: string; pluginId?: string; children: ReactNode },
	{ error: string | null }
> {
	state = { error: null as string | null };

	static getDerivedStateFromError(err: unknown) {
		return { error: err instanceof Error ? err.message : String(err) };
	}

	componentDidCatch(error: Error, info: ErrorInfo) {
		reportPluginError({
			pluginId: inferPluginId(this.props.label, this.props.pluginId),
			message: error?.message || String(error),
			stack: [error?.stack, info?.componentStack].filter(Boolean).join("\n"),
			source: "render",
		});
	}

	render() {
		if (this.state.error) {
			return (
				<div
					role="alert"
					className="p-3 rounded-lg text-[13px] bg-[var(--ds-surface-2)] text-[var(--ds-text-2)]"
				>
					Plugin error ({this.props.label}): {this.state.error}
				</div>
			);
		}
		return this.props.children;
	}
}

function PluginMountInner<TProps>({
	label,
	pluginId,
	mount,
	props,
	className,
}: {
	label: string;
	pluginId?: string;
	mount: MountFn<TProps>;
	props: TProps;
	className?: string;
}) {
	const hostRef = useRef<HTMLDivElement | null>(null);
	const handleRef = useRef<MountHandle<TProps>>(undefined);
	const mountedForRef = useRef<MountFn<TProps> | null>(null);

	useEffect(() => {
		const el = hostRef.current;
		if (!el) return;
		if (mountedForRef.current === mount) {
			const h = handleRef.current;
			if (h && typeof h === "object" && h.update) {
				try {
					h.update(props);
				} catch (err) {
					reportPluginError({
						pluginId: inferPluginId(label, pluginId),
						message: err instanceof Error ? err.message : String(err),
						stack: err instanceof Error ? err.stack : undefined,
						source: "update",
					});
				}
				return;
			}
		}
		const prev = handleRef.current;
		handleRef.current = undefined;
		disposeHandle(prev);
		el.textContent = "";
		mountedForRef.current = mount;
		try {
			handleRef.current = mount(el, props);
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			el.textContent = message;
			reportPluginError({
				pluginId: inferPluginId(label, pluginId),
				message,
				stack: err instanceof Error ? err.stack : undefined,
				source: "mount",
			});
		}
	}, [label, pluginId, mount, props]);

	useEffect(
		() => () => {
			disposeHandle(handleRef.current);
			handleRef.current = undefined;
			mountedForRef.current = null;
		},
		[],
	);

	return <div ref={hostRef} className={className} />;
}

export function PluginMount<TProps>({
	label,
	pluginId,
	mount,
	props,
	className,
}: {
	label: string;
	pluginId?: string;
	mount: MountFn<TProps>;
	props: TProps;
	className?: string;
}) {
	return (
		<PluginErrorBoundary label={label} pluginId={pluginId}>
			<PluginMountInner
				label={label}
				pluginId={pluginId}
				mount={mount}
				props={props}
				className={className}
			/>
		</PluginErrorBoundary>
	);
}
