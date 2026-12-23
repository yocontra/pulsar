import {
	ChevronDownIcon,
	CornerDownRightIcon,
	MessageSquareReplyIcon,
	MoonIcon,
	PlusIcon,
	ZapIcon,
} from "lucide-react";
import { useRef, useState } from "react";
import type { Priority } from "../../api/types.ts";
import type { ComposerAction } from "../../lib/composer-menu.tsx";
import { Menu, type MenuItem } from "../../mobile-ui/Menu.tsx";

const PRIORITY_ICON = {
	urgent: ZapIcon,
	normal: CornerDownRightIcon,
	fyi: MoonIcon,
} as const;

type Choices = { value: Priority; label: string }[];
function deliveryItems(
	priorities: Choices,
	priority: Priority,
	onPriority: (p: Priority) => void,
) {
	return priorities.map((p) => {
		const I = PRIORITY_ICON[p.value];
		return {
			label: p.label,
			icon: <I className="size-5" aria-hidden="true" />,
			active: priority === p.value,
			onSelect: () => onPriority(p.value),
		};
	});
}
export function PhoneDelivery({
	choices,
	value,
	onChange,
}: {
	choices: Choices;
	value: Priority;
	onChange: (p: Priority) => void;
}) {
	const [open, setOpen] = useState(false);
	const btn = useRef<HTMLButtonElement>(null);
	const current = choices.find((p) => p.value === value)!;
	return (
		<>
			<button
				ref={btn}
				type="button"
				className="composer-chip shrink-0 whitespace-nowrap"
				aria-haspopup="menu"
				aria-expanded={open}
				aria-label={`Delivery: ${current.label}`}
				data-opt="Delivery"
				onClick={() => setOpen(true)}
			>
				{current.label}
				<ChevronDownIcon aria-hidden="true" />
			</button>
			<Menu
				open={open}
				onClose={() => setOpen(false)}
				target={btn}
				label="Delivery"
				items={deliveryItems(choices, value, onChange)}
			/>
		</>
	);
}
export default function ComposerPlus({
	actions,
	priorities,
	hidePriorities,
	priority,
	onPriority,
	expectReply,
	onExpectReply,
}: {
	actions: ComposerAction[];
	priorities: { value: Priority; label: string }[];
	hidePriorities: boolean;
	priority: Priority;
	onPriority: (p: Priority) => void;
	expectReply: boolean;
	onExpectReply: (v: boolean) => void;
}) {
	const [open, setOpen] = useState(false);
	const btn = useRef<HTMLButtonElement>(null);
	const icon = "size-5";
	const items: MenuItem[] = [
		...actions.map((a) => ({
			label: a.label,
			icon: a.icon,
			disabled: a.disabled,
			onSelect: a.run,
		})),
		...(hidePriorities ? [] : deliveryItems(priorities, priority, onPriority)),
		{
			label: "Expect a reply",
			icon: <MessageSquareReplyIcon className={icon} aria-hidden="true" />,
			active: expectReply,
			onSelect: () => onExpectReply(!expectReply),
		},
	];
	const marked = (!hidePriorities && priority !== "normal") || expectReply;
	const current = priorities.find((p) => p.value === priority);
	const label = [
		"Message options",
		[!hidePriorities && marked && current?.label, expectReply && "expect reply"]
			.filter(Boolean)
			.join(", "),
	]
		.filter(Boolean)
		.join(": ");
	return (
		<div className="m-prio">
			<button
				ref={btn}
				type="button"
				className={`m-prio-btn m-plus${hidePriorities || priority === "normal" ? "" : ` p-${priority}`}`}
				aria-haspopup="menu"
				aria-expanded={open}
				aria-label={label}
				title={label}
				onClick={() => setOpen(true)}
			>
				<PlusIcon className="size-5" strokeWidth={2.4} />
				{marked && <span className="m-prio-dot" aria-hidden="true" />}
			</button>
			<Menu
				open={open}
				onClose={() => setOpen(false)}
				target={btn}
				items={items}
				label="Message options"
			/>
		</div>
	);
}
