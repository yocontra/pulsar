import { SegmentedControl } from "../../ds/index.ts";

export type LaunchMode = "standard" | "sensitive";

const MODES = [
	{ value: "standard", label: "Standard" },
	{ value: "sensitive", label: "Sensitive" },
] as const;

/** The one switch between a standard agent and a sensitive session. */
export function ModeSwitch({
	value,
	onChange,
}: {
	value: LaunchMode;
	onChange: (mode: LaunchMode) => void;
}) {
	return (
		<div className="ld-mode">
			<SegmentedControl
				label="Session type"
				value={value}
				options={MODES}
				onChange={onChange}
			/>
			<p className="ld-mode-help">
				{value === "sensitive"
					? "Only you can open a sensitive session, on this machine, through Pulsar. The provider can keep its own history."
					: "Choose Sensitive for a session that only you can open on this machine. Your draft message moves with you."}
			</p>
		</div>
	);
}
