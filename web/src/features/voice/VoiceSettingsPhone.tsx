import { Select } from "../../components/ui/select.tsx";
import { observer } from "../../lib/signals.ts";
import { GroupedList } from "../../mobile/ui/GroupedList.tsx";
import {
	LinkRow,
	NoteRow,
	ToggleRow,
	ValueRow,
} from "../../mobile/ui/rows.tsx";
import { PhoneSegmented } from "../../mobile/ui/SegmentedControl.tsx";
import {
	setVoicePrefs,
	speechPlayer,
	speechSupported,
	voicePrefs,
} from "./speech.ts";
import { RATES, useAvailableVoices } from "./voice.tsx";

// The phone Settings page: the same grouped list, switch and rows as the
// other Settings sections.
export default observer(function VoiceSettingsPhone() {
	const prefs = voicePrefs.value;
	const speaking = speechPlayer.speaking.value;
	const voices = useAvailableVoices();

	if (!speechSupported())
		return (
			<GroupedList label="Voice">
				<NoteRow>Speech is not available in this browser.</NoteRow>
			</GroupedList>
		);

	return (
		<GroupedList
			label="Voice"
			footer="Completed replies are read aloud on this device."
		>
			<ToggleRow
				title="Read new replies aloud"
				checked={prefs.autoSpeak}
				onChange={(on) => {
					setVoicePrefs({ autoSpeak: on });
					if (!on) speechPlayer.stop();
				}}
			/>
			<ValueRow
				title="Speed"
				sub={
					<PhoneSegmented
						label="Speech speed"
						value={String(prefs.rate)}
						options={RATES.map((rate) => ({
							value: String(rate),
							label: `${rate}×`,
						}))}
						onChange={(value) =>
							setVoicePrefs({
								rate: RATES.find((rate) => String(rate) === value) ?? 1,
							})
						}
					/>
				}
			/>
			{voices.length > 0 && (
				<ValueRow
					title="Voice"
					sub={
						<Select
							wrapClassName="w-full"
							aria-label="Voice"
							value={prefs.voiceURI}
							onChange={(e) =>
								setVoicePrefs({ voiceURI: e.currentTarget.value })
							}
						>
							<option value="">System default</option>
							{voices.map((v) => (
								<option key={v.voiceURI} value={v.voiceURI}>
									{v.name} ({v.lang})
								</option>
							))}
						</Select>
					}
				/>
			)}
			<LinkRow
				title={speaking ? "Stop" : "Test voice"}
				chevron={false}
				onClick={() =>
					speaking
						? speechPlayer.stop()
						: void speechPlayer.speak("Pulsar voice is ready.")
				}
			/>
		</GroupedList>
	);
});
