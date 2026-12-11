import { Loader2Icon } from "lucide-react";
import type { ReactNode } from "react";
import { useCallback, useEffect, useState } from "react";
import { errorText } from "../../api/client.ts";
import "./control.css";

/** Abort-safe async loader with error and reload state. */
export function useAsyncLoad<T>(
	fetcher: (signal?: AbortSignal) => Promise<T>,
	deps: readonly unknown[],
	fallbackError: string,
) {
	const [data, setData] = useState<T | null>(null);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);

	const load = useCallback((signal?: AbortSignal) => {
		setLoading(true);
		setError(null);
		fetcher(signal)
			.then((res) => {
				if (!signal?.aborted) setData(res);
			})
			.catch((err) => {
				if (!signal?.aborted) setError(errorText(err, fallbackError));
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

/** Control button with a spinning state while an async action runs. */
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

/** Shared switch row for control settings & fork modals. */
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
		<label className="ctrl-toggle-row">
			<span className="ds-stack gap-0.5">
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
