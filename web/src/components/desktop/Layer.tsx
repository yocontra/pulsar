import { Dialog } from "radix-ui";
import { createContext, type ReactNode, useContext, useRef } from "react";
import { CloseX } from "../../lib/CloseX.tsx";
import { inFlight } from "../../lib/inflight.ts";

const Depth = createContext(0);

export function Layer({
	title,
	hideTitle = false,
	description,
	onClose,
	children,
	className = "",
	placement = "center",
	role,
	dismissable = true,
	initialFocus,
	onEscape,
	top = false,
}: {
	title: string;
	hideTitle?: boolean;
	description?: string;
	onClose: () => void;
	children: ReactNode;
	className?: string;
	placement?: "center" | "top";
	role?: "dialog" | "alertdialog";
	dismissable?: boolean;
	initialFocus?: (e: Event) => void;
	onEscape?: () => boolean;
	/** Above every other layer, also when mounted outside them (confirms). */
	top?: boolean;
}) {
	const opener = useRef<HTMLElement | null>(null);
	const canClose = () => dismissable && inFlight.peek() === 0;
	const depth = useContext(Depth);
	const z = top
		? { overlay: { zIndex: 200 }, pop: { zIndex: 201 } }
		: depth
			? { overlay: { zIndex: 50 + depth * 2 }, pop: { zIndex: 51 + depth * 2 } }
			: null;
	return (
		<Dialog.Root
			open
			onOpenChange={(open) => {
				if (!open && canClose()) onClose();
			}}
		>
			<Dialog.Portal>
				<Dialog.Overlay className="d-overlay" style={z?.overlay} />
				<Dialog.Content
					className={`d-layer d-pop d-pop-${placement} ${className}`}
					style={z?.pop}
					{...(role ? { role } : {})}
					{...(!description ? { "aria-describedby": undefined } : {})}
					onOpenAutoFocus={(e) => {
						const active = document.activeElement;
						opener.current = active instanceof HTMLElement ? active : null;
						if (initialFocus) initialFocus(e);
						else {
							e.preventDefault();
							(e.currentTarget as HTMLElement | null)?.focus();
						}
					}}
					onCloseAutoFocus={(e) => {
						e.preventDefault();
						if (
							document.activeElement === document.body &&
							opener.current?.isConnected
						)
							opener.current.focus({ preventScroll: true });
					}}
					onEscapeKeyDown={(e) => {
						if (onEscape?.() || !canClose()) e.preventDefault();
					}}
					onPointerDownOutside={(e) => {
						if (!canClose()) e.preventDefault();
					}}
				>
					<Dialog.Title
						className={
							hideTitle
								? "sr-only"
								: "m-0 pt-5 pr-14 pb-0 pl-6 text-[17px] leading-6 font-[650] tracking-[-0.01em]"
						}
					>
						{title}
					</Dialog.Title>
					{description && (
						<Dialog.Description className="mt-1 mb-0 px-6 text-[var(--d-fg-2)] text-[13px] leading-[19px]">
							{description}
						</Dialog.Description>
					)}
					<Depth.Provider value={depth + 1}>{children}</Depth.Provider>
					<Dialog.Close asChild>
						<CloseX disabled={!dismissable} />
					</Dialog.Close>
				</Dialog.Content>
			</Dialog.Portal>
		</Dialog.Root>
	);
}
