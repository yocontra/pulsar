import {
	lazy,
	type ReactNode,
	Suspense,
	useEffect,
	useRef,
	useState,
} from "react";
import type { PasskeyInfo, UserSessionInfo } from "../api/types.ts";
import { observer } from "../base/signals.ts";
import {
	confirmAction,
	SectionHeader,
	SegmentedControl,
	SkeletonText,
	timeText,
} from "../ds/index.ts";
import { Layer } from "../ds/Layer.tsx";
import { ContentSkeleton } from "../ds/ui/ContentSkeleton.tsx";
import { Btn } from "../ds/ui/kit.tsx";
import { Select } from "../ds/ui/select.tsx";
import { OperatorSettings } from "../features/notify/OperatorSettings.tsx";
import { plural } from "../lib/format.ts";
import {
	customKeybindings,
	hasCustomBindings,
	resetAllBindings,
} from "../lib/keybindings.ts";
import {
	pluginsReady,
	pluginThemes,
	selectedPluginTheme,
	shownSettingsSections,
} from "../lib/registry.tsx";
import { can, hello, showToast } from "../lib/store.ts";
import { setShowInactive, showInactive } from "../lib/subagents.ts";
import { APPEARANCES, appearance, setAppearance } from "../lib/theme.ts";
import {
	resolveSection,
	settingsGroups,
	splitSection,
} from "../settings/groups.ts";
import {
	LeaveButton,
	SetCard,
	SetList,
	SetRow,
	SetSwitch,
	SetValue,
} from "../settings/kit.tsx";
import { PUSH_TEXT, useSettings } from "../settings/useSettings.ts";
import { showHelp, showQr } from "./chrome.tsx";
import { restoreWelcome } from "./WelcomeCard.tsx";

const ControlSettings = lazy(() =>
	import("../features/control/AgentControlPanels.tsx").then((m) => ({
		default: m.ControlSettings,
	})),
);

const IntegrationsSection = lazy(() => import("./IntegrationsSection.tsx"));
const VoiceSettingsDesktop = lazy(() =>
	import("../features/voice/voice.tsx").then((m) => ({
		default: m.VoiceSettingsDesktop,
	})),
);

// The nav label is also the section heading.
const SECTIONS = [
	["set-general", "General"],
	["set-appearance", "Appearance"],
	["set-shortcuts", "Shortcuts"],
	["set-push", "Notifications"],
	["set-keys", "Proven devices"],
	["set-sessions", "Signed-in browsers"],
	["set-machines", "Machines"],
	["set-voice", "Voice"],
	["set-control", "Agent control"],
	["set-integrations", "Integrations"],
] as const;

const LAZY = {
	"set-voice": VoiceSettingsDesktop,
	"set-control": ControlSettings,
	"set-integrations": IntegrationsSection,
} as const;

function Section({
	id,
	title,
	hidden,
	children,
}: {
	id: string;
	title: string;
	hidden?: boolean;
	children: ReactNode;
}) {
	return (
		<section hidden={hidden} className="min-w-0" aria-labelledby={id}>
			<SectionHeader as="h3" id={id} title={title} className="!mt-0" />
			{children}
		</section>
	);
}

const day = (ts: number | string) =>
	new Date(ts).toLocaleDateString([], { dateStyle: "medium" });

function SettingsImpl({
	onClose,
	section,
	onSection,
}: {
	onClose: () => void;
	/** The section from `#/settings/<section>` (the id without `set-`). */
	section?: string;
	/** Puts a section in the URL. Without it the dialog keeps its own state. */
	onSection?: (id: string) => void;
}) {
	const {
		keys,
		keysFailed,
		retryKeys,
		push,
		busy,
		sessions,
		sessionsFailed,
		retrySessions,
		revoke,
		node,
		removeNow,
		togglePush,
	} = useSettings();
	const h = hello.value;
	const extra = shownSettingsSections(false);
	const shown: (readonly [string, string])[] = [
		...SECTIONS.filter(
			([id]) =>
				(id !== "set-push" || can("push")) &&
				(id !== "set-keys" || can("approvals")),
		),
		...extra.map((x) => [`set-x-${x.id}`, x.title] as const),
	];
	const [local, setLocal] = useState<string | undefined>(undefined);
	// A link to a phone page under a section opens the section.
	const wanted = splitSection(onSection ? section : local).base;
	const found = resolveSection(
		wanted,
		shown.map(([id]) => id.slice(4)),
	);
	const active = `set-${found ?? "general"}`;
	const title = (id: string) => shown.find(([x]) => x === id)?.[1] ?? "";
	const pane = useRef<HTMLDivElement>(null);
	// The nav shows a fade at its end only while more sections are below.
	const nav = useRef<HTMLElement>(null);
	const [navMore, setNavMore] = useState(false);
	const navCount = shown.length;
	// `navCount`: measure again when the list changes.
	useEffect(() => {
		const el = nav.current;
		if (!el) return;
		const check = () =>
			setNavMore(el.scrollHeight - el.scrollTop - el.clientHeight > 4);
		check();
		el.addEventListener("scroll", check, { passive: true });
		const ro =
			typeof ResizeObserver === "undefined" ? null : new ResizeObserver(check);
		ro?.observe(el);
		return () => {
			el.removeEventListener("scroll", check);
			ro?.disconnect();
		};
	}, [navCount]);
	useEffect(() => {
		pane.current?.scrollTo(0, 0);
	}, [active]);
	// A link to a section this computer does not have opens General.
	const missing = Boolean(
		h && wanted && !found && pluginsReady.value === "ready",
	);
	useEffect(() => {
		if (missing) showToast("That settings section is not available here.");
	}, [missing]);
	const jump = (id: string) => {
		const next = id.slice(4);
		if (onSection) onSection(next);
		else setLocal(next);
	};
	const leave = (open: () => void) => () => {
		onClose();
		open();
	};

	const removeKey = async (k: PasskeyInfo) => {
		const ok = await confirmAction({
			title: `Remove “${k.label}”?`,
			body: "That device must confirm it's you again before it can approve requests.",
			confirmLabel: "Remove device",
			destructive: true,
		});
		if (ok) await removeNow(k);
	};
	const signOut = async (x: UserSessionInfo) => {
		const here = x.id === h?.session?.id;
		const ok = await confirmAction({
			title: here ? "Sign out of this browser?" : `Sign out ${x.device}?`,
			body: here
				? "You must sign in again to use Pulsar in this browser."
				: `That browser must sign in again to use Pulsar on ${x.node}.`,
			confirmLabel: "Sign out",
			destructive: true,
		});
		if (ok) await revoke(x);
	};

	return (
		<Layer
			title="Settings"
			hideTitle
			onClose={onClose}
			className="d-settings !flex-row !w-[min(860px,calc(100vw-64px))] h-[min(680px,calc(100vh-96px))]"
		>
			<nav
				className="w-[200px] overflow-y-auto flex-none py-4 px-2 bg-[var(--d-side)] border-r border-[var(--d-line)] flex flex-col gap-px [--d-fg-3:color-mix(in_srgb,var(--ds-text-3)_65%,var(--ds-text-2))] [&_.d-nav-item[aria-current='true']]:bg-[var(--d-active)] [&_.d-nav-item[aria-current='true']]:text-[var(--d-fg)]"
				aria-label="Settings sections"
				ref={nav}
			>
				<p className="mt-0 mb-2 py-1 px-2.5 text-[15px] font-[650]">Settings</p>
				{settingsGroups(shown, ([id]) => id.slice(4)).map((group) => (
					<div key={group.label} className="flex flex-col gap-px">
						<p className="d-kicker mt-3 mb-1 px-2.5">{group.label}</p>
						{group.items.map(([id, label]) => (
							<Btn
								key={id}
								cls="d-nav-item"
								aria-current={active === id ? "true" : undefined}
								onClick={() => jump(id)}
							>
								<span className="min-w-0 truncate">{label}</span>
							</Btn>
						))}
					</div>
				))}
				{/* Shows that the list goes on when it is taller than the dialog. */}
				<div
					aria-hidden="true"
					className={`pointer-events-none sticky -bottom-4 -mt-8 h-8 flex-none bg-gradient-to-t from-[var(--d-side)] to-transparent transition-opacity motion-reduce:transition-none${navMore ? "" : " opacity-0"}`}
				/>
			</nav>
			<div className="flex-1 min-w-0 flex flex-col">
				<div
					className="d-set-scroll flex-1 min-h-0 overflow-x-hidden overflow-y-auto pt-6 px-8 pb-10"
					ref={pane}
				>
					<Section
						id="set-general"
						title="General"
						hidden={active !== "set-general"}
					>
						<SetCard>
							<SetRow label="This computer">
								{h ? <SetValue>{h.machine}</SetValue> : <SkeletonText w={4} />}
							</SetRow>
							{h?.you && (
								<SetRow label="Signed in as">
									<SetValue>
										{h.you.name && h.you.name !== h.you.login
											? `${h.you.name} (${h.you.login})`
											: h.you.login}
									</SetValue>
								</SetRow>
							)}
							<SetRow label="Version">
								{h ? (
									<SetValue>Pulsar {h.version}</SetValue>
								) : (
									<SkeletonText w={3} />
								)}
							</SetRow>
							<SetRow
								label="Open on phone"
								help="Scan a code with a phone on the same Tailscale account. Settings closes."
							>
								<LeaveButton onClick={leave(() => (showQr.value = true))}>
									Show code
								</LeaveButton>
							</SetRow>
							<SetRow
								label="Welcome guide"
								help="Show the welcome card on the Agents page again."
							>
								<Btn
									cls="ds-btn is-sm flex-none"
									onClick={() => {
										restoreWelcome();
										showToast("Welcome card restored");
									}}
								>
									Show welcome card
								</Btn>
							</SetRow>
						</SetCard>
					</Section>
					<Section
						id="set-appearance"
						title="Appearance"
						hidden={active !== "set-appearance"}
					>
						<SetCard>
							<SetRow
								label="Theme"
								help="System follows this computer's appearance."
							>
								<SegmentedControl
									label="Appearance"
									value={appearance.value}
									options={APPEARANCES.map(([value, label]) => ({
										value,
										label,
									}))}
									onChange={setAppearance}
								/>
							</SetRow>
							{pluginThemes.value.filter((t) => t.mode === "selectable")
								.length > 0 && (
								<SetRow
									label="Plugin theme"
									help="Apply a theme installed by a Web UI plugin."
								>
									<Select
										aria-label="Plugin theme"
										value={selectedPluginTheme.value ?? "__none__"}
										onChange={(e) => {
											const val = e.target.value;
											const next = val === "__none__" ? null : val;
											void import("../lib/plugin-runtime.tsx").then((m) =>
												m.applyPluginTheme(next),
											);
										}}
										options={[
											{ value: "__none__", label: "Default" },
											...pluginThemes.value
												.filter((t) => t.mode === "selectable")
												.map((t) => ({ value: t.key, label: t.label })),
										]}
									/>
								</SetRow>
							)}
							<SetRow
								label="Show idle and finished subagents"
								help="Show idle subagents and those that finished in the last day on this device."
							>
								<SetSwitch
									label="Show idle and finished subagents"
									checked={showInactive.value}
									setting="show-finished-subagents"
									onChange={setShowInactive}
								/>
							</SetRow>
						</SetCard>
					</Section>
					<Section
						id="set-shortcuts"
						title="Shortcuts"
						hidden={active !== "set-shortcuts"}
					>
						<SetCard>
							<SetRow
								label="Keyboard shortcuts"
								help="Change the keys for global shortcuts. Settings closes and the shortcut list opens."
							>
								<div className="flex min-w-0 flex-wrap items-center justify-end gap-2">
									{hasCustomBindings() && (
										<Btn
											cls="ds-btn is-sm"
											onClick={async () => {
												const ok = await confirmAction({
													title: "Reset all shortcuts?",
													body: "Your own key choices go back to the defaults.",
													confirmLabel: "Reset shortcuts",
													destructive: true,
												});
												if (!ok) return;
												resetAllBindings();
												showToast("Shortcuts reset to defaults");
											}}
										>
											Reset defaults
										</Btn>
									)}
									<LeaveButton
										onClick={() => {
											void customKeybindings.value;
											onClose();
											showHelp.value = true;
										}}
									>
										Customize
									</LeaveButton>
								</div>
							</SetRow>
						</SetCard>
					</Section>
					{can("push") && (
						<Section
							id="set-push"
							title="Notifications"
							hidden={active !== "set-push"}
						>
							<SetCard>
								<SetRow
									label="Push notifications"
									help={push ? PUSH_TEXT[push] : "Checking this browser…"}
								>
									<SetSwitch
										label="Push notifications"
										checked={push === "on"}
										disabled={busy || (push !== "on" && push !== "off")}
										onChange={() => void togglePush()}
									/>
								</SetRow>
								{push === "on" && <OperatorSettings />}
							</SetCard>
						</Section>
					)}
					{can("approvals") && (
						<Section
							id="set-keys"
							title="Proven devices"
							hidden={active !== "set-keys"}
						>
							<p className="d-set-desc">
								Use a proven device to approve a new computer on {node}.
							</p>
							<SetList
								items={keys}
								failed={keysFailed}
								what="load your devices"
								onRetry={retryKeys}
								empty={`No device has confirmed it's you on ${node} yet.`}
								render={(list) =>
									list.map((k) => (
										<SetRow
											key={k.id}
											label={k.label}
											help={
												<>
													Added {day(k.createdAt)}
													{k.lastUsedAt
														? ` · last used ${timeText(k.lastUsedAt)}`
														: ""}
												</>
											}
										>
											<Btn
												cls="ds-btn is-sm is-danger flex-none"
												aria-label={`Remove passkey ${k.label}`}
												onClick={() => void removeKey(k)}
											>
												Remove
											</Btn>
										</SetRow>
									))
								}
							/>
						</Section>
					)}
					<Section
						id="set-sessions"
						title="Signed-in browsers"
						hidden={active !== "set-sessions"}
					>
						<p className="d-set-desc">
							A browser stays signed in for 12 hours on a computer, or 7 days on
							a phone or tablet.
						</p>
						<SetList
							items={sessions}
							failed={sessionsFailed}
							what="load the signed-in browsers"
							onRetry={retrySessions}
							empty="No browser is signed in."
							render={(list) =>
								list.map((x) => {
									const here = x.id === h?.session?.id;
									return (
										<SetRow
											key={x.id}
											label={
												<>
													{x.device}
													{here && (
														<span className="d-set-tag">This browser</span>
													)}
												</>
											}
											help={
												<>
													On {x.node} · signed in until{" "}
													{new Date(x.expiresAt).toLocaleString([], {
														dateStyle: "medium",
														timeStyle: "short",
													})}
												</>
											}
										>
											<Btn
												cls="ds-btn is-sm flex-none"
												aria-label={`Sign out ${x.device} on ${x.node}`}
												onClick={() => void signOut(x)}
											>
												{here ? "Sign out here" : "Sign out"}
											</Btn>
										</SetRow>
									);
								})
							}
						/>
					</Section>
					<Section
						id="set-machines"
						title="Machines"
						hidden={active !== "set-machines"}
					>
						<p className="d-set-desc">
							Machines on your Tailscale account join automatically.
						</p>
						<SetCard>
							<SetRow label="Connected machines">
								{h ? (
									<SetValue>{plural(h.machines, "machine")}</SetValue>
								) : (
									<SkeletonText w={3} />
								)}
							</SetRow>
							<SetRow label="Agents running">
								{h ? (
									<SetValue>{plural(h.agents, "agent")}</SetValue>
								) : (
									<SkeletonText w={3} />
								)}
							</SetRow>
							<SetRow
								label="Add a machine"
								help={
									<>
										On that machine, run{" "}
										<code className="d-code">npx pulsar setup</code> and turn on
										the agent mesh, then restart its agents.
									</>
								}
							/>
						</SetCard>
					</Section>
					{(Object.keys(LAZY) as (keyof typeof LAZY)[])
						.filter((id) => active === id)
						.map((id) => {
							const Comp = LAZY[id];
							return (
								<Section key={id} id={id} title={title(id)}>
									<Suspense
										fallback={<ContentSkeleton label="Loading settings" />}
									>
										<Comp />
									</Suspense>
								</Section>
							);
						})}
					{extra
						.filter((x) => active === `set-x-${x.id}`)
						.map((x) => {
							const Body = x.desktop!;
							return (
								<Section key={x.id} id={`set-x-${x.id}`} title={x.title}>
									<Body close={onClose} />
								</Section>
							);
						})}
				</div>
			</div>
		</Layer>
	);
}

export default observer(SettingsImpl);
