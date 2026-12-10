import type { Priority } from "../../api/types.ts";

export const PRIORITY_HINT: Record<Priority, string> = {
	urgent:
		"Requests mid-turn delivery where supported. Other sessions queue the message.",
	normal:
		"Queues for the next turn. Wakes an idle session if it supports push.",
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
		<div className="seg d-seg" role="radiogroup" aria-label="Priority">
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
