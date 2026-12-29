import { Component, type ReactNode, useEffect, useRef } from "react";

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

function disposeHandle<TProps>(h: MountHandle<TProps>) {
	try {
		if (typeof h === "function") h();
		else h?.unmount?.();
	} catch {}
}

class PluginErrorBoundary extends Component<
	{ label: string; children: ReactNode },
	{ error: string | null }
> {
	state = { error: null as string | null };

	static getDerivedStateFromError(err: unknown) {
		return { error: err instanceof Error ? err.message : String(err) };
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
	mount,
	props,
	className,
}: {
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
				} catch {}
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
			el.textContent = err instanceof Error ? err.message : String(err);
		}
	}, [mount, props]);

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
	mount,
	props,
	className,
}: {
	label: string;
	mount: MountFn<TProps>;
	props: TProps;
	className?: string;
}) {
	return (
		<PluginErrorBoundary label={label}>
			<PluginMountInner mount={mount} props={props} className={className} />
		</PluginErrorBoundary>
	);
}
