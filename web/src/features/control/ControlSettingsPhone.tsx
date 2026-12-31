import { useEffect, useState } from "react";
import { launchable } from "../../../../src/harness-catalog/catalog.ts";
import { ProveCancelled } from "../../api/client.ts";
import type { AgentControlPolicy, AgentProfile } from "../../api/types.ts";
import { observer, signal } from "../../base/signals.ts";
import {
	apiErrorText,
	confirmAction,
	EmptyState,
	ErrorState,
} from "../../ds/index.ts";
import { harnessName } from "../../ds/ui/agent-avatar.tsx";
import { showActions } from "../../lib/actions.ts";
import { back, navigate } from "../../lib/router.ts";
import { showToast } from "../../lib/store.ts";
import { GroupedList } from "../../mobile-ui/GroupedList.tsx";
import { LinkRow, NoteRow, ToggleRow } from "../../mobile-ui/rows.tsx";
import {
	GuardrailPage,
	GuardrailsGroup,
	NewGuardrailPage,
} from "../../settings/GuardrailsPhone.tsx";
import {
	ActionRow,
	ErrorRow,
	FieldRow,
	leaveLater,
	RadioRow,
	RowValue,
	SkeletonRows,
} from "../../settings/phone-kit.tsx";
import { controlApi } from "./api.ts";
import {
	draftPayload,
	emptyDraft,
	fromProfile,
	POLICIES,
	type ProfileDraft,
	ROW_FIELDS,
	SWITCH_FIELDS,
} from "./ControlSettings.tsx";

// One copy for the pages of the stack: the profile page saves, and the list
// under it shows the change.
const policy = signal<AgentControlPolicy | null>(null);
const policyFailed = signal(false);
const savingPolicy = signal(false);
const profiles = signal<AgentProfile[] | null>(null);
const profilesFailed = signal(false);

async function loadPolicy() {
	policyFailed.value = false;
	try {
		policy.value = (await controlApi.getControlPolicy()).policy;
	} catch {
		policy.value = null;
		policyFailed.value = true;
	}
}

async function loadProfiles() {
	profilesFailed.value = false;
	try {
		profiles.value = (await controlApi.listProfiles()).items;
	} catch {
		profiles.value = null;
		profilesFailed.value = true;
	}
}

// The phone has no Save button: a choice saves at once.
async function choosePolicy(next: AgentControlPolicy) {
	const saved = policy.peek();
	if (savingPolicy.peek() || saved === null || next === saved) return;
	savingPolicy.value = true;
	policy.value = next;
	try {
		policy.value = (await controlApi.setControlPolicy(next)).policy;
		showToast("Agent control policy updated");
	} catch (e) {
		policy.value = saved;
		if (!(e instanceof ProveCancelled))
			showToast(apiErrorText(e, "update the control policy"), "warn");
	} finally {
		savingPolicy.value = false;
	}
}

const openProfile = (id: string) =>
	navigate({ view: "settings", section: `control:profile:${id}` });

const Main = observer(function ControlMain() {
	const current = policy.value;
	const list = profiles.value;
	useEffect(() => {
		void loadPolicy();
		void loadProfiles();
	}, []);
	return (
		<>
			{policyFailed.value ? (
				<ErrorState what="load the control policy" onRetry={loadPolicy} />
			) : (
				<GroupedList
					title="When an agent controls another agent"
					label="Agent control policy"
					role="radiogroup"
					footer={
						POLICIES.find((p) => p.value === current)?.desc ??
						"Choose when an agent can start, fork, stop or archive other agents."
					}
				>
					{current === null ? (
						<SkeletonRows rows={3} />
					) : (
						POLICIES.map((opt) => (
							<RadioRow
								key={opt.value}
								title={opt.title}
								checked={current === opt.value}
								disabled={savingPolicy.value}
								onClick={() => void choosePolicy(opt.value)}
							/>
						))
					)}
				</GroupedList>
			)}
			<GuardrailsGroup />
			<GroupedList
				title="Agent profiles"
				footer="A profile saves the settings for a new agent: the harness, a worktree, tags and a setup command."
			>
				{profilesFailed.value ? (
					<ErrorRow what="load the profiles" onRetry={loadProfiles} />
				) : list === null ? (
					<SkeletonRows />
				) : list.length === 0 ? (
					<NoteRow>No saved profiles yet.</NoteRow>
				) : (
					list.map((p) => (
						<LinkRow
							key={p.id}
							title={p.name}
							after={
								p.harness ? (
									<RowValue>{harnessName(p.harness)}</RowValue>
								) : undefined
							}
							onClick={() => openProfile(p.id)}
						/>
					))
				)}
				<ActionRow
					title="New profile"
					disabled={list === null}
					onClick={() => openProfile("new")}
				/>
			</GroupedList>
		</>
	);
});

const HARNESSES = [
	{ value: "", label: "Default harness" },
	...launchable.map((h) => ({ value: h.id, label: harnessName(h.id) })),
];

const ProfilePage = observer(function ProfilePage({ id }: { id: string }) {
	const isNew = id === "new";
	const list = profiles.value;
	const saved = isNew ? undefined : list?.find((p) => p.id === id);
	const [draft, setDraft] = useState<ProfileDraft | null>(
		isNew ? emptyDraft() : saved ? fromProfile(saved) : null,
	);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	useEffect(() => {
		if (profiles.peek() === null) void loadProfiles();
	}, []);
	useEffect(() => {
		if (saved) setDraft((d) => d ?? fromProfile(saved));
	}, [saved]);

	if (!isNew && profilesFailed.value)
		return <ErrorState what="load the profiles" onRetry={loadProfiles} />;
	if (!isNew && list !== null && !saved && !busy)
		return (
			<EmptyState
				text="This profile was deleted."
				action={{ label: "Back to Agent control", onClick: () => back() }}
			/>
		);
	if (!draft)
		return (
			<GroupedList label="Loading the profile" role="status">
				<SkeletonRows rows={3} />
			</GroupedList>
		);
	const set = (patch: Partial<ProfileDraft>) =>
		setDraft({ ...draft, ...patch });

	const save = async () => {
		if (busy) return;
		if (!draft.name.trim()) {
			setError("Profile name is required.");
			return;
		}
		setBusy(true);
		setError(null);
		const leave = leaveLater();
		try {
			const { profile } = await controlApi.saveProfile(draftPayload(draft));
			const all = profiles.peek() ?? [];
			profiles.value = all.some((p) => p.id === profile.id)
				? all.map((p) => (p.id === profile.id ? profile : p))
				: [...all, profile];
			showToast(`Saved profile "${profile.name}"`);
			leave();
		} catch (e) {
			setError(apiErrorText(e, "save the profile"));
			setBusy(false);
		}
	};
	const remove = async (p: AgentProfile) => {
		const ok = await confirmAction({
			title: `Delete the profile “${p.name}”?`,
			body: "Sessions that already run keep their settings.",
			confirmLabel: "Delete profile",
			destructive: true,
		});
		if (!ok || busy) return;
		setBusy(true);
		setError(null);
		const leave = leaveLater();
		try {
			await controlApi.deleteProfile(p.id);
			profiles.value = (profiles.peek() ?? []).filter((x) => x.id !== p.id);
			showToast(`Deleted profile "${p.name}"`);
			leave();
		} catch (e) {
			setError(apiErrorText(e, "delete the profile"));
			setBusy(false);
		}
	};
	const harness =
		HARNESSES.find((h) => h.value === draft.harness)?.label ??
		harnessName(draft.harness);

	return (
		<>
			<GroupedList label="Profile">
				<FieldRow label="Profile name">
					<input
						type="text"
						className="ds-input"
						aria-label="Profile name"
						placeholder="e.g. Reviewer"
						maxLength={64}
						value={draft.name}
						onChange={(e) => set({ name: e.currentTarget.value })}
					/>
				</FieldRow>
				<LinkRow
					title="Harness"
					after={<RowValue>{harness}</RowValue>}
					onClick={() =>
						void showActions({
							header: "Harness",
							buttons: [
								...HARNESSES.map((h) => ({
									text: h.label,
									selected: h.value === draft.harness,
									handler: () => set({ harness: h.value }),
								})),
								{ text: "Cancel", role: "cancel" as const },
							],
						})
					}
				/>
				{ROW_FIELDS.map((f) => (
					<FieldRow key={f.key} label={f.label}>
						<input
							type="text"
							className="ds-input"
							aria-label={f.label}
							placeholder={f.placeholder}
							maxLength={f.maxLength}
							autoCapitalize="none"
							value={draft[f.key]}
							onChange={(e) => set({ [f.key]: e.currentTarget.value })}
						/>
					</FieldRow>
				))}
			</GroupedList>
			<GroupedList
				label="Worktree"
				footer="With a new worktree, each session with this profile works in its own copy of the repository. The .env files can be copied into it."
			>
				{SWITCH_FIELDS.map((f) => (
					<ToggleRow
						key={f.key}
						title={f.title}
						checked={draft[f.key]}
						onChange={(on) => set({ [f.key]: on })}
					/>
				))}
			</GroupedList>
			<GroupedList label="First message and setup">
				<FieldRow label="Prompt prefix (optional)">
					<textarea
						className="ds-input"
						rows={3}
						aria-label="Prompt prefix"
						placeholder="Instructions to put before the first message"
						value={draft.promptPrefix}
						onChange={(e) => set({ promptPrefix: e.currentTarget.value })}
					/>
				</FieldRow>
				<FieldRow label="Setup command (optional)">
					<input
						type="text"
						className="ds-input font-mono"
						aria-label="Setup command"
						placeholder="bun install --frozen-lockfile"
						autoCapitalize="none"
						autoCorrect="off"
						spellCheck={false}
						value={draft.setupCmd}
						onChange={(e) => set({ setupCmd: e.currentTarget.value })}
					/>
				</FieldRow>
			</GroupedList>
			<GroupedList label="Save">
				{error && <NoteRow alert>{error}</NoteRow>}
				<ActionRow
					title={busy ? "Saving…" : "Save profile"}
					disabled={busy}
					onClick={() => void save()}
				/>
				{saved && (
					<ActionRow
						danger
						title="Delete profile"
						label={`Delete profile ${saved.name}`}
						disabled={busy}
						onClick={() => void remove(saved)}
					/>
				)}
			</GroupedList>
		</>
	);
});

/** Phone Settings, Agent control: the page, or one profile or guardrail. */
export default function ControlSettingsPhone({ sub }: { sub?: string }) {
	const [kind, ...rest] = (sub ?? "").split(":");
	const id = rest.join(":");
	if (kind === "profile" && id) return <ProfilePage key={id} id={id} />;
	if (kind === "guardrail" && id === "new") return <NewGuardrailPage />;
	if (kind === "guardrail" && id) return <GuardrailPage key={id} id={id} />;
	return <Main />;
}
