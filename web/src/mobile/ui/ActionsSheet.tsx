import {
	Actions,
	ActionsButton,
	ActionsGroup,
	ActionsLabel,
} from "konsta/react";
import { CheckIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { ActionsRequest } from "../../lib/actions.ts";

const DANGER = {
	textIos: "text-[var(--ds-danger)]",
	textMaterial: "text-[var(--ds-danger)]",
};

const OUT_MS = 400;

export default function ActionsSheet({ req }: { req: ActionsRequest }) {
	const [opened, setOpened] = useState(false);
	const layer = useRef<HTMLDivElement>(null);
	const closing = useRef(false);
	const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const main = req.buttons.filter((b) => b.role !== "cancel");
	const cancel = req.buttons.find((b) => b.role === "cancel");
	const close = (then?: () => void) => {
		if (closing.current) return;
		closing.current = true;
		setOpened(false);
		timer.current = setTimeout(req.done, OUT_MS);
		then?.();
	};
	useEffect(() => {
		const returnTo = document.activeElement;
		const buttons = () => [
			...(layer.current?.querySelectorAll<HTMLButtonElement>(
				"button:not(:disabled)",
			) ?? []),
		];
		const first = () => buttons()[0]?.focus({ preventScroll: true });
		const raf = requestAnimationFrame(() => {
			setOpened(true);
			first();
		});
		const onKey = (e: KeyboardEvent) => {
			if (e.isComposing) return;
			if (e.key === "Escape") {
				e.preventDefault();
				e.stopImmediatePropagation();
				close(cancel?.handler);
			} else if (e.key === "Tab") {
				const list = buttons();
				if (!list.length) return;
				const index = (list as Element[]).indexOf(document.activeElement!);
				e.preventDefault();
				list[
					index < 0
						? e.shiftKey
							? list.length - 1
							: 0
						: (list.length + index + (e.shiftKey ? -1 : 1)) % list.length
				]?.focus();
			}
		};
		addEventListener("keydown", onKey, true);
		return () => {
			cancelAnimationFrame(raf);
			clearTimeout(timer.current);
			removeEventListener("keydown", onKey, true);
			const active = document.activeElement;
			if (
				(active === document.body || layer.current?.contains(active)) &&
				returnTo instanceof HTMLElement &&
				returnTo.isConnected
			)
				returnTo.focus({ preventScroll: true });
		};
	}, [req]);

	return (
		<div className="p-actions-layer" ref={layer}>
			<Actions
				opened={opened}
				onBackdropClick={() => close(cancel?.handler)}
				role="dialog"
				aria-modal="true"
				aria-label={req.header ?? "Actions"}
				data-testid="actions"
			>
				<ActionsGroup>
					{req.header && <ActionsLabel>{req.header}</ActionsLabel>}
					{req.subHeader && (
						<ActionsLabel className="p-actions-sub">
							{req.subHeader}
						</ActionsLabel>
					)}
					{main.map((b) => (
						<ActionsButton
							key={b.text}
							type="button"
							disabled={b.disabled}
							colors={b.role === "destructive" ? DANGER : undefined}
							aria-current={b.selected ? "true" : undefined}
							onClick={() => close(b.handler)}
						>
							{b.selected || (b.disabled && b.why) ? (
								<span className="p-action-row">
									<span className="p-action-text">
										{b.text}
										{b.disabled && b.why && (
											<span className="p-action-why">{b.why}</span>
										)}
									</span>
									{b.selected && (
										<CheckIcon className="p-action-check" aria-hidden="true" />
									)}
								</span>
							) : (
								b.text
							)}
						</ActionsButton>
					))}
				</ActionsGroup>
				{cancel && (
					<ActionsGroup>
						<ActionsButton
							type="button"
							bold
							onClick={() => close(cancel.handler)}
						>
							{cancel.text}
						</ActionsButton>
					</ActionsGroup>
				)}
			</Actions>
		</div>
	);
}
