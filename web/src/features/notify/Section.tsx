import { useEffect, useState } from "react";
import { observer } from "../../lib/signals.ts";
import { inApp, mode, refresh, update, wantsSound } from "./prefs.ts";
export function useAgentActivity() {
	const [error, setError] = useState("");
	useEffect(() => {
		refresh().catch(() => {});
	}, []);
	const toggle = async (patch: { inApp?: boolean; sound?: boolean }) => {
		try {
			await update(patch);
			setError("");
		} catch {
			setError("Could not save. Try again.");
		}
	};
	return { error, toggle };
}
function DesktopImpl() {
	const { error, toggle } = useAgentActivity();
	return (
		<ul className="d-card d-set-card" data-section="agent-activity">
			{(["inApp", "sound"] as const).map((key) => (
				<li className="d-set-row" key={key}>
					<label className="flex w-full items-center justify-between">
						{key === "inApp" ? "In-app notifications" : "Play activity sounds"}
						<input
							type="checkbox"
							className="d-switch"
							role="switch"
							aria-checked={
								key === "inApp" ? inApp.value : wantsSound(mode.value)
							}
							checked={key === "inApp" ? inApp.value : wantsSound(mode.value)}
							onChange={(e) => void toggle({ [key]: e.target.checked })}
						/>
					</label>
				</li>
			))}
			{error && <li role="alert">{error}</li>}
		</ul>
	);
}
export const DesktopSection = observer(DesktopImpl);
