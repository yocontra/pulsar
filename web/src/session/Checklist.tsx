import {
	CircleCheckIcon,
	CircleDashedIcon,
	CircleIcon,
	CircleSlashIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import type { TranscriptTodo as Todo } from "../../../src/transcripts/types.ts";

const TODO_ICON: Record<Todo["status"], ReactNode> = {
	done: <CircleCheckIcon aria-label="Done" />,
	active: <CircleDashedIcon aria-label="In progress" />,
	todo: <CircleIcon aria-label="To do" />,
	cancelled: <CircleSlashIcon aria-label="Cancelled" />,
};

export function Checklist({
	items,
	omitted,
}: {
	items: Todo[];
	omitted?: number;
}) {
	return (
		<ul className="ds-todos mt-1 flex flex-col gap-1 px-0.5 [&_li]:flex [&_li]:items-start [&_li]:gap-2 [&_li]:text-[var(--ds-text)] [&_svg]:flex-none [&_svg]:size-4 [&_svg]:mt-0.5 [&_svg]:text-[var(--ds-text-3)]">
			{items.map((t, i) => (
				<li
					key={i}
					className={`t-${t.status}${t.status === "done" || t.status === "cancelled" ? " !text-[var(--ds-text-3)] line-through decoration-[var(--ds-text-4)]" : ""}${t.status === "done" ? " [&>svg]:!text-[var(--ds-success)]" : t.status === "active" ? " [&>svg]:!text-[var(--ds-busy)]" : ""}`}
					title={t.priority && `${t.priority} priority`}
				>
					{TODO_ICON[t.status]}
					<span>{t.text}</span>
				</li>
			))}
			{omitted ? <li>{omitted} more steps omitted</li> : null}
		</ul>
	);
}
