import { ChevronRightIcon } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useId, useState } from "react";
import { api, ProveCancelled, request } from "../api/client.ts";
import type { CommandRule, IntegrationsStatus } from "../api/types.ts";
import { apiErrorText, ErrorState, Select } from "../ds/index.ts";
import { toast } from "../lib/toast.ts";
import { GuardrailsCard } from "./GuardrailsCard.tsx";

/** One issue tracker: a row that opens its form. */
function Provider({
	id,
	name,
	state,
	children,
}: {
	id: string;
	name: string;
	state: string;
	children: ReactNode;
}) {
	const [open, setOpen] = useState(false);
	const panel = useId();
	return (
		<div className="min-w-0 border-t border-[var(--ds-border)] pt-1">
			<button
				type="button"
				className="ds-btn-reset ds-focus-ring flex min-h-[var(--ds-hit,36px)] w-full min-w-0 items-center gap-2 rounded-md py-1.5 text-left text-sm font-medium"
				data-provider={id}
				aria-expanded={open}
				aria-controls={panel}
				onClick={() => setOpen(!open)}
			>
				<ChevronRightIcon
					aria-hidden="true"
					className={`size-4 flex-none text-[var(--ds-text-3)] transition-transform motion-reduce:transition-none${open ? " rotate-90" : ""}`}
				/>
				<span className="min-w-0 flex-1 truncate">{name}</span>
				<span className="flex-none text-xs font-normal text-[var(--ds-text-3)]">
					{state}
				</span>
			</button>
			{open && (
				<div id={panel} className="grid min-w-0 gap-3 pt-2 pb-1">
					{children}
				</div>
			)}
		</div>
	);
}

export function IntegrationsSection({ mobile = false }: { mobile?: boolean }) {
	const [status, setStatus] = useState<IntegrationsStatus | null>(null);
	const [failed, setFailed] = useState(false);
	const [busy, setBusy] = useState(false);

	const [linearKey, setLinearKey] = useState("");
	const [jiraBaseUrl, setJiraBaseUrl] = useState("");
	const [jiraEmail, setJiraEmail] = useState("");
	const [jiraToken, setJiraToken] = useState("");

	// `null`: the saved rules are not loaded. See guardrails.ts.
	const [rules, setRules] = useState<CommandRule[] | null>(null);
	const [rulesFailed, setRulesFailed] = useState(false);

	const loadStatus = useCallback(async (signal?: AbortSignal) => {
		setFailed(false);
		try {
			const s = await request<IntegrationsStatus>("/settings/integrations", {
				signal,
			});
			if (signal?.aborted) return;
			setStatus(s);
			setJiraBaseUrl(s.forges.jira.baseUrl ?? "");
			setJiraEmail(s.forges.jira.email ?? "");
		} catch {
			if (!signal?.aborted) setFailed(true);
		}
	}, []);

	const loadRules = useCallback(async (signal?: AbortSignal) => {
		setRulesFailed(false);
		try {
			const r = await request<{ rules: CommandRule[] }>(
				"/settings/guardrails",
				{ signal },
			);
			if (!signal?.aborted) setRules(r.rules);
		} catch {
			if (!signal?.aborted) setRulesFailed(true);
		}
	}, []);

	useEffect(() => {
		const ac = new AbortController();
		void loadStatus(ac.signal);
		void loadRules(ac.signal);
		return () => ac.abort();
	}, [loadStatus, loadRules]);

	async function runSave(done: string, what: string, fn: () => Promise<void>) {
		if (busy) return;
		setBusy(true);
		try {
			await fn();
			void toast(done, { tone: "success" });
		} catch (e) {
			if (e instanceof ProveCancelled) return;
			void toast(apiErrorText(e, what), { tone: "error" });
		} finally {
			setBusy(false);
		}
	}

	const saveGuardrails = (nextRules: CommandRule[], done: string) => {
		// Never save over rules that did not load.
		if (rules === null) return;
		return runSave(done, "save the guardrails", async () => {
			const res = await api.actPost<{ rules: CommandRule[] }>(
				"settings.guardrails",
				{},
				"/settings/guardrails",
				{ rules: nextRules },
				{ method: "PUT" },
			);
			setRules(res.rules);
		});
	};

	const save = (payload: Record<string, unknown>, done: string) =>
		runSave(done, "save the integration", async () => {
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

	const inputCls = mobile ? "ds-input min-h-11 text-base" : "ds-input";
	const cardCls = mobile
		? "grid min-w-0 gap-3 rounded-xl border border-[var(--ds-border)] bg-[var(--ds-surface)] p-4"
		: "d-card d-set-card p-3.5 grid min-w-0 gap-3";
	const forgeStatus = (f: { configured: boolean }) =>
		f.configured ? "Connected" : "Not set up";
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
		<div className="flex min-w-0 flex-wrap items-center justify-end gap-2">
			{opts.canClear && (
				<button
					type="button"
					className="ds-btn is-sm"
					disabled={busy}
					onClick={opts.onClear}
				>
					{opts.clearLabel}
				</button>
			)}
			<button
				type="button"
				className="ds-btn is-sm is-primary"
				disabled={busy || opts.saveDisabled}
				onClick={opts.onSave}
			>
				{opts.saveLabel}
			</button>
		</div>
	);

	return (
		<div className="grid min-w-0 gap-3">
			<section className={cardCls}>
				<div className="min-w-0">
					<h3 className="m-0 text-sm font-semibold">Commit and PR drafts</h3>
					<p className="m-0 mt-0.5 text-xs text-[var(--ds-text-3)]">
						Pulsar can use a coding tool that is signed in on this machine to
						write the draft.
					</p>
				</div>
				{failed ? (
					<ErrorState
						inline
						what="load integrations"
						onRetry={() => loadStatus()}
					/>
				) : (
					<Select
						wrapClassName="w-full"
						aria-label="Drafting harness"
						disabled={busy || !status}
						value={selected ?? ""}
						onChange={(e) => {
							const harness = e.currentTarget.value;
							void save(
								{ llm: harness ? { harness } : { clear: true } },
								harness ? "Drafting tool saved" : "Using built-in drafts",
							);
						}}
					>
						<option value="">
							{status ? "Built-in (no AI)" : "Checking installed tools…"}
						</option>
						{selected && !status?.llm.configured && (
							<option disabled value={selected}>
								{engines.find((h) => h.id === selected)?.label ?? "Saved tool"}{" "}
								(not available)
							</option>
						)}
						{engines.map((h) => (
							<option key={h.id} value={h.id}>
								{h.label}
							</option>
						))}
					</Select>
				)}
				{!failed && (
					<p className="m-0 text-xs text-[var(--ds-text-3)]">
						{status?.llm.configured
							? "The tool you chose sends your Git changes to its model provider."
							: engines.length
								? "Choose a tool to draft messages from your changes."
								: "Built-in drafts use file names and commit history."}
					</p>
				)}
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
						className="flex min-w-0 flex-wrap items-center justify-between gap-2 border-t border-[var(--ds-border)] pt-3 text-sm"
					>
						<span className="min-w-0">{name}</span>
						<span className="flex min-w-0 items-center gap-2 text-xs text-[var(--ds-text-3)]">
							<span
								aria-hidden="true"
								className={
									info?.loggedIn
										? "size-2 flex-none rounded-full bg-[var(--ds-success)]"
										: "size-2 flex-none rounded-full bg-[var(--ds-border-strong)]"
								}
							/>
							{!info
								? failed
									? "Not checked"
									: "Checking…"
								: info.loggedIn
									? "Connected"
									: info.installed
										? "Sign in on this machine"
										: "Not installed"}
						</span>
					</div>
				))}
			</section>
			<div className={cardCls}>
				<div className="min-w-0">
					<h3 className="m-0 text-sm font-semibold">Issue trackers</h3>
					<p className="m-0 mt-0.5 text-xs text-[var(--ds-text-3)]">
						Keys and tokens stay on this machine.
					</p>
				</div>
				<Provider
					id="linear"
					name="Linear"
					state={
						status
							? forgeStatus(status.forges.linear)
							: failed
								? "Not checked"
								: "Checking…"
					}
				>
					<input
						type="password"
						className={inputCls}
						aria-label="Linear API key"
						value={linearKey}
						autoComplete="off"
						placeholder={
							status?.forges.linear.configured
								? "Saved. Enter a new key to replace it"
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
								"Saved Linear",
							),
					})}
				</Provider>
				<Provider
					id="jira"
					name="Jira Cloud"
					state={
						status
							? forgeStatus(status.forges.jira)
							: failed
								? "Not checked"
								: "Checking…"
					}
				>
					<div className="grid min-w-0 gap-2 sm:grid-cols-2">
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
								? "Saved. Enter a new token to replace it"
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
								"Saved Jira",
							),
					})}
				</Provider>
			</div>

			<GuardrailsCard
				rules={rules}
				failed={rulesFailed}
				busy={busy}
				className={cardCls}
				inputClass={inputCls}
				onRetry={() => loadRules()}
				onSave={saveGuardrails}
			/>
		</div>
	);
}
export default IntegrationsSection;
