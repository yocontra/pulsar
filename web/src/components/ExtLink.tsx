import type { ReactNode } from "react";

export function ExtLink({
	href,
	className,
	title,
	children,
}: {
	href: string | null;
	className?: string;
	title?: string;
	children: ReactNode;
}) {
	if (!href) return <>{children}</>;
	return (
		<a
			href={href}
			target="_blank"
			rel="noopener noreferrer"
			className={className ? `ext-link ${className}` : "ext-link"}
			title={title}
			onClick={(e) => e.stopPropagation()}
		>
			{children}
		</a>
	);
}
