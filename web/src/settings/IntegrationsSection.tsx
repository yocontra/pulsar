import { useEffect, useState } from "react";
import { ApiError, api, ProveCancelled, request } from "../api/client.ts";
import type {
	CommandRule,
	CommandRuleAction,
	CommandRuleMatch,
	IntegrationsStatus,
} from "../api/types.ts";
import { Btn } from "../components/ui/kit.tsx";
import { toast } from "../lib/toast.ts";

export function IntegrationsSection({ mobile = false }: { mobile?: boolean }) {
	const [status, setStatus] = useState<IntegrationsStatus | null>(null);
	const [busy, setBusy] = useState(false);

	const [failed, setFailed] = useState(false);
	const [linearKey, setLinearKey] = useState("");
	const [jiraBaseUrl, setJiraBaseUrl] = useState("");
	const [jiraEmail, setJiraEmail] = useState("");
	const [jiraToken, setJiraToken] = useState("");

	const [rules, setRules] = useState<CommandRule[]>([]);
	// A save replaces the whole list, so it must wait for a loaded list.
	const [rulesState, setRulesState] = useState<"loading" | "ready" | "failed">(
		"loading",
	);
	const loadRules = (signal?: AbortSignal) => {
		setRulesState("loading");
		request<{ rules: CommandRule[] }>("/settings/guardrails", { signal })
			.then((r) => {
				if (signal?.aborted) return;
				setRules(r.rules);
				setRulesState("ready");
			})
			.catch(() => {
				if (!signal?.aborted) setRulesState("failed");
			});
	};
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

				setJiraBaseUrl(s.forges.jira.baseUrl ?? "");
				setJiraEmail(s.forges.jira.email ?? "");
			})
			.catch(() => {
				if (!ac.signal.aborted) setFailed(true);
			});
		loadRules(ac.signal);
		return () => ac.abort();
	}, []);

	async function runSave(
		title: string,
		errTitle: string,
		fn: () => Promise<void>,
	) {
		if (busy) return;
		setBusy(true);
		try {
			await fn();
			void toast(title, { tone: "success" });
		} catch (e) {
			if (e instanceof ProveCancelled) return;
			void toast(errTitle, {
				tone: "error",
				description: e instanceof ApiError ? e.message : String(e),
			});
		} finally {
			setBusy(false);
		}
	}

	const saveGuardrails = (nextRules: CommandRule[], label: string) =>
		runSave(label, "Could not save command guardrails", async () => {
			if (rulesState !== "ready") throw new Error("The list did not load.");
			const res = await api.actPost<{ rules: CommandRule[] }>(
				"settings.guardrails",
				{},
				"/settings/guardrails",
				{ rules: nextRules },
				{ method: "PUT" },
			);
			setRules(res.rules);
		});

	const save = (payload: Record<string, unknown>, label: string) =>
		runSave(label, "Could not save integration", async () => {
			const next = await api.actPost<IntegrationsStatus>(
				"settings.integrations",
				{},
				"/settings/integrations",
				payload,
			);
			setStatus(next);

			if (payload.forges) {
				setLinearKey("");
				setJiraToken("");

				setJiraBaseUrl(next.forges.jira.baseUrl ?? "");
				setJiraEmail(next.forges.jira.email ?? "");
			}
		});

	const inputCls = mobile
		? "w-full rounded-lg border border-[var(--ds-border)] bg-[var(--ds-surface)] px-3 py-2 text-base text-[var(--ds-text)]"
		: "d-input w-full";
	const cardCls = mobile
		? "grid gap-3 rounded-xl border border-[var(--ds-border)] bg-[var(--ds-surface)] p-4"
		: "d-card d-set-card p-3.5 grid gap-3";
	const btnCls = mobile ? "m-btn tinted" : "d-btn sm";
	const primaryCls = mobile ? "m-btn" : "d-btn sm primary";
	const forgeStatus = (f: { configured: boolean; source?: string }) =>
		f.configured ? `Connected` : "Not configured";
	const engines = status?.llm.available ?? [];
	const selected = status?.llm.harness;
	const saveRow = (opts: {
		canClear: boolean;
		clearLabel: string;
		onClear: () => void;
		saveLabel: string;
		saveDisabled?: boolean;
		onSave: () => void;
	}) => (
		<div className="flex flex-wrap items-center justify-end gap-2">
			{opts.canClear && (
				<Btn cls={btnCls} disabled={busy} onClick={opts.onClear}>
					{opts.clearLabel}
				</Btn>
			)}
			<Btn
				cls={primaryCls}
				disabled={busy || opts.saveDisabled}
				onClick={opts.onSave}
			>
				{opts.saveLabel}
			</Btn>
		</div>
	);

	return (
		<div className="grid gap-3">
			<section className={cardCls}>
				<div className="flex items-center gap-3">
					<span
						aria-hidden="true"
						className="grid size-10 shrink-0 place-items-center rounded-xl bg-[var(--ds-control)] font-mono text-lg font-bold text-[var(--ds-accent)]"
					>
						&gt;_
					</span>
					<div>
						<h3 className="m-0 text-sm font-semibold">
							Commit &amp; PR drafts
						</h3>
						<span className="text-xs text-[var(--ds-text-3)]">
							Uses the CLI signed in on this machine
						</span>
					</div>
				</div>
				{failed ? (
					<p role="alert">
						Could not load integrations. Reopen settings to retry.
					</p>
				) : (
					<select
						aria-label="Drafting harness"
						className={mobile ? `${inputCls} min-h-11` : inputCls}
						disabled={busy || !status}
						value={selected ?? ""}
						onChange={(e) => {
							const harness = e.currentTarget.value;
							void save(
								{ llm: harness ? { harness } : { clear: true } },
								harness ? "Drafting harness saved" : "Using built-in drafts",
							);
						}}
					>
						<option value="">
							{status ? "Built-in · No AI" : "Checking installed tools…"}
						</option>
						{selected && !status?.llm.configured && (
							<option disabled value={selected}>
								{selected} · Unavailable
							</option>
						)}
						{engines.map((h) => (
							<option key={h.id} value={h.id}>
								{h.label}
							</option>
						))}
					</select>
				)}
				<p className="m-0 text-xs text-[var(--ds-text-3)]">
					{status?.llm.configured
						? "Your selected CLI sends Git changes to its model provider."
						: engines.length
							? "Choose a harness to draft messages from your changes."
							: "Built-in drafts use file names and commit history."}
				</p>
			</section>
			<section className={cardCls}>
				<h3 className="m-0 text-sm font-semibold">Code hosting</h3>
				{(
					[
						["GitHub", status?.forges.gh],
						["GitLab", status?.forges.glab],
					] as const
				).map(([name, info]) => (
					<div
						key={name}
						className="flex items-center justify-between border-t border-[var(--ds-border)] pt-3 text-sm"
					>
						<span>{name}</span>
						<span className="flex items-center gap-2 text-xs text-[var(--ds-text-3)]">
							<span
								aria-hidden="true"
								className={
									info?.loggedIn
										? "size-2 rounded-full bg-emerald-500"
										: "size-2 rounded-full bg-[var(--ds-border)]"
								}
							/>
							{!info
								? "—"
								: info.loggedIn
									? "Connected"
									: info.installed
										? "Sign in required"
										: "Not installed"}
						</span>
					</div>
				))}
			</section>
			<div className={cardCls}>
				<h3 className="m-0 text-sm font-semibold">Issue trackers</h3>
				<p className="m-0 text-xs text-[var(--ds-text-3)]">
					Credentials stay on this machine.
				</p>
				<details className="border-t border-[var(--ds-border)] pt-3">
					<summary className="cursor-pointer text-sm font-medium">
						Linear{" "}
						<span className="float-right text-xs text-[var(--ds-text-3)]">
							{status ? forgeStatus(status.forges.linear) : "—"}
						</span>
					</summary>
					<div className="grid gap-3 pt-3">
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
						{saveRow({
							canClear: status?.forges.linear.source === "file",
							clearLabel: "Clear Linear",
							onClear: () =>
								void save({ forges: { linearApiKey: null } }, "Cleared Linear"),
							saveLabel: "Save Linear",
							saveDisabled: !linearKey.trim(),
							onSave: () =>
								void save(
									{ forges: { linearApiKey: linearKey.trim() } },
									"Saved Linear integration",
								),
						})}
					</div>
				</details>
				<details className="border-t border-[var(--ds-border)] pt-3">
					<summary className="cursor-pointer text-sm font-medium">
						Jira Cloud{" "}
						<span className="float-right text-xs text-[var(--ds-text-3)]">
							{status ? forgeStatus(status.forges.jira) : "—"}
						</span>
					</summary>
					<div className="grid gap-3 pt-3">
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
						{saveRow({
							canClear: status?.forges.jira.source === "file",
							clearLabel: "Clear Jira",
							onClear: () =>
								void save(
									{
										forges: {
											jiraBaseUrl: null,
											jiraEmail: null,
											jiraApiToken: null,
										},
									},
									"Cleared Jira",
								),
							saveLabel: "Save Jira",
							saveDisabled: !jiraBaseUrl.trim() || !jiraEmail.trim(),
							onSave: () =>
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
								),
						})}
					</div>
				</details>
			</div>

			<div className={cardCls} data-testid="guardrails-section">
				<div>
					<h3 className="m-0 text-sm font-semibold text-[var(--ds-text)]">
						Command guardrails
					</h3>
					<p className="m-0 mt-0.5 text-xs text-[var(--ds-text-3)]">
						Block risky commands or require a passkey.
					</p>
				</div>
				<div className="grid gap-2">
					{rulesState === "failed" ? (
						<div className="flex items-center gap-2 text-xs text-[var(--ds-text-3)]">
							<span role="alert">Could not load command guardrails.</span>
							<Btn cls={btnCls} onClick={() => loadRules()}>
								Retry
							</Btn>
						</div>
					) : rulesState === "loading" ? (
						<p className="m-0 text-xs text-[var(--ds-text-3)]">Loading…</p>
					) : rules.length === 0 ? (
						<p className="m-0 text-xs text-[var(--ds-text-3)]">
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
										<div className="text-xs text-[var(--ds-text-3)]">
											{r.reason}
										</div>
									)}
								</div>
								<div className="flex items-center gap-1.5">
									<Btn
										cls={btnCls}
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
									</Btn>
									<Btn
										cls={btnCls}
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
									</Btn>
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
						<Btn
							cls={mobile ? "m-btn" : "d-btn primary"}
							disabled={busy || rulesState !== "ready" || !rulePat.trim()}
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
						</Btn>
					</div>
				</div>
			</div>
		</div>
	);
}
export default IntegrationsSection;
