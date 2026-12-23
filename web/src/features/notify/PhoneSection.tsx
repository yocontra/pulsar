import { BellRingIcon, MessageSquareIcon } from "lucide-react";
import { observer } from "../../base/signals.ts";
import { NoteRow, RowIcon, ToggleRow } from "../../mobile-ui/rows.tsx";
import { inApp, mode, wantsSound } from "./prefs.ts";
import { ACTIVITY_LABEL, useAgentActivity } from "./Section.tsx";

function PhoneImpl() {
	const { error, toggle } = useAgentActivity();
	return (
		<>
			<ToggleRow
				title={ACTIVITY_LABEL.inApp}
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
				title={ACTIVITY_LABEL.sound}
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
