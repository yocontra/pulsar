import { Loader2Icon, PlusIcon, SquarePenIcon, XIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { launchable } from "../../../../src/harnesses/catalog.ts";
import { errorText, ProveCancelled } from "../../api/client.ts";
import type { AgentControlPolicy, AgentProfile } from "../../api/types.ts";
import { showToast } from "../../lib/store.ts";
import { controlApi } from "./api.ts";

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
		<div className={`ctrl-settings${mobile ? " ctrl-mobile" : ""}`}>
			<div className="ctrl-body">
				<div className="ctrl-profile-head">
					<div>
						<div className="ctrl-label">Agent control policy</div>
						<p className="ctrl-muted">
							Controls when agents can spawn, fork, stop, or archive other
							agents via <code>manage_agent</code>.
						</p>
					</div>
				</div>
				{policyError && (
					<p className="ctrl-alert" role="alert">
						{policyError}
					</p>
				)}
				<div
					className="ctrl-policy-list"
					role="radiogroup"
					aria-label="Agent control policy"
				>
					{POLICIES.map((opt) => {
						const selected = draftPolicy === opt.value;
						return (
							<label
								key={opt.value}
								className={`ctrl-radio-card${selected ? " is-selected" : ""}`}
							>
								<input
									type="radio"
									name={mobile ? "control-policy-mobile" : "control-policy"}
									value={opt.value}
									checked={selected}
									disabled={policy === null || savingPolicy}
									onChange={() => setDraftPolicy(opt.value)}
								/>
								<span className="ctrl-radio-text">
									<span className="ctrl-radio-title">{opt.title}</span>
									<span className="ctrl-radio-desc">{opt.desc}</span>
								</span>
							</label>
						);
					})}
				</div>
				<div className="ctrl-actions">
					<button
						type="button"
						className="ctrl-btn is-primary"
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

			<div className="ctrl-body">
				<div className="ctrl-profile-head">
					<div>
						<div className="ctrl-label">Agent profiles</div>
						<p className="ctrl-muted">
							Reusable launch presets for harness, worktree, tags, and setup.
						</p>
					</div>
					{!editing && (
						<button
							type="button"
							className="ctrl-btn is-sm"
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
					<p className="ctrl-alert" role="alert">
						{profilesError}
					</p>
				)}

				{editing && (
					<form
						className="ctrl-profile-card ctrl-form"
						onSubmit={(e) => void saveProfile(e)}
					>
						<div className="ctrl-field-row">
							<label className="ctrl-field">
								<span className="ctrl-label">Profile name</span>
								<input
									type="text"
									className="ctrl-input"
									value={editing.name}
									onChange={(e) =>
										setEditing({ ...editing, name: e.currentTarget.value })
									}
									placeholder="e.g. Reviewer"
									maxLength={64}
									required
								/>
							</label>
							<label className="ctrl-field">
								<span className="ctrl-label">Harness</span>
								<select
									className="ctrl-select"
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
						<div className="ctrl-field-row">
							<label className="ctrl-field">
								<span className="ctrl-label">Reasoning effort</span>
								<input
									type="text"
									className="ctrl-input"
									value={editing.effort}
									onChange={(e) =>
										setEditing({ ...editing, effort: e.currentTarget.value })
									}
									placeholder="low, medium, high"
									maxLength={32}
								/>
							</label>
							<label className="ctrl-field">
								<span className="ctrl-label">Tags (comma-separated)</span>
								<input
									type="text"
									className="ctrl-input"
									value={editing.tags}
									onChange={(e) =>
										setEditing({ ...editing, tags: e.currentTarget.value })
									}
									placeholder="role:reviewer, focus:tests"
									maxLength={200}
								/>
							</label>
						</div>
						<label className="ctrl-toggle-row">
							<span className="ctrl-toggle-text">
								<span className="ctrl-toggle-title">New worktree</span>
								<span className="ctrl-toggle-sub">
									Isolate sessions using this profile in a fresh git worktree
								</span>
							</span>
							<input
								type="checkbox"
								role="switch"
								aria-checked={editing.worktree}
								className="d-switch"
								checked={editing.worktree}
								onChange={(e) =>
									setEditing({ ...editing, worktree: e.currentTarget.checked })
								}
							/>
						</label>
						<label className="ctrl-toggle-row">
							<span className="ctrl-toggle-text">
								<span className="ctrl-toggle-title">Copy .env files</span>
								<span className="ctrl-toggle-sub">
									Copy detected .env* files when creating a worktree
								</span>
							</span>
							<input
								type="checkbox"
								role="switch"
								aria-checked={editing.copyEnv}
								className="d-switch"
								checked={editing.copyEnv}
								onChange={(e) =>
									setEditing({ ...editing, copyEnv: e.currentTarget.checked })
								}
							/>
						</label>
						<label className="ctrl-field">
							<span className="ctrl-label">Prompt prefix (optional)</span>
							<textarea
								className="ctrl-textarea"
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
						<label className="ctrl-field">
							<span className="ctrl-label">Setup command (optional)</span>
							<input
								type="text"
								className="ctrl-input is-mono"
								value={editing.setupCmd}
								onChange={(e) =>
									setEditing({ ...editing, setupCmd: e.currentTarget.value })
								}
								placeholder="bun install --frozen-lockfile"
								autoCapitalize="none"
								spellCheck={false}
							/>
						</label>
						{formError && (
							<p className="ctrl-alert" role="alert">
								{formError}
							</p>
						)}
						<div className="ctrl-actions">
							<button
								type="button"
								className="ctrl-btn"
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
								className="ctrl-btn is-primary"
								disabled={savingProfile}
							>
								{savingProfile ? "Saving…" : "Save profile"}
							</button>
						</div>
					</form>
				)}

				{profiles === null ? (
					<p className="ctrl-muted" role="status">
						Loading profiles…
					</p>
				) : profiles.length === 0 && !editing ? (
					<p className="ctrl-empty">No saved profiles yet.</p>
				) : (
					profiles.map((p) => (
						<div key={p.id} className="ctrl-profile-card">
							<div className="ctrl-profile-row">
								<div className="ctrl-body">
									<div className="ctrl-radio-title">{p.name}</div>
									<div className="ctrl-profile-meta">
										{p.harness && <span className="ctrl-tag">{p.harness}</span>}
										<span className="ctrl-tag">
											{p.worktree ? "Worktree" : "Current"}
										</span>
										{p.worktree && (
											<span className="ctrl-tag">
												{p.copyEnv ? "Copy .env" : "No .env"}
											</span>
										)}
										{p.effort && (
											<span className="ctrl-tag">effort: {p.effort}</span>
										)}
										{p.tags.map((t) => (
											<span key={t} className="ctrl-tag">
												{t}
											</span>
										))}
									</div>
									{p.setupCmd && (
										<pre className="ctrl-cmd">
											<code>{p.setupCmd}</code>
										</pre>
									)}
									{p.promptPrefix && (
										<p className="ctrl-muted">{p.promptPrefix}</p>
									)}
								</div>
								<div className="ctrl-actions">
									<button
										type="button"
										className="ctrl-btn is-sm"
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
										className="ctrl-btn is-sm is-danger"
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
