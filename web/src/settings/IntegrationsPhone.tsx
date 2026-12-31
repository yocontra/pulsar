import { useEffect, useState } from "react";
import { observer } from "../base/signals.ts";
import { ErrorState, StatusDot } from "../ds/index.ts";
import { showActions } from "../lib/actions.ts";
import { navigate } from "../lib/router.ts";
import { GroupedList } from "../mobile-ui/GroupedList.tsx";
import { LinkRow, ValueRow } from "../mobile-ui/rows.tsx";
import {
	draftHelp,
	forgeState,
	hostState,
	integrations,
	integrationsFailed,
	loadIntegrations,
	saveIntegrations,
	saving,
} from "./data.ts";
import {
	ActionRow,
	FieldRow,
	leaveLater,
	RowValue,
	SkeletonRows,
} from "./phone-kit.tsx";

const useStatus = (always: boolean) => {
	useEffect(() => {
		if (always || integrations.peek() === null) void loadIntegrations();
	}, [always]);
	return {
		status: integrations.value,
		failed: integrationsFailed.value,
		busy: saving.value,
	};
};

/** The Integrations list: each provider is a row with its state. */
const List = observer(function IntegrationsList() {
	const { status, failed, busy } = useStatus(true);
	const engines = status?.llm.available ?? [];
	const selected = status?.llm.harness;
	const tool = !status
		? "Checking…"
		: !selected
			? "Built-in"
			: (engines.find((h) => h.id === selected)?.label ?? "Saved tool") +
				(status.llm.configured ? "" : " (not available)");
	const chooseTool = () =>
		void showActions({
			header: "Drafting tool",
			subHeader:
				"A coding tool that is signed in on this machine can write commit and PR drafts.",
			buttons: [
				{
					text: "Built-in (no AI)",
					selected: !selected,
					handler: () =>
						void saveIntegrations(
							{ llm: { clear: true } },
							"Using built-in drafts",
						),
				},
				...engines.map((h) => ({
					text: h.label,
					selected: h.id === selected,
					handler: () =>
						void saveIntegrations(
							{ llm: { harness: h.id } },
							"Drafting tool saved",
						),
				})),
				{ text: "Cancel", role: "cancel" as const },
			],
		});
	const hosts = [
		["GitHub", status?.forges.gh],
		["GitLab", status?.forges.glab],
	] as const;
	if (failed)
		return <ErrorState what="load integrations" onRetry={loadIntegrations} />;
	return (
		<>
			<GroupedList title="Commit and PR drafts" footer={draftHelp(status)}>
				<LinkRow
					title="Drafting tool"
					after={<RowValue>{tool}</RowValue>}
					disabled={busy || !status}
					setting="drafting-tool"
					onClick={chooseTool}
				/>
			</GroupedList>
			<GroupedList
				title="Code hosting"
				footer="Pulsar uses the command-line tool of each host that is signed in on this machine."
			>
				{hosts.map(([name, info]) => (
					<ValueRow
						key={name}
						title={name}
						after={
							<span className="p-set-status">
								<StatusDot state={info?.loggedIn ? "done" : "offline"} />
								{hostState(info, failed)}
							</span>
						}
					/>
				))}
			</GroupedList>
			<GroupedList
				title="Issue trackers"
				footer="Keys and tokens stay on this machine."
			>
				{(
					[
						["linear", "Linear"],
						["jira", "Jira Cloud"],
					] as const
				).map(([id, name]) => (
					<LinkRow
						key={id}
						title={name}
						setting={`provider-${id}`}
						after={<RowValue>{forgeState(status, failed, id)}</RowValue>}
						onClick={() =>
							navigate({ view: "settings", section: `integrations:${id}` })
						}
					/>
				))}
			</GroupedList>
		</>
	);
});

const Loading = () => (
	<GroupedList label="Loading the integration" role="status">
		<SkeletonRows />
	</GroupedList>
);

const Linear = observer(function LinearPage() {
	const { status, failed, busy } = useStatus(false);
	const [key, setKey] = useState("");
	if (failed)
		return <ErrorState what="load integrations" onRetry={loadIntegrations} />;
	if (!status) return <Loading />;
	const info = status.forges.linear;
	return (
		<>
			<GroupedList
				label="Linear"
				footer={
					info.configured
						? "Connected. The key stays on this machine. Enter a new key to replace it."
						: "Paste a personal API key from Linear. The key stays on this machine."
				}
			>
				<FieldRow label="API key">
					<input
						type="password"
						className="ds-input"
						aria-label="Linear API key"
						autoComplete="off"
						placeholder={info.configured ? "Saved" : "lin_api_…"}
						value={key}
						onChange={(e) => setKey(e.target.value)}
					/>
				</FieldRow>
			</GroupedList>
			<GroupedList label="Save">
				<ActionRow
					title="Save Linear"
					disabled={busy || !key.trim()}
					onClick={async () => {
						const leave = leaveLater();
						if (
							await saveIntegrations(
								{ forges: { linearApiKey: key.trim() } },
								"Saved Linear",
							)
						)
							leave();
					}}
				/>
				{info.source === "file" && (
					<ActionRow
						danger
						title="Clear Linear"
						disabled={busy}
						onClick={() =>
							void saveIntegrations(
								{ forges: { linearApiKey: null } },
								"Cleared Linear",
							)
						}
					/>
				)}
			</GroupedList>
		</>
	);
});

const Jira = observer(function JiraPage() {
	const { status, failed, busy } = useStatus(false);
	const savedUrl = status?.forges.jira.baseUrl ?? "";
	const savedEmail = status?.forges.jira.email ?? "";
	const [url, setUrl] = useState(savedUrl);
	const [email, setEmail] = useState(savedEmail);
	const [token, setToken] = useState("");
	useEffect(() => {
		setUrl(savedUrl);
		setEmail(savedEmail);
	}, [savedUrl, savedEmail]);
	if (failed)
		return <ErrorState what="load integrations" onRetry={loadIntegrations} />;
	if (!status) return <Loading />;
	const info = status.forges.jira;
	return (
		<>
			<GroupedList
				label="Jira Cloud"
				footer={
					info.configured
						? "Connected. The token stays on this machine. Enter a new token to replace it."
						: "Use an Atlassian API token. The token stays on this machine."
				}
			>
				<FieldRow label="Site address">
					<input
						type="url"
						className="ds-input"
						aria-label="Jira base URL"
						autoCapitalize="none"
						placeholder="https://your-org.atlassian.net"
						value={url}
						onChange={(e) => setUrl(e.target.value)}
					/>
				</FieldRow>
				<FieldRow label="Email">
					<input
						type="email"
						className="ds-input"
						aria-label="Jira email"
						autoCapitalize="none"
						placeholder="you@company.com"
						value={email}
						onChange={(e) => setEmail(e.target.value)}
					/>
				</FieldRow>
				<FieldRow label="API token">
					<input
						type="password"
						className="ds-input"
						aria-label="Jira API token"
						autoComplete="off"
						placeholder={info.configured ? "Saved" : "Atlassian API token"}
						value={token}
						onChange={(e) => setToken(e.target.value)}
					/>
				</FieldRow>
			</GroupedList>
			<GroupedList label="Save">
				<ActionRow
					title="Save Jira"
					disabled={busy || !url.trim() || !email.trim()}
					onClick={async () => {
						const leave = leaveLater();
						const saved = await saveIntegrations(
							{
								forges: {
									jiraBaseUrl: url.trim(),
									jiraEmail: email.trim(),
									...(token.trim() ? { jiraApiToken: token.trim() } : {}),
								},
							},
							"Saved Jira",
						);
						if (saved) leave();
					}}
				/>
				{info.source === "file" && (
					<ActionRow
						danger
						title="Clear Jira"
						disabled={busy}
						onClick={async () => {
							const cleared = await saveIntegrations(
								{
									forges: {
										jiraBaseUrl: null,
										jiraEmail: null,
										jiraApiToken: null,
									},
								},
								"Cleared Jira",
							);
							if (cleared) setToken("");
						}}
					/>
				)}
			</GroupedList>
		</>
	);
});

/** Phone Settings, Integrations: the list, or the page of one provider. */
export default function IntegrationsPhone({ sub }: { sub?: string }) {
	if (sub === "linear") return <Linear />;
	if (sub === "jira") return <Jira />;
	return <List />;
}
