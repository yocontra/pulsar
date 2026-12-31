import { useEffect, useState } from "react";
import type {
	CommandRule,
	CommandRuleAction,
	CommandRuleMatch,
} from "../api/types.ts";
import { observer } from "../base/signals.ts";
import { confirmAction, EmptyState, ErrorState } from "../ds/index.ts";
import { showActions } from "../lib/actions.ts";
import { back, navigate } from "../lib/router.ts";
import { GroupedList } from "../mobile-ui/GroupedList.tsx";
import { LinkRow, NoteRow, ToggleRow, ValueRow } from "../mobile-ui/rows.tsx";
import {
	guardrails,
	guardrailsFailed,
	loadGuardrails,
	saveGuardrails,
	saving,
} from "./data.ts";
import {
	ACTION_OPTIONS,
	changedRules,
	MATCH_OPTIONS,
	newRule,
	type RuleChange,
	ruleText,
	ruleWord,
} from "./guardrails.ts";
import {
	ActionRow,
	ErrorRow,
	FieldRow,
	leaveLater,
	RowValue,
	SkeletonRows,
} from "./phone-kit.tsx";

const change = (c: RuleChange, done: string) => {
	const next = changedRules(guardrails.peek(), c);
	return next ? saveGuardrails(next, done) : Promise.resolve(false);
};

const open = (sub: string) =>
	navigate({ view: "settings", section: `control:guardrail:${sub}` });

/** The guardrails group on the Agent control page. A rule opens its page. */
export const GuardrailsGroup = observer(function GuardrailsGroup() {
	const rules = guardrails.value;
	const failed = guardrailsFailed.value;
	useEffect(() => {
		void loadGuardrails();
	}, []);
	return (
		<div data-testid="guardrails-section">
			<GroupedList
				title="Command guardrails"
				footer="Block risky commands, or ask for your passkey before they run."
			>
				{failed ? (
					<ErrorRow what="load the guardrails" onRetry={loadGuardrails} />
				) : rules === null ? (
					<SkeletonRows />
				) : rules.length === 0 ? (
					<NoteRow>No guardrails yet.</NoteRow>
				) : (
					rules.map((r) => (
						<LinkRow
							key={r.id}
							title={<code>{r.pattern}</code>}
							label={`Guardrail ${r.pattern}, ${ruleWord(r)}`}
							after={<RowValue>{ruleWord(r)}</RowValue>}
							onClick={() => open(r.id)}
						/>
					))
				)}
				<ActionRow
					title="Add guardrail"
					disabled={rules === null}
					why={failed ? "The guardrails did not load." : undefined}
					onClick={() => open("new")}
				/>
			</GroupedList>
		</div>
	);
});

function pick<T extends string>(
	header: string,
	options: { value: T; label: string }[],
	current: T,
	set: (value: T) => void,
) {
	void showActions({
		header,
		buttons: [
			...options.map((o) => ({
				text: o.label,
				selected: o.value === current,
				handler: () => set(o.value),
			})),
			{ text: "Cancel", role: "cancel" as const },
		],
	});
}

/** The page of one rule: what it does, its switch, and Delete. */
export const GuardrailPage = observer(function GuardrailPage({
	id,
}: {
	id: string;
}) {
	const rules = guardrails.value;
	const failed = guardrailsFailed.value;
	const busy = saving.value;
	useEffect(() => {
		if (guardrails.peek() === null) void loadGuardrails();
	}, []);
	if (failed)
		return <ErrorState what="load the guardrails" onRetry={loadGuardrails} />;
	if (rules === null)
		return (
			<GroupedList label="Loading the guardrail" role="status">
				<SkeletonRows rows={3} />
			</GroupedList>
		);
	const r = rules.find((x) => x.id === id);
	if (!r)
		return (
			<EmptyState
				text="This guardrail was deleted."
				action={{ label: "Back to Agent control", onClick: () => back() }}
			/>
		);
	const remove = async (rule: CommandRule) => {
		const ok = await confirmAction({
			title: `Delete the guardrail for “${rule.pattern}”?`,
			body: "Agents can then run this command with no check from this rule.",
			confirmLabel: "Delete guardrail",
			destructive: true,
		});
		if (!ok) return;
		const leave = leaveLater();
		if (
			await change({ type: "delete", id: rule.id }, `Deleted ${rule.pattern}`)
		)
			leave();
	};
	return (
		<>
			<GroupedList label="Guardrail">
				<ValueRow title="Command" sub={<code>{r.pattern}</code>} />
				<ValueRow title="What it does" sub={ruleText(r)} />
				{r.reason && <ValueRow title="Reason shown" sub={r.reason} />}
			</GroupedList>
			<GroupedList
				label="State"
				footer={
					r.enabled
						? "Pulsar checks commands against this rule."
						: "Paused. Pulsar does not check commands against this rule."
				}
			>
				<ToggleRow
					title="On"
					checked={r.enabled}
					disabled={busy}
					onChange={() =>
						void change(
							{ type: "toggle", id: r.id },
							r.enabled ? `Paused ${r.pattern}` : `Turned on ${r.pattern}`,
						)
					}
				/>
			</GroupedList>
			<GroupedList label="Delete">
				<ActionRow
					danger
					title="Delete guardrail"
					label={`Delete rule ${r.pattern}`}
					disabled={busy}
					onClick={() => void remove(r)}
				/>
			</GroupedList>
		</>
	);
});

/** The form for a new rule. It goes back to the list when the rule is saved. */
export const NewGuardrailPage = observer(function NewGuardrailPage() {
	const [pattern, setPattern] = useState("");
	const [match, setMatch] = useState<CommandRuleMatch>("prefix");
	const [action, setAction] = useState<CommandRuleAction>("confirm");
	const [reason, setReason] = useState("");
	const failed = guardrailsFailed.value;
	const loaded = guardrails.value !== null;
	const locked = !loaded || saving.value;
	useEffect(() => {
		if (guardrails.peek() === null) void loadGuardrails();
	}, []);
	const label = <T extends string>(
		options: { value: T; label: string }[],
		value: T,
	) => options.find((o) => o.value === value)?.label ?? "";
	const add = async () => {
		const rule = newRule({ pattern, match, action, reason });
		const leave = leaveLater();
		if (await change({ type: "add", rule }, `Added ${rule.pattern}`)) leave();
	};
	return (
		<>
			{failed && (
				<ErrorState what="load the guardrails" onRetry={loadGuardrails} />
			)}
			<GroupedList
				label="New guardrail"
				footer="Pulsar checks each command an agent wants to run against this text."
			>
				<FieldRow label="Command">
					<input
						type="text"
						className="ds-input font-mono"
						aria-label="Guardrail pattern"
						placeholder="git push --force"
						autoCapitalize="none"
						autoCorrect="off"
						spellCheck={false}
						disabled={locked}
						value={pattern}
						onChange={(e) => setPattern(e.target.value)}
					/>
				</FieldRow>
				<LinkRow
					title="Match"
					label={`Guardrail match: ${label(MATCH_OPTIONS, match)}`}
					after={<RowValue>{label(MATCH_OPTIONS, match)}</RowValue>}
					disabled={locked}
					onClick={() => pick("Match", MATCH_OPTIONS, match, setMatch)}
				/>
				<LinkRow
					title="Action"
					label={`Guardrail action: ${label(ACTION_OPTIONS, action)}`}
					after={<RowValue>{label(ACTION_OPTIONS, action)}</RowValue>}
					disabled={locked}
					onClick={() => pick("Action", ACTION_OPTIONS, action, setAction)}
				/>
				<FieldRow label="Reason to show (optional)">
					<input
						type="text"
						className="ds-input"
						aria-label="Guardrail reason"
						disabled={locked}
						value={reason}
						onChange={(e) => setReason(e.target.value)}
					/>
				</FieldRow>
			</GroupedList>
			<GroupedList label="Save">
				<ActionRow
					title="Add guardrail"
					disabled={locked || !pattern.trim()}
					onClick={() => void add()}
				/>
			</GroupedList>
		</>
	);
});
