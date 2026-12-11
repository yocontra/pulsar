import {
	ArrowLeftIcon,
	CheckIcon,
	ChevronDownIcon,
	ChevronLeftIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { usePopoverDismiss } from "../../lib/use-dismiss.ts";
import { isMaterial } from "../../mobile/platform.ts";

export interface PickerOption {
	value: string;
	label: string;
	/** A second line or trailing detail (a path, "not found"). */
	sub?: string;
	/** A small tag after the label (a machine name). */
	badge?: string;
	disabled?: boolean;
	/** Why it is disabled (tooltip). */
	why?: string;
	icon?: ReactNode;
}

/**
 * A button that opens a searchable list (desktop: a popover under it;
 * phone: a full-screen page with a back button). `extra` adds rows under
 * the list for the current query ("Use this path").
 */
export function Picker({
	label,
	value,
	options,
	onChange,
	display,
	search,
	empty = "No matches.",
	loading,
	mobile,
	variant = "chip",
	icon,
	extra,
	disabled,
	disabledWhy,
	testId,
}: {
	/** What it picks ("Project"): the button's name and the page title. */
	label: string;
	value: string | null;
	options: PickerOption[];
	onChange: (value: string) => void;
	/** The button's text (default: the chosen option's label, else `label`). */
	display?: string;
	/** Placeholder of the search box; no search box without it. */
	search?: string;
	empty?: string;
	/** The list is loading ("Loading branches…"). */
	loading?: string | null;
	mobile: boolean;
	/** `hero`: inline in the headline; `chip`: a toolbar control. */
	variant?: "hero" | "chip";
	icon?: ReactNode;
	extra?: (
		query: string,
		close: () => void,
		setQuery: (q: string) => void,
	) => ReactNode;
	disabled?: boolean;
	disabledWhy?: string;
	testId?: string;
}) {
	const [open, setOpen] = useState(false);
	const [q, setQ] = useState("");
	const [active, setActive] = useState(0);
	const box = useRef<HTMLDivElement>(null);
	const input = useRef<HTMLInputElement>(null);
	const listId = useId();
	const chosen = options.find((o) => o.value === value);
	const words = q.trim().toLowerCase();
	const shown = words
		? options.filter((o) =>
				`${o.label} ${o.sub ?? ""} ${o.badge ?? ""}`
					.toLowerCase()
					.includes(words),
			)
		: options;
	const close = () => {
		setOpen(false);
		setQ("");
	};
	useEffect(() => {
		if (!open) return;
		setActive(
			Math.max(
				0,
				shown.findIndex((o) => o.value === value),
			),
		);
		input.current?.focus();
	}, [open]);
	usePopoverDismiss(open && !mobile, [box], close);
	const pick = (o: PickerOption | undefined) => {
		if (!o || o.disabled) return;
		onChange(o.value);
		close();
	};
	const onKey = (e: React.KeyboardEvent) => {
		if (e.key === "Escape") {
			e.preventDefault();
			e.stopPropagation();
			close();
		} else if (e.key === "ArrowDown") {
			e.preventDefault();
			setActive((i) => Math.min(shown.length - 1, i + 1));
		} else if (e.key === "ArrowUp") {
			e.preventDefault();
			setActive((i) => Math.max(0, i - 1));
		} else if (e.key === "Enter") {
			e.preventDefault();
			pick(shown[active]);
		}
	};
	const list = (
		<>
			{search && (
				<input
					ref={input}
					className="lp-search w-full h-[30px] px-2 mb-1 border border-(--ds-control-border) rounded-sm bg-background text-foreground font-inherit text-(length:--ds-text-secondary) focus:outline-none focus:shadow-(--ds-focus-ring)"
					type="search"
					value={q}
					placeholder={search}
					aria-label={search}
					aria-controls={listId}
					autoComplete="off"
					spellCheck={false}
					onChange={(e) => {
						setQ(e.currentTarget.value);
						setActive(0);
					}}
					onKeyDown={onKey}
				/>
			)}
			<div
				id={listId}
				className="lp-list max-h-[280px] overflow-y-auto outline-none"
				role="listbox"
				aria-label={label}
				tabIndex={search ? -1 : 0}
				onKeyDown={search ? undefined : onKey}
			>
				{loading ? (
					<p
						className="lp-note m-0 px-2 py-2.5 text-muted-foreground text-(length:--ds-text-secondary)"
						role="status"
					>
						{loading}
					</p>
				) : shown.length === 0 ? (
					<p className="lp-note m-0 px-2 py-2.5 text-muted-foreground text-(length:--ds-text-secondary)">
						{empty}
					</p>
				) : (
					shown.map((o, i) => (
						<button
							type="button"
							key={o.value}
							role="option"
							aria-selected={o.value === value}
							aria-disabled={o.disabled || undefined}
							tabIndex={-1}
							title={o.disabled ? o.why : (o.sub ?? undefined)}
							className={`lp-opt w-full flex items-center gap-2 px-2 py-1.5 border-0 rounded-sm text-left text-inherit font-inherit cursor-pointer ${i === active ? "bg-accent" : "bg-transparent"}${o.disabled ? " opacity-50 cursor-not-allowed" : ""}`}
							onMouseEnter={() => setActive(i)}
							onClick={() => pick(o)}
						>
							{o.icon && (
								<span className="inline-flex text-(--ds-text-2) [&>svg]:size-3.5">
									{o.icon}
								</span>
							)}
							<span className="ds-stack flex-1">
								<span className="flex items-center gap-1.5 ds-ellipsis">
									{o.label}
									{o.badge && (
										<span className="text-[11px] leading-4 px-1.5 rounded-full bg-(--ds-control) text-(--ds-text-2)">
											{o.badge}
										</span>
									)}
								</span>
								{o.sub && (
									<span className="text-(length:--ds-text-caption) text-muted-foreground ds-ellipsis">
										{o.sub}
									</span>
								)}
							</span>
							{o.value === value && (
								<CheckIcon className="lp-check size-3.5 text-(--ds-text-2) flex-none" />
							)}
						</button>
					))
				)}
			</div>
			{extra?.(q.trim(), close, (v) => {
				setQ(v);
				input.current?.focus();
			})}
		</>
	);
	return (
		<div className={`lp lp-v-${variant}`} ref={box}>
			<button
				type="button"
				className={variant === "hero" ? "lp-hero-btn" : "lp-chip"}
				aria-haspopup="listbox"
				aria-expanded={open}
				aria-label={`${label}: ${display ?? chosen?.label ?? "none"}`}
				data-testid={testId}
				disabled={disabled}
				title={disabled ? disabledWhy : undefined}
				onClick={() => (open ? close() : setOpen(true))}
			>
				{icon}
				<span className="ds-ellipsis">{display ?? chosen?.label ?? label}</span>
				<ChevronDownIcon className="lp-caret" aria-hidden="true" />
			</button>
			{open &&
				(mobile ? (
					// Over the whole app (Ionic's header and content), like a pushed page.
					createPortal(
						<div className="lp-page" role="dialog" aria-label={label}>
							<header className="lp-page-head grid grid-cols-[1fr_auto_1fr] items-center h-11">
								<button
									type="button"
									className="lp-back inline-flex items-center gap-0.5 justify-self-start border-0 bg-transparent text-primary font-inherit text-[17px] p-0"
									onClick={close}
								>
									{isMaterial ? (
										<ArrowLeftIcon aria-hidden="true" />
									) : (
										<ChevronLeftIcon aria-hidden="true" />
									)}
									Back
								</button>
								<h2 className="m-0 text-[17px] font-semibold">{label}</h2>
							</header>
							{list}
						</div>,
						document.body,
					)
				) : (
					<div className="lp-pop" role="dialog" aria-label={label}>
						{list}
					</div>
				))}
		</div>
	);
}
