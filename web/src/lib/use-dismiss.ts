import { type RefObject, useEffect, useRef } from "react";

/** Dismiss on Escape while `open`. */
export function useEscapeDismiss(
	open: boolean,
	onDismiss: () => void,
	canDismiss?: () => boolean,
) {
	const cb = useRef(onDismiss);
	const guard = useRef(canDismiss);
	cb.current = onDismiss;
	guard.current = canDismiss;
	useEffect(() => {
		if (!open) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape" && (guard.current?.() ?? true)) cb.current();
		};
		addEventListener("keydown", onKey);
		return () => removeEventListener("keydown", onKey);
	}, [open]);
}

/** Dismiss a floating menu on click, window blur, or Escape. */
export function useMenuDismiss(open: boolean, onDismiss: () => void) {
	const cb = useRef(onDismiss);
	cb.current = onDismiss;
	useEffect(() => {
		if (!open) return;
		const close = () => cb.current();
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") close();
		};
		addEventListener("click", close);
		addEventListener("blur", close);
		addEventListener("keydown", onKey);
		return () => {
			removeEventListener("click", close);
			removeEventListener("blur", close);
			removeEventListener("keydown", onKey);
		};
	}, [open]);
}

/** Dismiss a popover on outside mousedown or Escape. */
export function usePopoverDismiss(
	open: boolean,
	refs: readonly RefObject<HTMLElement | null>[],
	onDismiss: () => void,
) {
	const cb = useRef(onDismiss);
	const r = useRef(refs);
	cb.current = onDismiss;
	r.current = refs;
	useEffect(() => {
		if (!open) return;
		const away = (e: MouseEvent) => {
			const t = e.target as Node;
			if (r.current.every((ref) => !ref.current?.contains(t))) cb.current();
		};
		const esc = (e: KeyboardEvent) => e.key === "Escape" && cb.current();
		document.addEventListener("mousedown", away);
		document.addEventListener("keydown", esc);
		return () => {
			document.removeEventListener("mousedown", away);
			document.removeEventListener("keydown", esc);
		};
	}, [open]);
}
