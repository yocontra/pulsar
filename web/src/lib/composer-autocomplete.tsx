import {
	type ReactNode,
	type RefObject,
	useEffect,
	useRef,
	useState,
} from "react";
import { createPortal } from "react-dom";

/** Shared keyboard/caret/ARIA controller for composer `@` and `/` listboxes. */
export function useComposerAutocomplete<Token, Item>({
	textarea,
	enabled,
	menuId,
	detect,
	tokenChanged,
	tokenEqual,
	dismissKey,
	items,
	onPick,
	onExtraKeyDown,
	onTextChange,
	allowShiftEnter = true,
	runCheckOnMount = false,
	deps = [],
}: {
	textarea: RefObject<HTMLTextAreaElement | null>;
	enabled: boolean;
	menuId: string;
	detect: (ta: HTMLTextAreaElement) => Token | null;
	tokenChanged: (next: Token | null, dismissed: unknown) => boolean;
	tokenEqual: (a: Token, b: Token) => boolean;
	dismissKey: (t: Token) => unknown;
	items: readonly Item[];
	onPick: (
		item: Item,
		token: Token,
		ta: HTMLTextAreaElement,
	) => { keepOpen?: boolean; dismiss?: unknown } | undefined;
	onExtraKeyDown?: (e: KeyboardEvent, ta: HTMLTextAreaElement) => boolean;
	onTextChange?: (text: string) => void;
	allowShiftEnter?: boolean;
	runCheckOnMount?: boolean;
	deps?: readonly unknown[];
}) {
	const [open, setOpen] = useState<Token | null>(null);
	const [active, setActive] = useState(0);
	const listRef = useRef<HTMLDivElement>(null);
	const pickRef = useRef<((item: Item) => void) | null>(null);
	const state = useRef({ open, items, active });
	state.current = { open, items, active };

	useEffect(() => {
		const ta = textarea.current;
		if (!ta || !enabled) return;
		let dismissed: unknown = null;
		const check = () => {
			onTextChange?.(ta.value);
			const t = detect(ta);
			if (tokenChanged(t, dismissed)) dismissed = null;
			setOpen((o) =>
				t && dismissed === null ? (o && tokenEqual(o, t) ? o : t) : null,
			);
		};
		const pick = (item: Item) => {
			const o = state.current.open;
			if (!o) return;
			const res = onPick(item, o, ta);
			if (res?.dismiss !== undefined) dismissed = res.dismiss;
			if (!res?.keepOpen) setOpen(null);
		};
		pickRef.current = pick;
		const key = (e: KeyboardEvent) => {
			const { open: cur, items: list, active: idx } = state.current;
			if (cur && !e.isComposing) {
				const n = list.length;
				const stop = () => {
					e.preventDefault();
					e.stopPropagation();
				};
				if (e.key === "ArrowDown" && n) {
					stop();
					setActive((idx + 1) % n);
					return;
				}
				if (e.key === "ArrowUp" && n) {
					stop();
					setActive((idx - 1 + n) % n);
					return;
				}
				if (
					(e.key === "Enter" || e.key === "Tab") &&
					n &&
					!e.metaKey &&
					!e.ctrlKey &&
					(allowShiftEnter || !e.shiftKey)
				) {
					stop();
					pick(list[idx]!);
					return;
				}
				if (e.key === "Escape") {
					stop();
					dismissed = dismissKey(cur);
					setOpen(null);
					return;
				}
			}
			onExtraKeyDown?.(e, ta);
		};
		const close = () => setOpen(null);
		onTextChange?.(ta.value);
		ta.addEventListener("input", check);
		ta.addEventListener("click", check);
		ta.addEventListener("keyup", check);
		ta.addEventListener("blur", close);
		ta.addEventListener("keydown", key, true);
		if (runCheckOnMount) check();
		return () => {
			pickRef.current = null;
			ta.removeEventListener("input", check);
			ta.removeEventListener("click", check);
			ta.removeEventListener("keyup", check);
			ta.removeEventListener("blur", close);
			ta.removeEventListener("keydown", key, true);
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [textarea, enabled, ...deps]);

	useEffect(() => {
		const ta = textarea.current;
		if (!ta) return;
		if (open) {
			ta.setAttribute("aria-controls", menuId);
			ta.setAttribute("aria-expanded", "true");
			if (items[active])
				ta.setAttribute("aria-activedescendant", `${menuId}-${active}`);
			else ta.removeAttribute("aria-activedescendant");
		} else if (ta.getAttribute("aria-controls") === menuId) {
			ta.removeAttribute("aria-controls");
			ta.removeAttribute("aria-activedescendant");
			ta.removeAttribute("aria-expanded");
		}
		listRef.current
			?.querySelector<HTMLElement>(`#${menuId}-${active}`)
			?.scrollIntoView({ block: "nearest" });
	}, [open, active, items.length, items, menuId, textarea]);

	return {
		open,
		active,
		setActive,
		listRef,
		pick: (item: Item) => pickRef.current?.(item),
	};
}

export function ComposerListbox({
	textarea,
	className,
	menuId,
	ariaLabel,
	testId,
	listRef,
	children,
}: {
	textarea: RefObject<HTMLTextAreaElement | null>;
	className: string;
	menuId: string;
	ariaLabel: string;
	testId?: string;
	listRef: RefObject<HTMLDivElement | null>;
	children: ReactNode;
}) {
	const root = textarea.current?.closest<HTMLElement>(".composer");
	const el = (
		<div
			className={className}
			id={menuId}
			role="listbox"
			aria-label={ariaLabel}
			ref={listRef}
			data-testid={testId}
		>
			{children}
		</div>
	);
	return root ? createPortal(el, root) : el;
}
