import { BlockFooter, BlockTitle, List } from "konsta/react";
import type { ReactNode } from "react";

export function GroupedList({
	title,
	footer,
	label,
	className,
	role,
	children,
}: {
	title?: ReactNode;
	footer?: ReactNode;
	label?: string;
	className?: string;
	role?: string;
	children: ReactNode;
}) {
	return (
		<section
			aria-label={label ?? (typeof title === "string" ? title : undefined)}
		>
			{title && <BlockTitle>{title}</BlockTitle>}
			<List
				strong
				inset
				className={className}
				role={role}
				aria-label={
					role
						? (label ?? (typeof title === "string" ? title : undefined))
						: undefined
				}
			>
				{children}
			</List>
			{footer && <BlockFooter>{footer}</BlockFooter>}
		</section>
	);
}

export { ListItem } from "konsta/react";
