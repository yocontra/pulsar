import { useEffect, useState } from "react";
import { observer } from "../../base/signals.ts";
import { apiErrorText } from "../../ds/index.ts";
import { SetCard, SetRow, SetSwitch } from "../../settings/kit.tsx";
import { inApp, mode, refresh, update, wantsSound } from "./prefs.ts";

export const ACTIVITY_LABEL = {
	inApp: "In-app notifications",
	sound: "Play activity sounds",
} as const;

export function useAgentActivity() {
	const [error, setError] = useState("");
	useEffect(() => {
		refresh().catch(() => {});
	}, []);
	const toggle = async (patch: { inApp?: boolean; sound?: boolean }) => {
		try {
			await update(patch);
			setError("");
		} catch (e) {
			setError(apiErrorText(e, "save the setting"));
		}
	};
	return { error, toggle };
}
function DesktopImpl() {
	const { error, toggle } = useAgentActivity();
	return (
		<SetCard section="agent-activity">
			{(["inApp", "sound"] as const).map((key) => (
				<SetRow key={key} label={ACTIVITY_LABEL[key]}>
					<SetSwitch
						label={ACTIVITY_LABEL[key]}
						checked={key === "inApp" ? inApp.value : wantsSound(mode.value)}
						onChange={(on) => void toggle({ [key]: on })}
					/>
				</SetRow>
			))}
			{error && (
				<li className="px-4 py-2">
					<p className="ds-alert" role="alert">
						{error}
					</p>
				</li>
			)}
		</SetCard>
	);
}
export const DesktopSection = observer(DesktopImpl);
