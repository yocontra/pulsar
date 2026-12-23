import { ListItem, Toggle } from "konsta/react";
import type { ReactNode } from "react";

export type Tone = "red" | "green" | "blue" | "gray" | "orange";

export function RowIcon({
	tone,
	children,
}: {
	tone: Tone;
	children: ReactNode;
}) {
	return (
		<span className={`p-set-icon is-${tone}`} aria-hidden="true">
			{children}
		</span>
	);
}

export function LinkRow({
	icon,
	title,
	after,
	onClick,
	disabled,
	why,
	setting,
	label,
	role,
	checked,
	chevron = true,
}: {
	icon?: ReactNode;
	title: ReactNode;
	after?: ReactNode;
	onClick: () => void;
	disabled?: boolean;
	/** Why the row is disabled, shown under its title. */
	why?: string;
	setting?: string;
	label?: string;
	role?: "radio";
	checked?: boolean;
	chevron?: boolean;
}) {
	return (
		<ListItem
			link
			linkComponent="button"
			chevron={chevron}
			contentClassName="p-li-button"
			titleWrapClassName="p-li-wrap"
			media={icon}
			title={title}
			text={disabled && why ? why : undefined}
			after={after}
			linkProps={{
				type: "button",
				onClick,
				disabled,
				"data-setting": setting,
				"aria-label": label,
				role,
				"aria-checked":
					role === "radio" ? (checked ? "true" : "false") : undefined,
			}}
		/>
	);
}

const TOGGLE = {
	bgIos: "bg-[var(--ds-switch-off)]",
	borderMaterial: "border-[var(--ds-switch-off)]",
	thumbBgMaterial: "bg-[var(--ds-switch-off)]",
};

export function ToggleRow({
	icon,
	title,
	checked,
	disabled,
	onChange,
	setting,
}: {
	icon?: ReactNode;
	title: string;
	checked: boolean;
	disabled?: boolean;
	onChange: (on: boolean) => void;
	setting?: string;
}) {
	return (
		<ListItem
			label
			media={icon}
			title={title}
			data-setting={setting}
			className={disabled ? "p-li-disabled" : undefined}
			after={
				<Toggle
					component="div"
					colors={TOGGLE}
					checked={checked}
					disabled={disabled}
					onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
						onChange(e.currentTarget.checked)
					}
				/>
			}
		/>
	);
}

export function ValueRow({
	icon,
	title,
	sub,
	after,
}: {
	icon?: ReactNode;
	title: ReactNode;
	sub?: ReactNode;
	after?: ReactNode;
}) {
	return (
		<ListItem
			media={icon}
			strongTitle={false}
			titleWrapClassName="p-li-wrap"
			title={title}
			text={sub}
			after={after}
		/>
	);
}

export function NoteRow({
	children,
	alert,
}: {
	children: ReactNode;
	alert?: boolean;
}) {
	return (
		<ListItem
			title={
				<span
					className={alert ? "p-li-note is-alert" : "p-li-note"}
					role={alert ? "alert" : undefined}
				>
					{children}
				</span>
			}
		/>
	);
}
