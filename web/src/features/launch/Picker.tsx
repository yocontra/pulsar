import "./launch.css";
import { CheckIcon, ChevronDownIcon } from "lucide-react";
import {
	lazy,
	type ReactNode,
	Suspense,
	useEffect,
	useId,
	useRef,
	useState,
} from "react";
import { ContentSkeleton } from "../../ds/ui/ContentSkeleton.tsx";
import { usePopoverDismiss } from "../../lib/use-dismiss.ts";

// The phone sheet (Ionic) stays out of the first download.
const PickerSheet = lazy(() => import("../../mobile-ui/PickerSheet.tsx"));

export interface PickerOption {
	value: string;
	label: string;
	sub?: string;
	badge?: string;
	disabled?: boolean;
	why?: string;
	icon?: ReactNode;
	/** Words the search also matches that the row does not show (a model id). */
	keywords?: string;
}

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
	onOpen,
	icon,
	extra,
	disabled,
	disabledWhy,
	testId,
	rowLabel,
}: {
	label: string;
	value: string | null;
	options: PickerOption[];
	onChange: (value: string) => void;
	display?: string;
	search?: string;
	empty?: string;
	loading?: string | null;
	mobile: boolean;
	variant?: "hero" | "chip" | "model";
	onOpen?: () => void;
	icon?: ReactNode;
	extra?: (
		query: string,
		close: () => void,
		setQuery: (q: string) => void,
	) => ReactNode;
	disabled?: boolean;
	disabledWhy?: string;
	testId?: string;
	/** Phone list rows: show the label before the value. */
	rowLabel?: boolean;
}) {
	const [open, setOpen] = useState(false);
	const [q, setQ] = useState("");
	const [active, setActive] = useState(0);
	// Open toward the left when the popover would cross the window's edge.
	const [end, setEnd] = useState(false);
	const box = useRef<HTMLDivElement>(null);
	const input = useRef<HTMLInputElement>(null);
	const listId = useId();
	// The phone sheet stays mounted after its first use, so it can animate out.
	const sheet = useRef(false);
	if (open) sheet.current = true;
	const chosen = options.find((o) => o.value === value);
	const words = q.trim().toLowerCase();
	const shown = words
		? options.filter((o) =>
				`${o.label} ${o.sub ?? ""} ${o.badge ?? ""} ${o.keywords ?? ""}`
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
		if (!mobile) input.current?.focus();
	}, [open]);
	// The highlight stays in view. The mouse already points at a visible row.
	const byMouse = useRef(false);
	useEffect(() => {
		if (open && !mobile && !byMouse.current)
			document
				.getElementById(listId)
				?.children[active]?.scrollIntoView({ block: "nearest" });
		byMouse.current = false;
	}, [open, active, mobile, listId]);
	usePopoverDismiss(open && !mobile, [box], close);
	const pick = (o: PickerOption | undefined) => {
		if (!o || o.disabled || loading || disabled) return;
		onChange(o.value);
		close();
	};
	const onKey = (e: React.KeyboardEvent) => {
		// These keys belong to an input method. Safari sends its last Enter
		// after the composition, with only the key code 229.
		if (e.nativeEvent.isComposing || e.keyCode === 229) return;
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
	const searchBox = search && (
		<input
			ref={input}
			className="lp-search w-full h-[30px] px-2 mb-1 border border-(--ds-control-border) rounded-sm bg-background text-foreground [font:inherit] text-(length:--ds-text-secondary) focus:outline-none focus:shadow-(--ds-focus-ring)"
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
	);
	const rows = (
		<>
			<div
				id={listId}
				className="lp-list max-h-[280px] overflow-y-auto outline-none"
				role="listbox"
				aria-label={label}
				tabIndex={search ? -1 : 0}
				onKeyDown={search ? undefined : onKey}
			>
				{loading ? (
					<ContentSkeleton
						label={loading}
						layout="rows"
						rowClass="flex items-center gap-2 px-2 py-1.5"
					/>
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
							title={o.disabled ? undefined : (o.sub ?? undefined)}
							className={`lp-opt w-full flex items-center gap-2 px-2 py-1.5 border-0 rounded-sm text-left text-inherit [font:inherit] cursor-pointer ${i === active ? "bg-accent" : "bg-transparent"}${o.disabled ? " opacity-50 cursor-not-allowed" : ""}`}
							onMouseEnter={() => {
								byMouse.current = i !== active;
								setActive(i);
							}}
							onClick={() => pick(o)}
						>
							{o.icon && (
								<span className="inline-flex text-(--ds-text-2) [&>svg]:size-3.5">
									{o.icon}
								</span>
							)}
							<span className="ds-stack flex-1">
								<span className="flex items-center gap-1.5 min-w-0">
									<span className="ds-ellipsis">{o.label}</span>
									{o.badge && (
										<span className="flex-none max-w-[45%] ds-ellipsis text-(length:--ds-text-caption) px-1.5 rounded-full bg-(--ds-control) text-(--ds-text-2)">
											{o.badge}
										</span>
									)}
								</span>
								{(o.disabled && o.why) || o.sub ? (
									<span className="text-(length:--ds-text-caption) text-muted-foreground ds-ellipsis">
										{(o.disabled && o.why) || o.sub}
									</span>
								) : null}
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
		<div className={`lp lp-v-${variant}${end ? " lp-end" : ""}`} ref={box}>
			<button
				type="button"
				className={
					variant === "hero"
						? "lp-hero-btn"
						: variant === "model"
							? "composer-chip"
							: "lp-chip"
				}
				aria-haspopup="listbox"
				aria-expanded={open}
				aria-label={`${label}: ${display ?? chosen?.label ?? "none"}`}
				data-testid={testId}
				disabled={disabled}
				title={disabled ? disabledWhy : undefined}
				onClick={() => {
					if (open) return close();
					onOpen?.();
					const left = box.current?.getBoundingClientRect().left ?? 0;
					setEnd(left + 304 > window.innerWidth);
					setOpen(true);
				}}
			>
				{rowLabel && <span className="lp-row-label">{label}</span>}
				{icon}
				<span className="lp-value ds-ellipsis">
					{display ?? chosen?.label ?? label}
				</span>
				<ChevronDownIcon className="lp-caret" aria-hidden="true" />
			</button>
			{mobile
				? sheet.current && (
						<Suspense fallback={null}>
							<PickerSheet
								open={open}
								label={label}
								onClose={close}
								search={searchBox}
							>
								{rows}
							</PickerSheet>
						</Suspense>
					)
				: open && (
						<div className="lp-pop" role="dialog" aria-label={label}>
							{searchBox}
							{rows}
						</div>
					)}
		</div>
	);
}
