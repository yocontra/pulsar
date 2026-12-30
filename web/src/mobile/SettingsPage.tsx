import { BlockTitle } from "konsta/react";
import {
	ActivityIcon,
	AudioLinesIcon,
	BellIcon,
	Building2Icon,
	FingerprintIcon,
	GaugeIcon,
	GlobeIcon,
	InfoIcon,
	MonitorIcon,
	PlugIcon,
	PuzzleIcon,
	SlidersHorizontalIcon,
	WorkflowIcon,
} from "lucide-react";
import { lazy, Suspense } from "react";
import type { Link, PasskeyInfo, UserSessionInfo } from "../api/types.ts";
import { observer } from "../base/signals.ts";
import { useListFilter } from "../components/ListFilter.tsx";
import {
	confirmAction,
	EmptyState,
	ErrorState,
	NotFound,
	StatusDot,
	timeText,
} from "../ds/index.ts";
import { Btn } from "../ds/ui/kit.tsx";
import { OperatorSettings } from "../features/notify/OperatorSettings.tsx";
import {
	openPluginView,
	pluginsReady,
	pluginViews,
	shownSettingsSections,
} from "../lib/registry.tsx";
import { navigate } from "../lib/router.ts";
import { branches, can, hello, nodes } from "../lib/store.ts";
import { setShowInactive, showInactive } from "../lib/subagents.ts";
import { APPEARANCES, appearance, setAppearance } from "../lib/theme.ts";
import {
	resolveSection,
	settingsGroups,
	splitSection,
	subPageTitle,
} from "../settings/groups.ts";
import { PUSH_TEXT, useSettings } from "../settings/useSettings.ts";
import { ProvePhoneRow } from "./ProvePhoneRow.tsx";
import "./settings.css";
import { Bar, linkWord } from "../mobile-ui/agent-rows.tsx";
import { GroupedList, ListItem } from "../mobile-ui/GroupedList.tsx";
import { PageShell, TabShell } from "../mobile-ui/PageShell.tsx";
import {
	LinkRow,
	RowIcon,
	ToggleRow,
	type Tone,
	ValueRow,
} from "../mobile-ui/rows.tsx";

const ControlSettings = lazy(
	() => import("../features/control/ControlSettingsPhone.tsx"),
);

const IntegrationsSection = lazy(
	() => import("../settings/IntegrationsPhone.tsx"),
);

const VoiceSettingsPhone = lazy(() =>
	import("../features/voice/voice.tsx").then((m) => ({
		default: m.VoiceSettingsPhone,
	})),
);

async function confirm(
	title: string,
	body: string,
	confirmLabel: string,
	run: () => void,
) {
	if (await confirmAction({ title, body, confirmLabel, destructive: true }))
		run();
}

// A machine with a problem comes first; the normal state shows no word.
const linkRank = (link: Link | null) => (linkWord(link) ? 0 : 1);

function SkeletonItem() {
	return (
		<ListItem
			className="p-sk-item"
			title={<Bar w={46} />}
			text={<Bar w={64} />}
		/>
	);
}

const sectionIcons: Record<string, [typeof BellIcon, Tone]> = {
	push: [BellIcon, "red"],
	keys: [FingerprintIcon, "green"],
	sessions: [GlobeIcon, "blue"],
	machines: [MonitorIcon, "blue"],
	voice: [AudioLinesIcon, "blue"],
	control: [SlidersHorizontalIcon, "blue"],
	integrations: [PlugIcon, "gray"],
	"x-usage-limits": [GaugeIcon, "gray"],
	"x-agent-activity": [ActivityIcon, "green"],
};

function SectionIcon({ id }: { id: string }) {
	const [Icon, tone] = sectionIcons[id] ?? [InfoIcon, "gray"];
	return (
		<RowIcon tone={tone}>
			<Icon />
		</RowIcon>
	);
}

function SettingsPageImpl({ section }: { section?: string }) {
	const {
		keys: allKeys,
		push,
		busy,
		sessions,
		keysFailed,
		sessionsFailed,
		retryKeys,
		retrySessions,
		revoke,
		node,
		removeNow,
		togglePush,
	} = useSettings();
	const keys = can("approvals") ? allKeys : null;
	const h = hello.value;
	const machines = (branches.get("")?.ids ?? [])
		.map((id) => nodes.get(id))
		.filter((n) => n?.kind === "machine")
		.map((n) => n!)
		.sort((a, b) => linkRank(a.link) - linkRank(b.link));
	const machineFilter = useListFilter(
		machines,
		"Filter machines",
		(n) => `${n.label} ${linkWord(n.link) ?? ""}`,
	);
	const removeKey = (k: PasskeyInfo) =>
		void confirm(
			`Remove “${k.label}”?`,
			"That device must confirm it's you again before it can approve requests.",
			"Remove passkey",
			() => void removeNow(k),
		);
	const signOut = (x: UserSessionInfo) =>
		void confirm(
			`Sign out ${x.device}?`,
			`It needs Face ID or Touch ID again to send as you on ${x.node}.`,
			"Sign out",
			() => void revoke(x),
		);
	const extra = shownSettingsSections(true);
	const pages = [
		{
			id: "push",
			title: "Notifications",
			summary: push === "on" ? "On" : push === "off" ? "Off" : "Push alerts",
			visible: can("push"),
		},
		{
			id: "keys",
			title: "Proven devices",
			summary: keys ? String(keys.length) : "Passkeys",
			visible: can("approvals"),
		},
		{
			id: "sessions",
			title: "Signed-in browsers",
			summary: sessions ? String(sessions.length) : "Sessions",
		},
		{
			id: "machines",
			title: "Machines",
			summary: String(machines.length),
			visible: !h?.sharedAccess || machines.length > 0,
		},
		...extra.map((x) => ({
			id: `x-${x.id}`,
			title: x.title,
			summary:
				x.id === "automations"
					? "Schedules and workflows"
					: x.id === "usage-limits"
						? "Provider quotas"
						: x.id === "agent-activity"
							? "Alerts and sounds"
							: "",
		})),
		{ id: "voice", title: "Voice", summary: "Playback" },
		{
			id: "control",
			title: "Agent control",
			summary: "Policy and guardrails",
		},
		{
			id: "integrations",
			title: "Integrations",
			summary: "Tools and keys",
		},
	].filter((x) => !("visible" in x) || x.visible);
	// A link may name an extension section without its "x-".
	if (section)
		section =
			resolveSection(
				section,
				pages.map((x) => x.id),
			) ?? section;
	// A page under a section: a provider, a profile, a guardrail.
	const { base, sub } = splitSection(section);
	const subTitle = base && sub ? subPageTitle(base, sub) : null;
	const selected = pages.find((x) => x.id === base);
	if (section) {
		if (h && (!selected || (sub && !subTitle))) {
			if (pluginsReady.value === "pending") return null;
			return (
				<PageShell
					title="Page not found"
					route={{ view: "settings", section }}
					className="p-settings"
					testId="settings-detail"
					large={false}
				>
					<NotFound heading={false} />
				</PageShell>
			);
		}
		const Comp =
			base === "voice"
				? VoiceSettingsPhone
				: base === "control"
					? ControlSettings
					: base === "integrations"
						? IntegrationsSection
						: null;
		const Body = extra.find((x) => `x-${x.id}` === section)?.phone;
		return (
			<PageShell
				title={subTitle ?? selected?.title ?? "Settings"}
				route={{ view: "settings", section }}
				className="p-settings"
				testId="settings-detail"
				large={false}
			>
				{section === "push" && can("push") && (
					<GroupedList
						label="Notifications"
						footer={push ? PUSH_TEXT[push] : undefined}
					>
						{push === null || push === "on" || push === "off" ? (
							<ToggleRow
								icon={
									<RowIcon tone="red">
										<BellIcon />
									</RowIcon>
								}
								title="Allow notifications"
								checked={push === "on"}
								disabled={busy || push === null}
								onChange={() => void togglePush()}
								setting="approval-alerts"
							/>
						) : (
							// No switch that cannot be turned on: the footer says why.
							<ValueRow
								icon={
									<RowIcon tone="gray">
										<BellIcon />
									</RowIcon>
								}
								title={
									push === "needs-install"
										? "Add Pulsar to the Home Screen first"
										: "Notifications are not available"
								}
							/>
						)}
						{push === "on" && <OperatorSettings />}
					</GroupedList>
				)}
				{section === "keys" &&
					can("approvals") &&
					(keysFailed ? (
						<ErrorState what="load proven devices" onRetry={retryKeys} />
					) : keys?.length === 0 ? (
						<EmptyState
							text={`No device has confirmed it's you on ${node} yet. Open "Confirm it's you" on a device to register its passkey.`}
						/>
					) : (
						<GroupedList
							label="Proven devices"
							footer={
								<>
									Open "Confirm it's you" on a device to register its passkey on{" "}
									{node}.
								</>
							}
						>
							{keys === null ? (
								<SkeletonItem />
							) : (
								keys.map((k) => (
									<ValueRow
										key={k.id}
										icon={
											<RowIcon tone="green">
												<FingerprintIcon />
											</RowIcon>
										}
										title={k.label}
										sub={
											<>
												Added {new Date(k.createdAt).toLocaleDateString()}
												{k.lastUsedAt
													? ` · Used ${timeText(k.lastUsedAt, "clock")}`
													: ""}
											</>
										}
										after={
											<Btn
												cls="p-set-action is-danger"
												aria-label={`Remove passkey ${k.label}`}
												onClick={() => removeKey(k)}
											>
												Remove
											</Btn>
										}
									/>
								))
							)}
						</GroupedList>
					))}
				{section === "sessions" &&
					(sessionsFailed ? (
						<ErrorState
							what="load signed-in browsers"
							onRetry={retrySessions}
						/>
					) : sessions?.length === 0 ? (
						<EmptyState text="No browser is signed in. A browser can act for you for 12 hours on a computer or 7 days on a phone or tablet." />
					) : (
						<GroupedList
							label="Signed-in browsers"
							footer="Browsers can act on your behalf for 12 hours on computers or 7 days on phones and tablets."
						>
							{sessions === null ? (
								<SkeletonItem />
							) : (
								sessions.map((x) => (
									<ValueRow
										key={x.id}
										icon={
											<RowIcon tone="blue">
												<GlobeIcon />
											</RowIcon>
										}
										title={`${x.device}${x.id === h?.session?.id ? " (this browser)" : ""}`}
										sub={`${x.node} · Until ${new Date(
											x.expiresAt,
										).toLocaleString([], {
											dateStyle: "medium",
											timeStyle: "short",
										})}`}
										after={
											<Btn
												cls="p-set-action is-danger"
												aria-label={`Sign out ${x.device} on ${x.node}`}
												onClick={() => signOut(x)}
											>
												Sign out
											</Btn>
										}
									/>
								))
							)}
						</GroupedList>
					))}
				{section === "machines" &&
					(machines.length === 0 ? (
						<EmptyState text="Every machine on your Tailscale account that runs Pulsar joins on its own." />
					) : (
						<>
							{machines.length > 15 && machineFilter.field}
							{machineFilter.matches.length === 0 ? (
								<EmptyState text="No machine matches the filter." />
							) : (
								<GroupedList
									label="Machines"
									footer="Every machine on your Tailscale account that runs Pulsar joins on its own."
								>
									{machineFilter.matches.map((n) => {
										const word = linkWord(n.link);
										return (
											<ValueRow
												key={n.id}
												icon={
													<RowIcon tone={word ? "gray" : "blue"}>
														<MonitorIcon />
													</RowIcon>
												}
												title={n.label}
												after={
													word ? (
														<span className="p-set-status">
															<StatusDot state="offline" />
															{word}
														</span>
													) : n.link === "local" ? (
														"This machine"
													) : undefined
												}
											/>
										);
									})}
								</GroupedList>
							)}
						</>
					))}
				{Body && (
					<GroupedList label={selected?.title}>
						<Body />
					</GroupedList>
				)}
				{/* Each is a set of grouped lists with its own inset. */}
				{Comp && (
					<Suspense
						fallback={
							<GroupedList label="Loading settings" role="status">
								<SkeletonItem />
							</GroupedList>
						}
					>
						<Comp sub={sub} />
					</Suspense>
				)}
				{!selected && !h && (
					<GroupedList label="Loading settings" role="status">
						<SkeletonItem />
					</GroupedList>
				)}
			</PageShell>
		);
	}
	return (
		<TabShell title="Settings" className="p-settings" testId="settings">
			<GroupedList label="Confirm it's you">
				<ProvePhoneRow />
			</GroupedList>

			<section aria-label="Appearance">
				<BlockTitle>Appearance</BlockTitle>
				<div className="p-theme-picker">
					<div role="radiogroup" aria-label="Appearance">
						{APPEARANCES.map(([value, label]) => (
							<label key={value}>
								<input
									type="radio"
									name="appearance"
									value={value}
									checked={appearance.value === value}
									onChange={() => setAppearance(value)}
								/>
								<span
									className="p-theme-preview"
									data-scheme={value}
									aria-hidden="true"
								/>
								{label}
							</label>
						))}
					</div>
				</div>
			</section>

			<GroupedList
				label="Subagents"
				footer="Includes idle sessions and those finished in the last 24 hours."
			>
				<ToggleRow
					icon={
						<RowIcon tone="gray">
							<WorkflowIcon />
						</RowIcon>
					}
					title="Show inactive subagents"
					checked={showInactive.value}
					onChange={setShowInactive}
					setting="show-finished-subagents"
				/>
			</GroupedList>

			{!h ? (
				<GroupedList label="More settings">
					{[40, 32, 54, 37, 45, 48, 36].map((w) => (
						<ListItem
							key={w}
							media={<span className="p-set-icon p-sk" />}
							title={<Bar w={w} />}
							after={<Bar w={112} />}
						/>
					))}
				</GroupedList>
			) : (
				settingsGroups(pages, (x) => x.id).map((group) => (
					<GroupedList key={group.label} title={group.label}>
						{group.items.map((x) => (
							<LinkRow
								key={x.id}
								title={x.title}
								icon={<SectionIcon id={x.id} />}
								label={x.title}
								after={<span className="p-setting-summary">{x.summary}</span>}
								onClick={() => navigate({ view: "settings", section: x.id })}
							/>
						))}
					</GroupedList>
				))
			)}
			{pluginViews.list().length > 0 && (
				<GroupedList title="Views">
					{pluginViews.list().map((v) => {
						const ViewIcon = v.icon === "building" ? Building2Icon : PuzzleIcon;
						return (
							<LinkRow
								key={v.id}
								title={v.title}
								icon={
									<RowIcon tone="blue">
										<ViewIcon />
									</RowIcon>
								}
								label={v.title}
								onClick={() => openPluginView(v)}
							/>
						);
					})}
				</GroupedList>
			)}
			{h && (
				<GroupedList title="About">
					<ValueRow
						icon={
							<RowIcon tone="gray">
								<InfoIcon />
							</RowIcon>
						}
						title="Served by"
						after={h.machine}
					/>
					{h.you && <ValueRow title="Signed in as" after={h.you.login} />}
					<ValueRow title="Version" after={h.version} />
				</GroupedList>
			)}
		</TabShell>
	);
}

export default observer(SettingsPageImpl);
