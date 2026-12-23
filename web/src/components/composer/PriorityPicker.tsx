import { CheckIcon, ChevronDownIcon } from "lucide-react";
import { DropdownMenu } from "radix-ui";
import "./chip.css";
import type { Priority } from "../../api/types.ts";

export const PRIORITY_HINT: Record<Priority, string> = {
	urgent:
		"Send during the current turn if supported, or queue for the next turn.",
	normal: "Queue for the next turn and wake idle sessions that support push.",
	fyi: "Waits in the inbox without waking the session.",
};

export const PRIORITIES: { value: Priority; label: string; hint: string }[] = [
	{ value: "urgent", label: "Send now", hint: PRIORITY_HINT.urgent },
	{
		value: "normal",
		label: "Next turn",
		hint: PRIORITY_HINT.normal,
	},
	{ value: "fyi", label: "Don't wake", hint: PRIORITY_HINT.fyi },
];

export function choicesFor(steer?: boolean) {
	return steer === false
		? PRIORITIES.map((p) =>
				p.value === "urgent"
					? {
							...p,
							label: "Urgent",
							hint: "This session controls when it reads urgent messages.",
						}
					: p,
			)
		: PRIORITIES;
}

export function PriorityChip({
	choices,
	value,
	onChange,
}: {
	choices: typeof PRIORITIES;
	value: Priority;
	onChange: (p: Priority) => void;
}) {
	const current = choices.find((p) => p.value === value)!;
	return (
		<span className="composer-opt">
			<span className="composer-opt-label" aria-hidden="true">
				Delivery
			</span>
			<DropdownMenu.Root modal={false}>
				<DropdownMenu.Trigger asChild>
					<button
						type="button"
						className="composer-chip shrink-0 whitespace-nowrap"
						aria-label={`Delivery: ${current.label}`}
						title={current.hint}
					>
						{current.label}
						<ChevronDownIcon aria-hidden="true" />
					</button>
				</DropdownMenu.Trigger>
				<DropdownMenu.Portal>
					<DropdownMenu.Content
						side="top"
						align="start"
						sideOffset={8}
						collisionPadding={12}
						aria-label="Delivery"
						className="z-[1000] min-w-44 max-w-[min(20rem,calc(100vw-24px))] rounded-2xl p-1 border border-[var(--ds-border)] bg-[var(--ds-surface)] text-[var(--ds-text)] shadow-[var(--ds-shadow-lg)]"
					>
						<DropdownMenu.RadioGroup
							value={value}
							onValueChange={(v) => onChange(v as Priority)}
						>
							{choices.map((p) => (
								<DropdownMenu.RadioItem
									key={p.value}
									value={p.value}
									aria-label={p.label}
									className="flex items-center gap-3 justify-between rounded-xl px-3 py-1.5 min-h-9 pointer-coarse:min-h-11 text-sm pointer-coarse:text-base cursor-pointer outline-none data-highlighted:bg-[var(--ds-surface-hover)]"
								>
									<span className="flex flex-col min-w-0">
										{p.label}
										<span className="text-[length:var(--ds-text-caption)] leading-[var(--ds-text-caption-lh)] text-[var(--ds-text-3)]">
											{p.hint}
										</span>
									</span>
									<DropdownMenu.ItemIndicator>
										<CheckIcon
											className="size-4 text-[var(--ds-link)]"
											aria-hidden="true"
										/>
									</DropdownMenu.ItemIndicator>
								</DropdownMenu.RadioItem>
							))}
						</DropdownMenu.RadioGroup>
					</DropdownMenu.Content>
				</DropdownMenu.Portal>
			</DropdownMenu.Root>
		</span>
	);
}

function PriorityPickerImpl({
	choices = PRIORITIES,
	value,
	onChange,
}: {
	choices?: typeof PRIORITIES;
	value: Priority;
	onChange: (p: Priority) => void;
}) {
	return (
		<div className="seg d-seg" role="radiogroup" aria-label="Delivery">
			{choices.map((p) => (
				<button
					type="button"
					key={p.value}
					role="radio"
					aria-checked={value === p.value}
					className={value === p.value ? "on" : ""}
					title={p.hint}
					onClick={() => onChange(p.value)}
				>
					{p.label}
				</button>
			))}
		</div>
	);
}

export const PriorityPicker = PriorityPickerImpl;
