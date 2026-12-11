import { BellRingIcon, MessageSquareIcon } from "lucide-react";
import { observer } from "../../lib/signals.ts";
import { NoteRow, RowIcon, ToggleRow } from "../../mobile/ui/rows.tsx";
import { inApp, mode, wantsSound } from "./prefs.ts";
import { useAgentActivity } from "./Section.tsx";

function PhoneImpl() {
	const { error, toggle } = useAgentActivity();
	return (
		<>
			<ToggleRow
				title="In-App Notifications"
				icon={
					<RowIcon tone="blue">
						<MessageSquareIcon />
					</RowIcon>
				}
				checked={inApp.value}
				onChange={(on) => void toggle({ inApp: on })}
				setting="in-app-notifications"
			/>
			<ToggleRow
				title="Play activity sounds"
				icon={
					<RowIcon tone="red">
						<BellRingIcon />
					</RowIcon>
				}
				checked={wantsSound(mode.value)}
				onChange={(on) => void toggle({ sound: on })}
				setting="agent-activity"
			/>
			{error && <NoteRow alert>{error}</NoteRow>}
		</>
	);
}
export const PhoneSection = observer(PhoneImpl);
