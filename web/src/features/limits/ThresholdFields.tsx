import { XIcon } from "lucide-react";
import { useState } from "react";
import {
	addThreshold,
	digitsOnly,
	removeThreshold,
	type ThresholdChange,
} from "./thresholds.ts";
import "./limits.css";

/** The typed text and the sentence for a refused value. */
export function useThresholdEdit(
	values: number[],
	save: (thresholds: number[]) => void,
) {
	const [text, setText] = useState("");
	const [why, setWhy] = useState<string | null>(null);
	const apply = (r: ThresholdChange) => {
		if (!r.ok) return setWhy(r.why);
		setWhy(null);
		setText("");
		save(r.thresholds);
	};
	return {
		text,
		why,
		type: (value: string) => {
			setText(digitsOnly(value));
			setWhy(null);
		},
		add: () => apply(addThreshold(values, text)),
		remove: (n: number) => apply(removeThreshold(values, n)),
	};
}

/** The values as removable chips, then the field that adds one. */
export function ThresholdFields({
	values,
	edit,
	disabled,
	helpId,
}: {
	values: number[];
	edit: ReturnType<typeof useThresholdEdit>;
	disabled: boolean;
	helpId: string;
}) {
	const sorted = [...values].sort((a, b) => a - b);
	return (
		<div className="limits-th" data-testid="limit-thresholds">
			<ul className="limits-th-chips" aria-label="Warn at these percentages">
				{sorted.map((n) => (
					<li className="limits-th-chip" key={n}>
						<span>{n}%</span>
						<button
							type="button"
							className="limits-th-x"
							aria-label={`Remove ${n}%`}
							aria-describedby={helpId}
							disabled={disabled}
							onClick={() => edit.remove(n)}
						>
							<XIcon aria-hidden="true" />
						</button>
					</li>
				))}
			</ul>
			<form
				className="limits-th-add"
				onSubmit={(e) => {
					e.preventDefault();
					edit.add();
				}}
			>
				<input
					className="ds-input"
					aria-label="Add a percentage"
					aria-describedby={helpId}
					inputMode="numeric"
					autoComplete="off"
					placeholder="90"
					value={edit.text}
					disabled={disabled}
					onChange={(e) => edit.type(e.currentTarget.value)}
				/>
				<button
					type="submit"
					className="ds-btn is-sm"
					disabled={disabled || !edit.text}
				>
					Add
				</button>
			</form>
		</div>
	);
}
