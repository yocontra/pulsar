import { PlusIcon, SquarePenIcon, XIcon } from "lucide-react";
import { useCallback, useEffect, useId, useState } from "react";
import { launchable } from "../../../../src/harness-catalog/catalog.ts";
import { ProveCancelled } from "../../api/client.ts";
import type { AgentControlPolicy, AgentProfile } from "../../api/types.ts";
import { harnessName } from "../../components/ui/agent-avatar.tsx";
import { ContentSkeleton } from "../../components/ui/ContentSkeleton.tsx";
import { Btn } from "../../components/ui/kit.tsx";
import {
	apiErrorText,
	confirmAction,
	DisabledReason,
	ErrorState,
	SectionHeader,
	Select,
	SkeletonGroup,
	SkeletonText,
} from "../../ds/index.ts";
import { observer } from "../../lib/signals.ts";
import { showToast } from "../../lib/store.ts";
import {
	guardrails,
	guardrailsFailed,
	loadGuardrails,
	saveGuardrails,
	saving,
} from "../../settings/data.ts";
import { GuardrailsCard } from "../../settings/GuardrailsCard.tsx";
import { controlApi } from "./api.ts";
import {
	CTRL_CMD,
	CTRL_EMPTY,
	CTRL_FIELD_ROW,
	CTRL_PROFILE_CARD,
	SwitchRow,
} from "./shared.tsx";

export const POLICIES: {
	value: AgentControlPolicy;
	title: string;
	desc: string;
}[] = [
	{
		value: "confirm",
		title: "Ask me first",
		desc: "Ask you in the Inbox before an agent controls another agent.",
	},
	{
		value: "auto-owned",
		title: "Allow their own agents",
		desc: "Agents can start sessions and control the agents they started. A restore, or control of any other session, needs your approval.",
	},
	{
		value: "deny",
		title: "Block",
		desc: "Block all agent-to-agent control.",
	},
];

export interface ProfileDraft {
	id?: string;
	name: string;
	harness: string;
	worktree: boolean;
	copyEnv: boolean;
	effort: string;
	tags: string;
	promptPrefix: string;
	setupCmd: string;
}

export const emptyDraft = (): ProfileDraft => ({
	name: "",
	harness: "",
	worktree: false,
	copyEnv: true,
	effort: "",
	tags: "",
	promptPrefix: "",
	setupCmd: "",
});

export const fromProfile = (p: AgentProfile): ProfileDraft => ({
	id: p.id,
	name: p.name,
	harness: p.harness ?? "",
	worktree: p.worktree,
	copyEnv: p.copyEnv,
	effort: p.effort ?? "",
	tags: p.tags.join(", "),
	promptPrefix: p.promptPrefix ?? "",
	setupCmd: p.setupCmd ?? "",
});

/** The profile to save from the form. */
export const draftPayload = (d: ProfileDraft) => ({
	...(d.id ? { id: d.id } : {}),
	name: d.name.trim(),
	harness: d.harness.trim() || null,
	worktree: d.worktree,
	copyEnv: d.copyEnv,
	effort: d.effort.trim() || null,
	tags: d.tags
		.split(",")
		.map((t) => t.trim())
		.filter(Boolean),
	promptPrefix: d.promptPrefix.trim() || null,
	setupCmd: d.setupCmd.trim() || null,
});

function TextField({
	label,
	value,
	onChange,
	placeholder,
	maxLength,
	required,
	mono,
}: {
	label: string;
	value: string;
	onChange: (value: string) => void;
	placeholder?: string;
	maxLength?: number;
	required?: boolean;
	mono?: boolean;
}) {
	return (
		<label className="ds-field">
			{label}
			<input
				type="text"
				className={
					mono
						? "ds-input font-mono text-[length:var(--ds-text-code)]"
						: "ds-input"
				}
				value={value}
				onChange={(e) => onChange(e.currentTarget.value)}
				placeholder={placeholder}
				maxLength={maxLength}
				required={required}
				autoCapitalize={mono ? "none" : undefined}
				spellCheck={mono ? false : undefined}
			/>
		</label>
	);
}

export const ROW_FIELDS: Array<{
	key: "effort" | "tags";
	label: string;
	placeholder: string;
	maxLength: number;
}> = [
	{
		key: "effort",
		label: "Reasoning effort",
		placeholder: "low, medium, high",
		maxLength: 32,
	},
	{
		key: "tags",
		label: "Tags (separate with commas)",
		placeholder: "role:reviewer, focus:tests",
		maxLength: 200,
	},
];

export const SWITCH_FIELDS: Array<{
	key: "worktree" | "copyEnv";
	title: string;
	sub: string;
}> = [
	{
		key: "worktree",
		title: "New worktree",
		sub: "Give each session with this profile its own git worktree.",
	},
	{
		key: "copyEnv",
		title: "Copy .env files",
		sub: "Copy the .env files into the new worktree.",
	},
];

export const ControlSettings = observer(function ControlSettings() {
	const harnessId = useId();
	const [policy, setPolicy] = useState<AgentControlPolicy | null>(null);
	const [draftPolicy, setDraftPolicy] =
		useState<AgentControlPolicy>("auto-owned");
	const [savingPolicy, setSavingPolicy] = useState(false);
	const [policyError, setPolicyError] = useState<string | null>(null);

	const [profiles, setProfiles] = useState<AgentProfile[] | null>(null);
	const [profilesError, setProfilesError] = useState<string | null>(null);
	const [editing, setEditing] = useState<ProfileDraft | null>(null);
	const [savingProfile, setSavingProfile] = useState(false);
	const [formError, setFormError] = useState<string | null>(null);
	const [deletingId, setDeletingId] = useState<string | null>(null);

	const loadPolicy = useCallback((signal?: AbortSignal) => {
		setPolicyError(null);
		return controlApi
			.getControlPolicy(signal)
			.then((res) => {
				if (signal?.aborted) return;
				setPolicy(res.policy);
				setDraftPolicy(res.policy);
			})
			.catch((e) => {
				if (!signal?.aborted)
					setPolicyError(apiErrorText(e, "load the control policy"));
			});
	}, []);
	const loadProfiles = useCallback((signal?: AbortSignal) => {
		setProfilesError(null);
		return controlApi
			.listProfiles(signal)
			.then((res) => {
				if (!signal?.aborted) setProfiles(res.items);
			})
			.catch((e) => {
				if (!signal?.aborted)
					setProfilesError(apiErrorText(e, "load the profiles"));
			});
	}, []);

	useEffect(() => {
		const ac = new AbortController();
		void loadPolicy(ac.signal);
		void loadProfiles(ac.signal);
		void loadGuardrails();
		return () => ac.abort();
	}, [loadPolicy, loadProfiles]);

	async function savePolicy(next: AgentControlPolicy) {
		if (savingPolicy || policy === null || next === policy) return;
		setSavingPolicy(true);
		setPolicyError(null);
		try {
			const res = await controlApi.setControlPolicy(next);
			setPolicy(res.policy);
			setDraftPolicy(res.policy);
			showToast("Agent control policy updated");
		} catch (e) {
			if (e instanceof ProveCancelled) return;
			setPolicyError(apiErrorText(e, "update the control policy"));
		} finally {
			setSavingPolicy(false);
		}
	}

	async function saveProfile(e: React.FormEvent) {
		e.preventDefault();
		if (!editing || savingProfile) return;
		const name = editing.name.trim();
		if (!name) {
			setFormError("Profile name is required.");
			return;
		}
		setSavingProfile(true);
		setFormError(null);
		try {
			const res = await controlApi.saveProfile(draftPayload(editing));
			setProfiles((prev) => {
				const list = prev ?? [];
				const idx = list.findIndex((p) => p.id === res.profile.id);
				if (idx >= 0) {
					const next = [...list];
					next[idx] = res.profile;
					return next;
				}
				return [...list, res.profile];
			});
			setEditing(null);
			showToast(`Saved profile "${res.profile.name}"`);
		} catch (err) {
			setFormError(apiErrorText(err, "save the profile"));
		} finally {
			setSavingProfile(false);
		}
	}

	async function deleteProfile(p: AgentProfile) {
		if (deletingId) return;
		const ok = await confirmAction({
			title: `Delete the profile “${p.name}”?`,
			body: "Sessions that already run keep their settings.",
			confirmLabel: "Delete profile",
			destructive: true,
		});
		if (!ok) return;
		setDeletingId(p.id);
		setProfilesError(null);
		try {
			await controlApi.deleteProfile(p.id);
			setProfiles((prev) => (prev ?? []).filter((x) => x.id !== p.id));
			if (editing?.id === p.id) setEditing(null);
			showToast(`Deleted profile "${p.name}"`);
		} catch (err) {
			setProfilesError(apiErrorText(err, "delete the profile"));
		} finally {
			setDeletingId(null);
		}
	}

	const policyFailed = policy === null && policyError !== null;
	return (
		<div className="ds-stack min-w-0 gap-4">
			<div className="ds-stack min-w-0 gap-3">
				<div className="min-w-0">
					<SectionHeader
						as="h4"
						title="Agent control policy"
						className="!mt-0 !mb-1"
					/>
					<p className="ds-muted m-0">
						Choose when an agent can start, fork, stop or archive other agents.
					</p>
				</div>
				{policyFailed ? (
					<ErrorState
						inline
						what="load the control policy"
						onRetry={() => loadPolicy()}
					/>
				) : (
					policyError && (
						<p className="ds-alert" role="alert">
							{policyError}
						</p>
					)
				)}
				{policy === null && !policyFailed && (
					<SkeletonGroup
						label="Loading the control policy"
						className="ds-stack gap-2"
					>
						{POLICIES.map((opt) => (
							<div
								key={opt.value}
								className="ds-stack min-h-[44px] gap-1 rounded-[var(--ds-radius-lg)] border border-border p-3"
							>
								<SkeletonText w={3} />
								<SkeletonText w={8} />
							</div>
						))}
					</SkeletonGroup>
				)}
				{policy !== null && (
					<div
						className="ds-stack gap-2"
						role="radiogroup"
						aria-label="Agent control policy"
					>
						{POLICIES.map((opt) => {
							const selected = draftPolicy === opt.value;
							return (
								<label
									key={opt.value}
									className={`flex min-w-0 items-start gap-3 p-3 rounded-[var(--ds-radius-lg)] border cursor-pointer text-left min-h-[44px] focus-visible:outline-none focus-visible:shadow-[var(--ds-focus-ring)] ${
										selected
											? "border-primary bg-[var(--ds-primary-soft)]"
											: "border-border bg-card hover:bg-accent"
									}`}
								>
									<input
										type="radio"
										className="mt-[3px] accent-primary flex-none"
										name="control-policy"
										value={opt.value}
										checked={selected}
										disabled={savingPolicy}
										onChange={() => setDraftPolicy(opt.value)}
									/>
									<span className="ds-stack min-w-0 gap-0.5 [overflow-wrap:anywhere]">
										<span className="font-semibold text-[var(--ds-text)]">
											{opt.title}
										</span>
										<span className="text-[length:var(--ds-text-secondary)] text-[var(--ds-text-2)]">
											{opt.desc}
										</span>
									</span>
								</label>
							);
						})}
					</div>
				)}
				{policy !== null && (
					<div className="ds-row justify-end flex-wrap pt-1">
						<DisabledReason
							reason={
								draftPolicy === policy &&
								!savingPolicy &&
								"Choose a different option to change the policy."
							}
						>
							{(describedBy) => (
								<button
									type="button"
									className="ds-btn is-primary"
									disabled={savingPolicy || draftPolicy === policy}
									aria-describedby={describedBy}
									onClick={() => void savePolicy(draftPolicy)}
								>
									{savingPolicy ? "Saving…" : "Save policy"}
								</button>
							)}
						</DisabledReason>
					</div>
				)}
			</div>

			{/* A safety rule, so it sits with the control policy. */}
			<GuardrailsCard
				rules={guardrails.value}
				failed={guardrailsFailed.value}
				busy={saving.value}
				className="d-card d-set-card p-3.5 grid min-w-0 gap-3"
				inputClass="ds-input"
				onRetry={() => loadGuardrails()}
				onSave={saveGuardrails}
			/>

			<div className="ds-stack min-w-0 gap-3">
				<div className="min-w-0">
					<SectionHeader
						as="h4"
						title="Agent profiles"
						className="!mt-0 !mb-1"
						actions={
							!editing && (
								<Btn
									cls="ds-btn is-sm"
									onClick={() => {
										setFormError(null);
										setEditing(emptyDraft());
									}}
								>
									<PlusIcon className="size-3.5" aria-hidden="true" />
									New profile
								</Btn>
							)
						}
					/>
					<p className="ds-muted m-0">
						A profile saves the settings for a new agent: the harness, a
						worktree, tags and a setup command.
					</p>
				</div>

				{profilesError &&
					(profiles === null ? (
						<ErrorState
							inline
							what="load the profiles"
							onRetry={() => loadProfiles()}
						/>
					) : (
						<p className="ds-alert" role="alert">
							{profilesError}
						</p>
					))}

				{editing && (
					<form
						className={`${CTRL_PROFILE_CARD} ds-stack gap-3`}
						onSubmit={(e) => void saveProfile(e)}
					>
						<div className={CTRL_FIELD_ROW}>
							<TextField
								label="Profile name"
								value={editing.name}
								onChange={(name) => setEditing({ ...editing, name })}
								placeholder="e.g. Reviewer"
								maxLength={64}
								required
							/>
							<label className="ds-field" htmlFor={harnessId}>
								Harness
								<Select
									id={harnessId}
									wrapClassName="w-full"
									value={editing.harness}
									onChange={(e) =>
										setEditing({ ...editing, harness: e.currentTarget.value })
									}
									options={[
										{ value: "", label: "Default harness" },
										...launchable.map((h) => ({
											value: h.id,
											label: harnessName(h.id),
										})),
									]}
								/>
							</label>
						</div>
						<div className={CTRL_FIELD_ROW}>
							{ROW_FIELDS.map((f) => (
								<TextField
									key={f.key}
									label={f.label}
									value={editing[f.key]}
									onChange={(val) => setEditing({ ...editing, [f.key]: val })}
									placeholder={f.placeholder}
									maxLength={f.maxLength}
								/>
							))}
						</div>
						{SWITCH_FIELDS.map((f) => (
							<SwitchRow
								key={f.key}
								title={f.title}
								sub={f.sub}
								checked={editing[f.key]}
								onChange={(val) => setEditing({ ...editing, [f.key]: val })}
							/>
						))}
						<label className="ds-field">
							Prompt prefix (optional)
							<textarea
								className="ds-input min-h-[76px] resize-y"
								value={editing.promptPrefix}
								onChange={(e) =>
									setEditing({
										...editing,
										promptPrefix: e.currentTarget.value,
									})
								}
								placeholder="Instructions to put before the first message"
							/>
						</label>
						<TextField
							label="Setup command (optional)"
							value={editing.setupCmd}
							onChange={(setupCmd) => setEditing({ ...editing, setupCmd })}
							placeholder="bun install --frozen-lockfile"
							mono
						/>
						{formError && (
							<p className="ds-alert" role="alert">
								{formError}
							</p>
						)}
						<div className="ds-row justify-end flex-wrap pt-1">
							<Btn
								cls="ds-btn"
								disabled={savingProfile}
								onClick={() => {
									setEditing(null);
									setFormError(null);
								}}
							>
								Cancel
							</Btn>
							<button
								type="submit"
								className="ds-btn is-primary"
								disabled={savingProfile}
							>
								{savingProfile ? "Saving…" : "Save profile"}
							</button>
						</div>
					</form>
				)}

				{profiles === null && profilesError ? null : profiles === null ? (
					<ContentSkeleton
						label="Loading profiles"
						rowClass={CTRL_PROFILE_CARD}
					/>
				) : profiles.length === 0 && !editing ? (
					<p className={CTRL_EMPTY}>No saved profiles yet.</p>
				) : (
					profiles.map((p) => (
						<div key={p.id} className={CTRL_PROFILE_CARD}>
							<div className="flex min-w-0 flex-wrap items-start justify-between gap-3">
								<div className="ds-stack min-w-0 flex-1 basis-48 gap-3">
									<div className="font-semibold text-[var(--ds-text)] [overflow-wrap:anywhere]">
										{p.name}
									</div>
									<div className="flex flex-wrap gap-1.5 mt-0.5">
										{p.harness && (
											<span className="ds-pill">{harnessName(p.harness)}</span>
										)}
										<span className="ds-pill">
											{p.worktree ? "New worktree" : "Current folder"}
										</span>
										{p.worktree && (
											<span className="ds-pill">
												{p.copyEnv ? "Copy .env" : "No .env"}
											</span>
										)}
										{p.effort && (
											<span className="ds-pill">Effort: {p.effort}</span>
										)}
										{p.tags.map((t) => (
											<span
												key={t}
												className="ds-pill max-w-full !whitespace-normal [overflow-wrap:anywhere]"
											>
												{t}
											</span>
										))}
									</div>
									{p.setupCmd && (
										<pre className={CTRL_CMD}>
											<code>{p.setupCmd}</code>
										</pre>
									)}
									{p.promptPrefix && (
										<p className="ds-muted m-0 [overflow-wrap:anywhere]">
											{p.promptPrefix}
										</p>
									)}
								</div>
								<div className="ds-row justify-end flex-wrap pt-1">
									<Btn
										cls="ds-btn is-sm"
										aria-label={`Edit profile ${p.name}`}
										onClick={() => {
											setFormError(null);
											setEditing(fromProfile(p));
										}}
									>
										<SquarePenIcon className="size-3.5" aria-hidden="true" />
										Edit
									</Btn>
									<Btn
										cls="ds-btn is-sm is-danger"
										aria-label={`Delete profile ${p.name}`}
										disabled={deletingId === p.id}
										onClick={() => void deleteProfile(p)}
									>
										<XIcon className="size-3.5" aria-hidden="true" />
										{deletingId === p.id ? "Deleting…" : "Delete"}
									</Btn>
								</div>
							</div>
						</div>
					))
				)}
			</div>
		</div>
	);
});
