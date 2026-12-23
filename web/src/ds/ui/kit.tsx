import type { ComponentProps, ComponentType, ReactNode } from "react";

type BtnP = ComponentProps<"button"> & { cls?: string };

/** Button defaulting to `type="button"` and `className="ds-btn"`. */
export function Btn({ cls = "ds-btn", className, ...p }: BtnP) {
	return <button type="button" className={className ?? cls} {...p} />;
}

/** Decorative icon with `aria-hidden="true"`. */
export function Ico({
	as: Icon,
	cls,
}: {
	as: ComponentType<{ className?: string; "aria-hidden"?: boolean }>;
	cls?: string;
}) {
	return <Icon className={cls} aria-hidden={true} />;
}

/** Status or alert paragraph helper. */
export function Msg({
	text,
	cls = "ds-empty text-center p-4 m-0",
	role = "status",
}: {
	text: ReactNode;
	cls?: string;
	role?: "status" | "alert";
}) {
	return (
		<p className={cls} role={role}>
			{text}
		</p>
	);
}
