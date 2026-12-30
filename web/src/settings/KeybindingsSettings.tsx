import { useEffect, useState } from "react";
import { observer } from "../base/signals.ts";
import { Kbd } from "../ds/ui/kbd.tsx";
import { Btn } from "../ds/ui/kit.tsx";
import { SegmentedControl } from "../ds/ui/segmented.tsx";
import {
	applyKeybindingOverrides,
	bindingFor,
	customKeybindings,
	eventToBinding,
	hasCustomBindings,
	isCustomBinding,
	resetAllBindings,
	resetBinding,
	SHORTCUTS,
	type ShortcutActionId,
	setBinding,
} from "../lib/keybindings.ts";
import {
	DETAIL_LEVEL_META,
	type DetailLevel,
	detailLevel,
	KEYBINDINGS_OVERRIDES_KEY,
	setDetailLevel,
	syncPreferencesFromServer,
} from "../lib/preferences.ts";
import { toast } from "../lib/toast.ts";
import { SetCard, SetRow } from "./kit.tsx";

const GROUPS: ReadonlyArray<"Anywhere" | "Sidebar" | "Agent & Panes"> = [
	"Anywhere",
	"Sidebar",
	"Agent & Panes",
];

function DetailLevelSettingImpl() {
	const current = detailLevel.value;
	const meta = DETAIL_LEVEL_META.find((m) => m.level === current);
	return (
		<SetCard>
			<SetRow
				label="Transcript detail level"
				help={
					meta?.description ??
					"Control how much thinking and tool output shows."
				}
			>
				<SegmentedControl
					label="Transcript detail level"
					value={String(current)}
					options={DETAIL_LEVEL_META.map((m) => ({
						value: String(m.level),
						label: m.short,
					}))}
					onChange={(val) => {
						const next = Number(val) as DetailLevel;
						setDetailLevel(next);
						const chosen = DETAIL_LEVEL_META.find((m) => m.level === next);
						if (chosen) {
							void toast(`Detail level ${chosen.level}: ${chosen.label}`);
						}
					}}
				/>
			</SetRow>
		</SetCard>
	);
}

export const DetailLevelSetting = observer(DetailLevelSettingImpl);

function KeybindingsSettingsImpl() {
	void customKeybindings.value;
	const [recording, setRecording] = useState<ShortcutActionId | null>(null);

	useEffect(() => {
		void syncPreferencesFromServer().then((prefs) => {
			if (KEYBINDINGS_OVERRIDES_KEY in prefs) {
				applyKeybindingOverrides(prefs[KEYBINDINGS_OVERRIDES_KEY]);
			}
		});
	}, []);

	useEffect(() => {
		if (!recording) return;
		const onKey = (e: KeyboardEvent) => {
			e.preventDefault();
			e.stopPropagation();
			if (e.key === "Escape") {
				setRecording(null);
				return;
			}
			const combo = eventToBinding(e);
			if (!combo) return;
			setBinding(recording, combo);
			setRecording(null);
			void toast("Shortcut updated");
		};
		window.addEventListener("keydown", onKey, true);
		return () => window.removeEventListener("keydown", onKey, true);
	}, [recording]);

	return (
		<div className="flex flex-col gap-4">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<p className="m-0 text-[13px] text-[var(--ds-text-2)]">
					Click a shortcut to rebind it. Changes sync to your preferences and
					fall back to this browser when offline.
				</p>
				{hasCustomBindings() && (
					<Btn
						cls="ds-btn is-sm"
						onClick={() => {
							resetAllBindings();
							setRecording(null);
							void toast("Shortcuts reset to defaults");
						}}
					>
						Reset all defaults
					</Btn>
				)}
			</div>

			<DetailLevelSetting />

			{GROUPS.map((group) => {
				const items = SHORTCUTS.filter((s) => s.group === group);
				return (
					<div key={group} className="flex flex-col gap-1.5">
						<h4 className="m-0 px-1 text-[12px] font-semibold uppercase tracking-wide text-[var(--ds-text-3)]">
							{group}
						</h4>
						<SetCard>
							{items.map((item) => {
								const keys = bindingFor(item.id);
								const custom = isCustomBinding(item.id);
								const isRec = recording === item.id;
								return (
									<SetRow key={item.id} label={item.label}>
										<div className="flex items-center gap-2">
											<button
												type="button"
												aria-pressed={isRec}
												className={`ds-btn is-sm min-w-[96px] justify-center${isRec ? " is-active" : ""}`}
												onClick={() =>
													setRecording((cur) =>
														cur === item.id ? null : item.id,
													)
												}
											>
												{isRec ? (
													<span className="text-[12px]">Press keys…</span>
												) : keys.length > 0 ? (
													<Kbd keys={keys} />
												) : (
													<span className="text-[12px] text-[var(--ds-text-3)]">
														Unbound
													</span>
												)}
											</button>
											{custom && (
												<Btn
													cls="ds-btn is-sm is-ghost"
													onClick={() => {
														resetBinding(item.id);
														void toast(`Reset “${item.label}”`);
													}}
												>
													Reset
												</Btn>
											)}
										</div>
									</SetRow>
								);
							})}
						</SetCard>
					</div>
				);
			})}
		</div>
	);
}

export const KeybindingsSettings = observer(KeybindingsSettingsImpl);
export default KeybindingsSettings;
