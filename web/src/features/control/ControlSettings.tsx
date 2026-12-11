import { Loader2Icon, PlusIcon, SquarePenIcon, XIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { launchable } from "../../../../src/harnesses/catalog.ts";
import { errorText, ProveCancelled } from "../../api/client.ts";
import type { AgentControlPolicy, AgentProfile } from "../../api/types.ts";
import { showToast } from "../../lib/store.ts";
import { controlApi } from "./api.ts";
import {
	CTRL_CMD,
	CTRL_FIELD_ROW,
	CTRL_PROFILE_CARD,
	CTRL_TOP,
	SwitchRow,
} from "./shared.tsx";

const POLICIES: {
	value: AgentControlPolicy;
	title: string;
	desc: string;
}[] = [
	{
		value: "confirm",
		title: "Confirm",
		desc: "Confirm — ask you in Needs You before agent control acts",
	},
	{
		value: "auto-owned",
		title: "Auto-owned",
		desc: "Auto-owned — agents control descendants automatically",
	},
	{
		value: "deny",
		title: "Deny",
		desc: "Deny — block agent-to-agent control calls",
	},
];

interface ProfileDraft {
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

const emptyDraft = (): ProfileDraft => ({
	name: "",
	harness: "",
	worktree: false,
	copyEnv: true,
	effort: "",
	tags: "",
	promptPrefix: "",
	setupCmd: "",
});

const fromProfile = (p: AgentProfile): ProfileDraft => ({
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

const ROW_FIELDS: Array<{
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
		label: "Tags (comma-separated)",
		placeholder: "role:reviewer, focus:tests",
		maxLength: 200,
	},
];

const SWITCH_FIELDS: Array<{
	key: "worktree" | "copyEnv";
	title: string;
	sub: string;
}> = [
	{
		key: "worktree",
		title: "New worktree",
		sub: "Isolate sessions using this profile in a fresh git worktree",
	},
	{
		key: "copyEnv",
		title: "Copy .env files",
		sub: "Copy detected .env* files when creating a worktree",
	},
];

export function ControlSettings({ mobile = false }: { mobile?: boolean }) {
	const [policy, setPolicy] = useState<AgentControlPolicy | null>(null);
	const [draftPolicy, setDraftPolicy] = useState<AgentControlPolicy>("confirm");
	const [savingPolicy, setSavingPolicy] = useState(false);
	const [policyError, setPolicyError] = useState<string | null>(null);

	const [profiles, setProfiles] = useState<AgentProfile[] | null>(null);
	const [profilesError, setProfilesError] = useState<string | null>(null);
	const [editing, setEditing] = useState<ProfileDraft | null>(null);
	const [savingProfile, setSavingProfile] = useState(false);
	const [formError, setFormError] = useState<string | null>(null);
	const [deletingId, setDeletingId] = useState<string | null>(null);

	useEffect(() => {
		const ac = new AbortController();
		controlApi
			.getControlPolicy(ac.signal)
			.then((res) => {
				if (ac.signal.aborted) return;
				setPolicy(res.policy);
				setDraftPolicy(res.policy);
			})
			.catch((e) => {
				if (!ac.signal.aborted)
					setPolicyError(errorText(e, "Could not load control policy."));
			});
		controlApi
			.listProfiles(ac.signal)
			.then((res) => {
				if (!ac.signal.aborted) setProfiles(res.items);
			})
			.catch((e) => {
				if (!ac.signal.aborted)
					setProfilesError(errorText(e, "Could not load profiles."));
			});
		return () => ac.abort();
	}, []);

	async function savePolicy() {
		if (savingPolicy) return;
		setSavingPolicy(true);
		setPolicyError(null);
		try {
			const res = await controlApi.setControlPolicy(draftPolicy);
			setPolicy(res.policy);
			setDraftPolicy(res.policy);
			showToast("Agent control policy updated");
		} catch (e) {
			if (e instanceof ProveCancelled) return;
			setPolicyError(errorText(e, "Could not update control policy."));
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
			const tags = editing.tags
				.split(",")
				.map((t) => t.trim())
				.filter(Boolean);
			const res = await controlApi.saveProfile({
				...(editing.id ? { id: editing.id } : {}),
				name,
				harness: editing.harness.trim() || null,
				worktree: editing.worktree,
				copyEnv: editing.copyEnv,
				effort: editing.effort.trim() || null,
				tags,
				promptPrefix: editing.promptPrefix.trim() || null,
				setupCmd: editing.setupCmd.trim() || null,
			});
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
			setFormError(errorText(err, "Could not save profile."));
		} finally {
			setSavingProfile(false);
		}
	}

	async function deleteProfile(p: AgentProfile) {
		if (deletingId) return;
		setDeletingId(p.id);
		setProfilesError(null);
		try {
			await controlApi.deleteProfile(p.id);
			setProfiles((prev) => (prev ?? []).filter((x) => x.id !== p.id));
			if (editing?.id === p.id) setEditing(null);
			showToast(`Deleted profile "${p.name}"`);
		} catch (err) {
			setProfilesError(errorText(err, "Could not delete profile."));
		} finally {
			setDeletingId(null);
		}
	}

	return (
		<div className={`ds-stack gap-4${mobile ? " ctrl-mobile" : ""}`}>
			<div className="ds-stack gap-3">
				<div className={CTRL_TOP}>
					<div>
						<div className="font-medium text-[var(--ds-text-2)]">
							Agent control policy
						</div>
						<p className="ds-muted m-0">
							Controls when agents can spawn, fork, stop, or archive other
							agents via <code>manage_agent</code>.
						</p>
					</div>
				</div>
				{policyError && (
					<p className="ds-alert" role="alert">
						{policyError}
					</p>
				)}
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
								className={`flex items-start gap-3 p-3 rounded-[var(--ds-radius-lg)] border cursor-pointer text-left min-h-[44px] focus-visible:outline-none focus-visible:shadow-[var(--ds-focus-ring)] ${
									selected
										? "border-primary bg-[var(--ds-primary-soft)]"
										: "border-border bg-card hover:bg-accent"
								}`}
							>
								<input
									type="radio"
									className="mt-[3px] accent-primary flex-none"
									name={mobile ? "control-policy-mobile" : "control-policy"}
									value={opt.value}
									checked={selected}
									disabled={policy === null || savingPolicy}
									onChange={() => setDraftPolicy(opt.value)}
								/>
								<span className="ds-stack gap-0.5">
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
				<div className="ds-row justify-end flex-wrap pt-1">
					<button
						type="button"
						className="ds-btn is-primary"
						disabled={policy === null || savingPolicy || draftPolicy === policy}
						onClick={() => void savePolicy()}
					>
						{savingPolicy ? (
							<>
								<Loader2Icon
									className="size-3.5 animate-spin"
									aria-hidden="true"
								/>
								Saving…
							</>
						) : (
							"Save policy"
						)}
					</button>
				</div>
			</div>

			<div className="ds-stack gap-3">
				<div className={CTRL_TOP}>
					<div>
						<div className="font-medium text-[var(--ds-text-2)]">
							Agent profiles
						</div>
						<p className="ds-muted m-0">
							Reusable launch presets for harness, worktree, tags, and setup.
						</p>
					</div>
					{!editing && (
						<button
							type="button"
							className="ds-btn is-sm"
							onClick={() => {
								setFormError(null);
								setEditing(emptyDraft());
							}}
						>
							<PlusIcon className="size-3.5" aria-hidden="true" />
							New profile
						</button>
					)}
				</div>

				{profilesError && (
					<p className="ds-alert" role="alert">
						{profilesError}
					</p>
				)}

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
							<label className="ds-field">
								Harness
								<select
									className="ds-input"
									value={editing.harness}
									onChange={(e) =>
										setEditing({ ...editing, harness: e.currentTarget.value })
									}
								>
									<option value="">Default harness</option>
									{launchable.map((h) => (
										<option key={h.id} value={h.id}>
											{h.label}
										</option>
									))}
								</select>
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
								placeholder="Prepended instructions for every launch with this profile"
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
							<button
								type="button"
								className="ds-btn"
								disabled={savingProfile}
								onClick={() => {
									setEditing(null);
									setFormError(null);
								}}
							>
								Cancel
							</button>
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

				{profiles === null ? (
					<p className="ds-muted m-0" role="status">
						Loading profiles…
					</p>
				) : profiles.length === 0 && !editing ? (
					<p className="ds-empty m-0 border border-dashed border-[var(--ds-border-strong)] rounded-xl">
						No saved profiles yet.
					</p>
				) : (
					profiles.map((p) => (
						<div key={p.id} className={CTRL_PROFILE_CARD}>
							<div className="flex items-start justify-between gap-3">
								<div className="ds-stack gap-3">
									<div className="font-semibold text-[var(--ds-text)]">
										{p.name}
									</div>
									<div className="flex flex-wrap gap-1.5 mt-0.5">
										{p.harness && <span className="ds-pill">{p.harness}</span>}
										<span className="ds-pill">
											{p.worktree ? "Worktree" : "Current"}
										</span>
										{p.worktree && (
											<span className="ds-pill">
												{p.copyEnv ? "Copy .env" : "No .env"}
											</span>
										)}
										{p.effort && (
											<span className="ds-pill">effort: {p.effort}</span>
										)}
										{p.tags.map((t) => (
											<span key={t} className="ds-pill">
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
										<p className="ds-muted m-0">{p.promptPrefix}</p>
									)}
								</div>
								<div className="ds-row justify-end flex-wrap pt-1">
									<button
										type="button"
										className="ds-btn is-sm"
										aria-label={`Edit profile ${p.name}`}
										onClick={() => {
											setFormError(null);
											setEditing(fromProfile(p));
										}}
									>
										<SquarePenIcon className="size-3.5" aria-hidden="true" />
										Edit
									</button>
									<button
										type="button"
										className="ds-btn is-sm is-danger"
										aria-label={`Delete profile ${p.name}`}
										disabled={deletingId === p.id}
										onClick={() => void deleteProfile(p)}
									>
										<XIcon className="size-3.5" aria-hidden="true" />
										{deletingId === p.id ? "Deleting…" : "Delete"}
									</button>
								</div>
							</div>
						</div>
					))
				)}
			</div>
		</div>
	);
}
