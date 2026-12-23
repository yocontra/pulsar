import { Loader2Icon } from "lucide-react";
import type { ReactNode } from "react";
import { useCallback, useEffect, useState } from "react";
import { ContentSkeleton } from "../../components/ui/ContentSkeleton.tsx";
import { ErrorState } from "../../ds/index.ts";
import "./control.css";

/** A failed load: the thrown value, and what completes "Couldn't …". */
export interface LoadError {
	err: unknown;
	what: string;
}

export function useAsyncLoad<T>(
	fetcher: (signal?: AbortSignal) => Promise<T>,
	deps: readonly unknown[],
	/** Completes "Couldn't …" in the error text. */
	what: string,
) {
	const [data, setData] = useState<T | null>(null);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<LoadError | null>(null);

	const load = useCallback((signal?: AbortSignal) => {
		setLoading(true);
		setError(null);
		fetcher(signal)
			.then((res) => {
				if (!signal?.aborted) setData(res);
			})
			.catch((err) => {
				if (!signal?.aborted) setError({ err, what });
			})
			.finally(() => {
				if (!signal?.aborted) setLoading(false);
			});
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, deps);

	useEffect(() => {
		const ac = new AbortController();
		load(ac.signal);
		return () => ac.abort();
	}, [load]);

	return { data, loading, error, reload: () => load() };
}

export function BusyButton({
	busy,
	busyLabel,
	icon,
	label,
	className = "ds-btn",
	type = "button",
	disabled,
	onClick,
}: {
	busy: boolean;
	busyLabel: string;
	icon?: ReactNode;
	label: string;
	className?: string;
	type?: "button" | "submit";
	disabled?: boolean;
	onClick?: () => void;
}) {
	return (
		<button
			type={type}
			className={className}
			disabled={disabled || busy}
			onClick={onClick}
		>
			{busy ? (
				<>
					<Loader2Icon className="size-3.5 animate-spin" aria-hidden="true" />
					{busyLabel}
				</>
			) : (
				<>
					{icon}
					{label}
				</>
			)}
		</button>
	);
}

export const CTRL_CARD =
	"ctrl-script-card flex flex-col gap-2 p-3 rounded-[var(--ds-radius-lg)] bg-muted border border-border";
export const CTRL_PROFILE_CARD = `${CTRL_CARD} bg-card`;
export const CTRL_TOP = "flex items-center justify-between gap-2 min-w-0";
export const CTRL_CMD =
	"m-0 min-w-0 max-w-full px-2 py-[5px] rounded-[var(--ds-radius-sm)] bg-[var(--ds-code-bg)] border border-[var(--ds-code-border)] text-[var(--ds-text-2)] font-mono text-[length:var(--ds-text-caption)] leading-[var(--ds-text-caption-lh)] overflow-x-auto whitespace-nowrap";
export const CTRL_FIELD_ROW = "grid grid-cols-2 max-[480px]:grid-cols-1 gap-3";
export const CTRL_EMPTY =
	"ds-empty m-0 border border-dashed border-[var(--ds-border-strong)] rounded-xl";

export function CtrlGate({
	loading,
	error,
	empty,
	loadingText,
	emptyText,
	reload,
	children,
}: {
	loading: boolean;
	error: LoadError | null;
	empty: boolean;
	loadingText: string;
	emptyText: string;
	reload: () => void;
	children: ReactNode;
}) {
	if (loading) return <ContentSkeleton label={loadingText} />;
	if (error)
		return (
			<ErrorState inline what={error.what} error={error.err} onRetry={reload} />
		);
	if (empty) return <p className={CTRL_EMPTY}>{emptyText}</p>;
	return <>{children}</>;
}

export function SwitchRow({
	title,
	sub,
	checked,
	disabled,
	onChange,
}: {
	title: string;
	sub: string;
	checked: boolean;
	disabled?: boolean;
	onChange: (checked: boolean) => void;
}) {
	return (
		<label className="flex min-w-0 items-center justify-between gap-3 px-3 py-2 rounded-[var(--ds-radius-md)] bg-muted border border-border min-h-[44px] cursor-pointer">
			<span className="ds-stack min-w-0 gap-0.5 [overflow-wrap:anywhere]">
				<span className="text-[length:var(--ds-text-body)] font-medium text-[var(--ds-text)]">
					{title}
				</span>
				<span className="ds-muted">{sub}</span>
			</span>
			<input
				type="checkbox"
				role="switch"
				aria-checked={checked}
				className="d-switch"
				checked={checked}
				disabled={disabled}
				onChange={(e) => onChange(e.currentTarget.checked)}
			/>
		</label>
	);
}
