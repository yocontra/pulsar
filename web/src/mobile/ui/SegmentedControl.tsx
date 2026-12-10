import { Segmented, SegmentedButton } from "konsta/react";

const SEG_COLORS = {
	strongBgIos: "bg-[var(--ds-surface-3)]",
	strongBgMaterial: "bg-[var(--ds-surface-3)]",
	strongHighlightBgIos: "bg-[var(--p-seg-on)]",
	strongHighlightBgMaterial: "bg-[var(--p-seg-on)]",
};

/** Konsta strong segmented control styled on Pulsar's tokens. */
export function PhoneSegmented<T extends string>({
	label,
	role = "radiogroup",
	itemRole = "radio",
	className = "p-seg",
	value,
	options,
	onChange,
}: {
	label: string;
	role?: "radiogroup" | "tablist";
	itemRole?: "radio" | "tab";
	className?: string;
	value: T;
	options: readonly { value: T; label: string }[];
	onChange: (value: T) => void;
}) {
	const selectedProp = itemRole === "tab" ? "aria-selected" : "aria-checked";
	return (
		<Segmented
			strong
			rounded
			colors={SEG_COLORS}
			className={className}
			role={role}
			aria-label={label}
		>
			{options.map((o) => {
				const active = value === o.value;
				return (
					<SegmentedButton
						key={o.value}
						active={active}
						role={itemRole}
						{...{ [selectedProp]: active }}
						onClick={() => onChange(o.value)}
					>
						{o.label}
					</SegmentedButton>
				);
			})}
		</Segmented>
	);
}
