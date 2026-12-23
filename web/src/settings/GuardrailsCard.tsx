import { useState } from "react";
import type {
	CommandRule,
	CommandRuleAction,
	CommandRuleMatch,
} from "../api/types.ts";
import {
	confirmAction,
	ErrorState,
	Select,
	SkeletonGroup,
	SkeletonText,
} from "../ds/index.ts";
import {
	ACTION_OPTIONS,
	changedRules,
	MATCH_OPTIONS,
	newRule,
	type RuleChange,
	ruleText,
} from "./guardrails.ts";

const ROW =
	"flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--ds-border)] bg-[var(--ds-bg)] px-3 py-2";

/**
 * Command guardrails. `rules` is `null` until the saved list is loaded; until
 * then nothing can be added, paused or deleted (the save sends the whole list).
 */
export function GuardrailsCard({
	rules,
	failed,
	busy,
	className,
	inputClass,
	onRetry,
	onSave,
}: {
	rules: CommandRule[] | null;
	failed: boolean;
	busy: boolean;
	className: string;
	inputClass: string;
	onRetry: () => unknown;
	onSave: (next: CommandRule[], done: string) => unknown;
}) {
	const [pattern, setPattern] = useState("");
	const [match, setMatch] = useState<CommandRuleMatch>("prefix");
	const [action, setAction] = useState<CommandRuleAction>("confirm");
	const [reason, setReason] = useState("");
	const loaded = rules !== null;
	const locked = !loaded || busy;

	const change = (c: RuleChange, done: string) => {
		const next = changedRules(rules, c);
		if (next) void onSave(next, done);
	};
	const remove = async (r: CommandRule) => {
		const ok = await confirmAction({
			title: `Delete the guardrail for “${r.pattern}”?`,
			body: "Agents can then run this command with no check from this rule.",
			confirmLabel: "Delete guardrail",
			destructive: true,
		});
		if (ok) change({ type: "delete", id: r.id }, `Deleted ${r.pattern}`);
	};

	return (
		<div className={className} data-testid="guardrails-section">
			<div className="min-w-0">
				<h3 className="m-0 text-sm font-semibold text-[var(--ds-text)]">
					Command guardrails
				</h3>
				<p className="m-0 mt-0.5 text-xs text-[var(--ds-text-3)]">
					Block risky commands, or ask for your passkey before they run.
				</p>
			</div>
			<div className="grid min-w-0 gap-2">
				{failed ? (
					<ErrorState inline what="load the guardrails" onRetry={onRetry} />
				) : !loaded ? (
					<SkeletonGroup label="Loading guardrails" className="grid gap-2">
						{[6, 4].map((w) => (
							<div key={w} className={ROW}>
								<span className="grid min-w-0 flex-1 gap-1">
									<SkeletonText w={w as 6 | 4} />
									<SkeletonText w={8} />
								</span>
							</div>
						))}
					</SkeletonGroup>
				) : rules.length === 0 ? (
					<p className="m-0 text-xs text-[var(--ds-text-3)]">
						No guardrails yet.
					</p>
				) : (
					rules.map((r) => (
						<div key={r.id} data-guardrail-id={r.id} className={ROW}>
							<div
								className={`min-w-0 flex-1 basis-40 [overflow-wrap:anywhere]${r.enabled ? "" : " opacity-60"}`}
							>
								<div className="text-xs font-medium text-[var(--ds-text)]">
									<code>{r.pattern}</code>
									{!r.enabled && <span className="ds-pill ml-2">Paused</span>}
								</div>
								<div className="text-xs text-[var(--ds-text-2)]">
									{ruleText(r)}
									{r.reason ? ` · ${r.reason}` : ""}
								</div>
							</div>
							<div className="flex flex-none items-center gap-3">
								<input
									type="checkbox"
									role="switch"
									className="d-switch"
									aria-label={`Guardrail on for ${r.pattern}`}
									aria-checked={r.enabled}
									checked={r.enabled}
									disabled={locked}
									onChange={() =>
										change(
											{ type: "toggle", id: r.id },
											r.enabled
												? `Paused ${r.pattern}`
												: `Turned on ${r.pattern}`,
										)
									}
								/>
								<button
									type="button"
									className="ds-btn is-sm is-danger"
									disabled={locked}
									aria-label={`Delete rule ${r.pattern}`}
									onClick={() => void remove(r)}
								>
									Delete
								</button>
							</div>
						</div>
					))
				)}
			</div>
			<fieldset
				disabled={locked}
				className="m-0 grid min-w-0 gap-2 border-0 border-t border-solid border-[var(--ds-border)] p-0 pt-2"
			>
				<legend className="sr-only">New guardrail</legend>
				<div className="grid min-w-0 gap-2 sm:grid-cols-3">
					<input
						type="text"
						className={`${inputClass} font-mono`}
						aria-label="Guardrail pattern"
						placeholder="git push --force"
						autoCapitalize="none"
						spellCheck={false}
						value={pattern}
						onChange={(e) => setPattern(e.target.value)}
					/>
					<Select
						wrapClassName="w-full"
						aria-label="Guardrail match"
						value={match}
						options={MATCH_OPTIONS}
						onChange={(e) =>
							setMatch(
								MATCH_OPTIONS.find((o) => o.value === e.currentTarget.value)
									?.value ?? "prefix",
							)
						}
					/>
					<Select
						wrapClassName="w-full"
						aria-label="Guardrail action"
						value={action}
						options={ACTION_OPTIONS}
						onChange={(e) =>
							setAction(
								ACTION_OPTIONS.find((o) => o.value === e.currentTarget.value)
									?.value ?? "confirm",
							)
						}
					/>
				</div>
				<div className="flex min-w-0 flex-wrap items-center gap-2">
					<input
						type="text"
						className={`${inputClass} min-w-0 flex-1 basis-48`}
						aria-label="Guardrail reason"
						placeholder="Reason to show (optional)"
						value={reason}
						onChange={(e) => setReason(e.target.value)}
					/>
					<button
						type="button"
						className="ds-btn is-primary"
						disabled={locked || !pattern.trim()}
						onClick={() => {
							const rule = newRule({ pattern, match, action, reason });
							setPattern("");
							setReason("");
							change({ type: "add", rule }, `Added ${rule.pattern}`);
						}}
					>
						Add guardrail
					</button>
				</div>
			</fieldset>
		</div>
	);
}
