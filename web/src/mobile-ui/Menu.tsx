import { MenuList, MenuListItem, Popover } from "konsta/react";
import {
	type KeyboardEvent,
	type ReactNode,
	type RefObject,
	useEffect,
	useRef,
	useState,
} from "react";
import { createPortal } from "react-dom";

const POPOVER = {
	bgIos: "bg-[var(--ds-material)] backdrop-blur-xl backdrop-saturate-150",
	bgMaterial: "bg-[var(--ds-surface-2)]",
};
const ITEM = {
	menuListItemTextIos: "text-[var(--ds-text)]",
	menuListItemTextMaterial: "text-[var(--ds-text)]",
	menuListItemBgIos: "active:bg-[var(--ds-surface-active)]",
	menuListItemBgMaterial: "bg-transparent active:bg-[var(--ds-surface-active)]",
	menuListItemActiveTextIos: "text-[var(--ds-text)]",
	menuListItemActiveTextMaterial: "text-[var(--ds-text)]",
	menuListItemActiveBgIos: "bg-[var(--ds-surface-active)]",
	menuListItemActiveBgMaterial: "bg-[var(--ds-surface-active)]",
};

export interface MenuItem {
	label: string;
	icon?: ReactNode;
	onSelect: () => void;
	active?: boolean;
	destructive?: boolean;
	disabled?: boolean;
	/** Why the item is disabled, shown under its label. */
	why?: string;
	navigate?: boolean;
}

export function Menu({
	open,
	onClose,
	target,
	items,
	label,
}: {
	open: boolean;
	onClose: () => void;
	target: RefObject<HTMLElement | null>;
	items: MenuItem[];
	label: string;
}) {
	const [mounted, setMounted] = useState(open);
	if (open && !mounted) setMounted(true);
	const layer = useRef<HTMLDivElement>(null);
	const enabled = () => [
		...(layer.current?.querySelectorAll<HTMLButtonElement>(
			'button[role="menuitem"]:not(:disabled)',
		) ?? []),
	];
	useEffect(() => {
		if (!open) return;
		const frame = requestAnimationFrame(() =>
			enabled()[0]?.focus({ preventScroll: false }),
		);
		return () => cancelAnimationFrame(frame);
	}, [open, label]);
	if (!mounted) return null;
	const close = () => {
		onClose();
		const opener = target.current;
		(opener?.shadowRoot?.querySelector("button") ?? opener)?.focus({
			preventScroll: true,
		});
	};
	const onKeyDown = (e: KeyboardEvent) => {
		if (e.nativeEvent.isComposing) return;
		if (e.key === "Escape" || e.key === "Tab") {
			close();
			if (e.key === "Escape") {
				e.preventDefault();
				e.stopPropagation();
			}
			return;
		}
		const items = enabled();
		const active = (items as Element[]).indexOf(document.activeElement!);
		const next =
			e.key === "ArrowDown"
				? (active + 1) % items.length
				: e.key === "ArrowUp"
					? active < 0
						? items.length - 1
						: (active + items.length - 1) % items.length
					: e.key === "Home"
						? 0
						: e.key === "End"
							? items.length - 1
							: null;
		if (next === null) return;
		e.preventDefault();
		items[next]?.focus();
	};
	return createPortal(
		<div className="p-menu-layer" ref={layer}>
			<Popover
				opened={open}
				target={target.current ?? undefined}
				onBackdropClick={close}
				onKeyDown={onKeyDown}
				className="p-menu"
				colors={POPOVER}
				role={open ? "menu" : undefined}
				aria-label={label}
				aria-hidden={open ? undefined : true}
				inert={!open}
				data-testid="menu"
			>
				<MenuList className="my-0!">
					{items.map((it) => (
						<MenuListItem
							key={it.label}
							title={it.label}
							subtitle={it.disabled ? it.why : undefined}
							media={it.icon}
							active={it.active}
							role="presentation"
							{...({
								colors: ITEM,
								linkComponent: "button",
								linkProps: {
									type: "button",
									role: "menuitem",
									tabIndex: -1,
									disabled: it.disabled,
									"aria-current": it.active || undefined,
								},
							} as object)}
							className={it.destructive ? "p-menu-danger" : undefined}
							onClick={() => {
								if (it.disabled) return;
								if (!it.navigate) close();
								it.onSelect();
							}}
						/>
					))}
				</MenuList>
			</Popover>
		</div>,
		document.querySelector("ion-app") ?? document.body,
	);
}
