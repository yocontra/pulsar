import { useEffect, useState } from "react";
import { ApiError, api, ProveCancelled, request } from "../api/client.ts";
import type {
	CommandRule,
	CommandRuleAction,
	CommandRuleMatch,
	IntegrationsStatus,
} from "../api/types.ts";
import { toast } from "../lib/toast.ts";

/**
 * Integrations & fast commit/PR suggestions panel shared by Desktop Settings
 * and Mobile SettingsPage. Credentials stay in `<stateDir()>/llm.json` and
 * `forges.json` (0600) on the daemon host—never inside any project repo.
 */
export function IntegrationsSection({ mobile = false }: { mobile?: boolean }) {
	const [status, setStatus] = useState<IntegrationsStatus | null>(null);
	const [busy, setBusy] = useState(false);

	const [baseUrl, setBaseUrl] = useState("https://api.openai.com/v1");
	const [model, setModel] = useState("gpt-4o-mini");
	const [llmKey, setLlmKey] = useState("");

	const [linearKey, setLinearKey] = useState("");
	const [jiraBaseUrl, setJiraBaseUrl] = useState("");
	const [jiraEmail, setJiraEmail] = useState("");
	const [jiraToken, setJiraToken] = useState("");

	const [rules, setRules] = useState<CommandRule[]>([]);
	const [rulePat, setRulePat] = useState("");
	const [ruleMatch, setRuleMatch] = useState<CommandRuleMatch>("prefix");
	const [ruleAction, setRuleAction] = useState<CommandRuleAction>("confirm");
	const [ruleReason, setRuleReason] = useState("");

	useEffect(() => {
		const ac = new AbortController();
		request<IntegrationsStatus>("/settings/integrations", { signal: ac.signal })
			.then((s) => {
				if (ac.signal.aborted) return;
				setStatus(s);
				setBaseUrl(s.llm.baseUrl);
				setModel(s.llm.model);
				setJiraBaseUrl(s.forges.jira.baseUrl ?? "");
				setJiraEmail(s.forges.jira.email ?? "");
			})
			.catch(() => {});
		request<{ rules: CommandRule[] }>("/settings/guardrails", {
			signal: ac.signal,
		})
			.then((r) => {
				if (!ac.signal.aborted) setRules(r.rules);
			})
			.catch(() => {});
		return () => ac.abort();
	}, []);

	async function saveGuardrails(nextRules: CommandRule[], label: string) {
		if (busy) return;
		setBusy(true);
		try {
			const res = await api.acting(
				"settings.guardrails",
				{},
				{ rules: nextRules },
				(assertion) =>
					request<{ rules: CommandRule[] }>("/settings/guardrails", {
						method: "PUT",
						body: {
							rules: nextRules,
							...(assertion !== undefined ? { assertion } : {}),
						},
					}),
			);
			setRules(res.rules);
			void toast(label, { tone: "success" });
		} catch (e) {
			if (e instanceof ProveCancelled) return;
			void toast("Could not save command guardrails", {
				tone: "error",
				description: e instanceof ApiError ? e.message : String(e),
			});
		} finally {
			setBusy(false);
		}
	}

	async function save(payload: Record<string, unknown>, label: string) {
		if (busy) return;
		setBusy(true);
		try {
			const next = await api.acting(
				"settings.integrations",
				{},
				payload,
				(assertion) =>
					request<IntegrationsStatus>("/settings/integrations", {
						method: "POST",
						body: {
							...payload,
							...(assertion !== undefined ? { assertion } : {}),
						},
					}),
			);
			setStatus(next);
			setLlmKey("");
			setLinearKey("");
			setJiraToken("");
			setBaseUrl(next.llm.baseUrl);
			setModel(next.llm.model);
			setJiraBaseUrl(next.forges.jira.baseUrl ?? "");
			setJiraEmail(next.forges.jira.email ?? "");
			void toast(label, { tone: "success" });
		} catch (e) {
			if (e instanceof ProveCancelled) return;
			void toast("Could not save integration", {
				tone: "error",
				description: e instanceof ApiError ? e.message : String(e),
			});
		} finally {
			setBusy(false);
		}
	}

	const inputCls = mobile
		? "w-full rounded-lg border border-[var(--ds-border)] bg-[var(--ds-surface)] px-3 py-2 text-base text-[var(--ds-text)]"
		: "d-input w-full";
	const cardCls = mobile
		? "grid gap-3 rounded-xl border border-[var(--ds-border-subtle)] bg-[var(--ds-surface)] p-4"
		: "d-card d-set-card p-3.5 grid gap-3";
	const btnCls = mobile ? "m-btn tinted" : "d-btn sm";
	const primaryCls = mobile ? "m-btn" : "d-btn sm primary";

	return (
		<div className="grid gap-3">
			<div className={cardCls}>
				<div className="flex flex-wrap items-center justify-between gap-2">
					<div>
						<div className="d-set-label">
							Fast Commit &amp; PR Suggestions (LLM)
						</div>
						<p className="d-set-help m-0">
							Optional OpenAI-compatible model for Commit &amp; PR drafting.
							{status?.llm.configured
								? ` Active (${status.llm.model}).`
								: " Using deterministic heuristic."}
						</p>
					</div>
					<span className="d-set-tag">
						{status?.llm.configured ? `Saved (${status.llm.source})` : "Off"}
					</span>
				</div>
				<div className="grid gap-2 sm:grid-cols-2">
					<label className="grid gap-1 text-xs text-[var(--ds-text-2)]">
						Base URL
						<input
							type="url"
							className={inputCls}
							value={baseUrl}
							placeholder="https://api.openai.com/v1"
							onChange={(e) => setBaseUrl(e.target.value)}
						/>
					</label>
					<label className="grid gap-1 text-xs text-[var(--ds-text-2)]">
						Model
						<input
							type="text"
							className={inputCls}
							value={model}
							placeholder="gpt-4o-mini"
							onChange={(e) => setModel(e.target.value)}
						/>
					</label>
				</div>
				<label className="grid gap-1 text-xs text-[var(--ds-text-2)]">
					API key
					<input
						type="password"
						className={inputCls}
						value={llmKey}
						autoComplete="off"
						placeholder={
							status?.llm.configured
								? "Saved (enter new key to replace)"
								: "sk-…"
						}
						onChange={(e) => setLlmKey(e.target.value)}
					/>
				</label>
				<div className="flex flex-wrap items-center justify-end gap-2">
					{status?.llm.configured && status.llm.source === "file" && (
						<button
							type="button"
							className={btnCls}
							disabled={busy}
							onClick={() =>
								void save({ llm: { clear: true } }, "Cleared LLM settings")
							}
						>
							Clear LLM
						</button>
					)}
					<button
						type="button"
						className={primaryCls}
						disabled={busy}
						onClick={() =>
							void save(
								{
									llm: {
										baseUrl: baseUrl.trim(),
										model: model.trim(),
										...(llmKey.trim() ? { apiKey: llmKey.trim() } : {}),
									},
								},
								"Saved LLM settings",
							)
						}
					>
						Save LLM
					</button>
				</div>
			</div>

			<div className={cardCls}>
				<div>
					<div className="d-set-label">Issue Trackers &amp; Forges</div>
					<p className="d-set-help m-0">
						Stored on this host only (~/.local/state/pulsar/forges.json). Never
						written into project repos.
					</p>
				</div>
				<div className="flex flex-wrap gap-2">
					<span className="d-set-tag">
						GitHub gh:{" "}
						{status?.forges.gh.loggedIn
							? "Ready"
							: status?.forges.gh.installed
								? "Installed (logged out)"
								: "Missing"}
					</span>
					<span className="d-set-tag">
						GitLab glab:{" "}
						{status?.forges.glab.loggedIn
							? "Ready"
							: status?.forges.glab.installed
								? "Installed (logged out)"
								: "Optional"}
					</span>
				</div>
				<div className="grid gap-2 border-t border-[var(--ds-border-subtle)] pt-2.5">
					<div className="flex items-center justify-between gap-2">
						<span className="text-xs font-medium text-[var(--ds-text)]">
							Linear
						</span>
						<span className="d-set-tag">
							{status?.forges.linear.configured
								? `Configured (${status.forges.linear.source})`
								: "Not configured"}
						</span>
					</div>
					<input
						type="password"
						className={inputCls}
						aria-label="Linear API key"
						value={linearKey}
						autoComplete="off"
						placeholder={
							status?.forges.linear.configured
								? "Saved (enter new key to replace)"
								: "lin_api_…"
						}
						onChange={(e) => setLinearKey(e.target.value)}
					/>
					<div className="flex flex-wrap items-center justify-end gap-2">
						{status?.forges.linear.source === "file" && (
							<button
								type="button"
								className={btnCls}
								disabled={busy}
								onClick={() =>
									void save(
										{ forges: { linearApiKey: null } },
										"Cleared Linear",
									)
								}
							>
								Clear Linear
							</button>
						)}
						<button
							type="button"
							className={primaryCls}
							disabled={busy || !linearKey.trim()}
							onClick={() =>
								void save(
									{ forges: { linearApiKey: linearKey.trim() } },
									"Saved Linear integration",
								)
							}
						>
							Save Linear
						</button>
					</div>
				</div>

				<div className="grid gap-2 border-t border-[var(--ds-border-subtle)] pt-2.5">
					<div className="flex items-center justify-between gap-2">
						<span className="text-xs font-medium text-[var(--ds-text)]">
							Jira Cloud
						</span>
						<span className="d-set-tag">
							{status?.forges.jira.configured
								? `Configured (${status.forges.jira.source})`
								: "Not configured"}
						</span>
					</div>
					<div className="grid gap-2 sm:grid-cols-2">
						<input
							type="url"
							className={inputCls}
							aria-label="Jira base URL"
							value={jiraBaseUrl}
							placeholder="https://your-org.atlassian.net"
							onChange={(e) => setJiraBaseUrl(e.target.value)}
						/>
						<input
							type="email"
							className={inputCls}
							aria-label="Jira email"
							value={jiraEmail}
							placeholder="you@company.com"
							onChange={(e) => setJiraEmail(e.target.value)}
						/>
					</div>
					<input
						type="password"
						className={inputCls}
						aria-label="Jira API token"
						value={jiraToken}
						autoComplete="off"
						placeholder={
							status?.forges.jira.configured
								? "Saved (enter new token to replace)"
								: "Atlassian API token"
						}
						onChange={(e) => setJiraToken(e.target.value)}
					/>
					<div className="flex flex-wrap items-center justify-end gap-2">
						{status?.forges.jira.source === "file" && (
							<button
								type="button"
								className={btnCls}
								disabled={busy}
								onClick={() =>
									void save(
										{
											forges: {
												jiraBaseUrl: null,
												jiraEmail: null,
												jiraApiToken: null,
											},
										},
										"Cleared Jira",
									)
								}
							>
								Clear Jira
							</button>
						)}
						<button
							type="button"
							className={primaryCls}
							disabled={busy || !jiraBaseUrl.trim() || !jiraEmail.trim()}
							onClick={() =>
								void save(
									{
										forges: {
											jiraBaseUrl: jiraBaseUrl.trim(),
											jiraEmail: jiraEmail.trim(),
											...(jiraToken.trim()
												? { jiraApiToken: jiraToken.trim() }
												: {}),
										},
									},
									"Saved Jira integration",
								)
							}
						>
							Save Jira
						</button>
					</div>
				</div>
			</div>

			<div className={cardCls} data-testid="guardrails-section">
				<div>
					<h3 className="m-0 text-sm font-semibold text-[var(--ds-text)]">
						Command Guardrails
					</h3>
					<p className="m-0 mt-0.5 text-xs text-[var(--ds-text-muted)]">
						Block or require passkey confirmation for risky shell patterns
						(stored in SQLite, zero repo dotfiles).
					</p>
				</div>
				<div className="grid gap-2">
					{rules.length === 0 ? (
						<p className="m-0 text-xs text-[var(--ds-text-muted)]">
							No command guardrails configured.
						</p>
					) : (
						rules.map((r) => (
							<div
								key={r.id}
								data-guardrail-id={r.id}
								className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--ds-border)] bg-[var(--ds-bg)] px-3 py-2"
							>
								<div className="min-w-0 flex-1">
									<div className="text-xs font-medium text-[var(--ds-text)]">
										<code>{r.pattern}</code> · {r.action} ({r.match})
									</div>
									{r.reason && (
										<div className="text-xs text-[var(--ds-text-muted)]">
											{r.reason}
										</div>
									)}
								</div>
								<div className="flex items-center gap-1.5">
									<button
										type="button"
										className={btnCls}
										disabled={busy}
										onClick={() =>
											void saveGuardrails(
												rules.map((x) =>
													x.id === r.id ? { ...x, enabled: !x.enabled } : x,
												),
												r.enabled
													? `Paused ${r.pattern}`
													: `Enabled ${r.pattern}`,
											)
										}
									>
										{r.enabled ? "Disable" : "Enable"}
									</button>
									<button
										type="button"
										className={btnCls}
										disabled={busy}
										aria-label={`Delete rule ${r.pattern}`}
										onClick={() =>
											void saveGuardrails(
												rules.filter((x) => x.id !== r.id),
												`Removed ${r.pattern}`,
											)
										}
									>
										Delete
									</button>
								</div>
							</div>
						))
					)}
				</div>
				<div className="grid gap-2 border-t border-[var(--ds-border)] pt-2">
					<div className="grid gap-2 sm:grid-cols-3">
						<input
							type="text"
							className={inputCls}
							aria-label="Guardrail pattern"
							placeholder="e.g. git push --force"
							value={rulePat}
							onChange={(e) => setRulePat(e.target.value)}
						/>
						<select
							className={inputCls}
							aria-label="Guardrail match"
							value={ruleMatch}
							onChange={(e) =>
								setRuleMatch(
									e.target.value === "contains" || e.target.value === "regex"
										? e.target.value
										: "prefix",
								)
							}
						>
							<option value="prefix">Prefix</option>
							<option value="contains">Contains</option>
							<option value="regex">Regex</option>
						</select>
						<select
							className={inputCls}
							aria-label="Guardrail action"
							value={ruleAction}
							onChange={(e) =>
								setRuleAction(
									e.target.value === "deny" || e.target.value === "allow"
										? e.target.value
										: "confirm",
								)
							}
						>
							<option value="confirm">Confirm (passkey)</option>
							<option value="deny">Deny (block)</option>
							<option value="allow">Allow</option>
						</select>
					</div>
					<div className="flex flex-wrap items-center gap-2">
						<input
							type="text"
							className={`${inputCls} flex-1`}
							aria-label="Guardrail reason"
							placeholder="Optional reason shown to agent/operator"
							value={ruleReason}
							onChange={(e) => setRuleReason(e.target.value)}
						/>
						<button
							type="button"
							className={mobile ? "m-btn" : "d-btn primary"}
							disabled={busy || !rulePat.trim()}
							onClick={() => {
								const now = Date.now();
								const next: CommandRule = {
									id: `gr_${Math.random().toString(16).slice(2, 10)}`,
									pattern: rulePat.trim(),
									match: ruleMatch,
									action: ruleAction,
									reason: ruleReason.trim() || null,
									enabled: true,
									createdAt: now,
									updatedAt: now,
								};
								setRulePat("");
								setRuleReason("");
								void saveGuardrails(
									[...rules, next],
									`Added rule ${next.pattern}`,
								);
							}}
						>
							Add guardrail
						</button>
					</div>
				</div>
			</div>
		</div>
	);
}
export default IntegrationsSection;
