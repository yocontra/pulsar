import { cx as cn } from "../../lib/cx.ts";

export function Skeleton({
	className,
	...props
}: React.ComponentProps<"span">) {
	return (
		<span
			aria-hidden="true"
			className={cn("ds-sk", className)}
			data-slot="skeleton"
			{...props}
		/>
	);
}

export function SkeletonText({
	w = 7,
	className,
}: {
	w?: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10;
	className?: string;
}) {
	return (
		<span aria-hidden="true" className={cn("ds-sk-line", className)}>
			<span className={cn("ds-sk", `ds-w-${w}`)} />
		</span>
	);
}

export function SkeletonAvatar({
	size = "md",
	round,
	className,
}: {
	size?: "xs" | "sm" | "md" | "lg";
	round?: boolean;
	className?: string;
}) {
	return (
		<span
			aria-hidden="true"
			className={cn(
				"ds-sk ds-avatar",
				`ds-avatar--${size}`,
				round && "is-round",
				className,
			)}
		/>
	);
}

export function SkeletonGroup({
	label = "Loading",
	className,
	children,
}: {
	label?: string;
	className?: string;
	children: React.ReactNode;
}) {
	return (
		<div
			className={cn("ds-sk-group", className)}
			role="status"
			aria-busy="true"
			aria-label={label}
		>
			{children}
		</div>
	);
}
