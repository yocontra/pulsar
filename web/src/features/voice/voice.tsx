/**
 * The composer's mic (lib/registry.tsx slot `composer.left`): dictation
 * into the draft with the browser's own recognizer (dictation.ts). Tap to
 * start, tap again to stop; Esc puts the draft back; typing or sending keeps
 * what is there and stops.
 */
import { MicIcon, SquareIcon, Volume2Icon, VolumeXIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { setInputValue } from "../../lib/composer-draft.ts";
import type { ComposerSlotProps } from "../../lib/registry.tsx";
import { observer } from "../../lib/signals.ts";
import { toast } from "../../lib/toast.ts";
import {
	Dictation,
	type DictationState,
	type DraftField,
	recognitionCtor,
} from "./dictation.ts";
import {
	type SpeechVoiceLike,
	setVoicePrefs,
	speechPlayer,
	speechSupported,
	voicePrefs,
} from "./speech.ts";
import "./voice.css";

/** The draft's textarea as dictation's field (React sees an input event). */
function fieldOf(ta: HTMLTextAreaElement | null): DraftField | null {
	if (!ta) return null;
	return {
		get value() {
			return ta.value;
		},
		get selectionStart() {
			return ta.selectionStart;
		},
		get selectionEnd() {
			return ta.selectionEnd;
		},
		replace(value, caret) {
			setInputValue(ta, value, 0, ta.value.length, { caret });
		},
	};
}

const clock = (ms: number) => {
	const s = Math.max(0, Math.floor(ms / 1000));
	return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

/** Keys that don't change the text: they don't end dictation. */
const QUIET_KEYS = new Set([
	"Shift",
	"Control",
	"Alt",
	"Meta",
	"CapsLock",
	"Tab",
	"ArrowLeft",
	"ArrowRight",
	"ArrowUp",
	"ArrowDown",
]);

export function MicButton(p: ComposerSlotProps) {
	const Ctor = recognitionCtor(window);
	const [state, setState] = useState<DictationState>("idle");
	const [now, setNow] = useState(0);
	const dictation = useRef<Dictation | null>(null);
	const ta = p.textarea;

	if (Ctor && !dictation.current)
		dictation.current = new Dictation(
			Ctor,
			() => fieldOf(ta.current),
			{
				state: setState,
				error: ({ message, description }) =>
					void toast(message, { tone: "error", description }),
			},
			navigator.language,
		);

	// Leaving the composer keeps the words and stops listening.
	useEffect(() => () => dictation.current?.commit(), []);

	const active = state !== "idle";
	useEffect(() => {
		if (!active) return;
		const d = dictation.current!;
		setNow(Date.now());
		const tick = setInterval(() => setNow(Date.now()), 1000);
		const el = ta.current;
		// Esc anywhere cancels (before a layer or the page takes it).
		const esc = (e: KeyboardEvent) => {
			if (e.key !== "Escape" || e.isComposing) return;
			e.preventDefault();
			e.stopPropagation();
			d.cancel();
			ta.current?.focus();
		};
		const typed = (e: KeyboardEvent) => {
			if (e.key !== "Escape" && !QUIET_KEYS.has(e.key)) d.commit();
		};
		const sent = () => d.commit();
		window.addEventListener("keydown", esc, true);
		el?.addEventListener("keydown", typed);
		el?.form?.addEventListener("submit", sent, true);
		return () => {
			clearInterval(tick);
			window.removeEventListener("keydown", esc, true);
			el?.removeEventListener("keydown", typed);
			el?.form?.removeEventListener("submit", sent, true);
		};
	}, [active, ta]);

	if (!Ctor) return null;
	const d = dictation.current!;
	const toggle = () => {
		if (d.state === "listening") d.stop();
		// Still waiting for the last words: a second tap keeps what's there.
		else if (d.state === "finishing") d.commit();
		else {
			// The words go where the caret is (the end when the field isn't focused).
			const el = ta.current;
			if (el && document.activeElement !== el)
				el.setSelectionRange(el.value.length, el.value.length);
			d.start();
		}
	};
	const label =
		state === "listening"
			? "Stop dictation"
			: state === "finishing"
				? "Finish dictation now"
				: "Dictate";
	return (
		<button
			type="button"
			className={`${p.compact ? "m-prio-btn" : "att-btn"} mic-btn`}
			data-state={state}
			aria-label={label}
			aria-pressed={active}
			title={p.busy && !active ? "Sending…" : label}
			disabled={p.busy && !active}
			// Keep the caret (and the phone's keyboard) where it is.
			onMouseDown={(e) => e.preventDefault()}
			onClick={toggle}
		>
			<MicIcon aria-hidden="true" />
			{active && (
				<span className="text-[12px] tabular-nums font-semibold" role="status">
					{clock(now - d.startedAt)}
				</span>
			)}
		</button>
	);
}

const RATES = [0.85, 1, 1.25, 1.5] as const;
const PILL =
	"inline-flex items-center gap-[5px] min-h-[26px] px-[10px] py-[3px] rounded-full border border-border bg-muted text-[var(--ds-text-2)] font-[inherit] text-[12px] font-medium cursor-pointer [&_svg]:size-3.5 [&_svg]:shrink-0";
const PILL_ON =
	"text-primary border-[color-mix(in_srgb,var(--ds-primary)_42%,transparent)] bg-[color-mix(in_srgb,var(--ds-primary)_14%,transparent)]";
const PILL_SPEAK =
	"text-destructive border-[color-mix(in_srgb,var(--ds-danger)_40%,transparent)] bg-[color-mix(in_srgb,var(--ds-danger)_14%,transparent)]";
const SELECT = "max-w-[220px] h-8 min-h-8 pl-2.5 pr-[26px] box-border";
const SET_ROW = "flex items-center justify-between gap-2.5 text-[14px]";

export interface VoiceTranscriptEvent {
	id: string;
	role: string;
	kind: string;
	text?: string;
}

function latestAssistantText(
	events: readonly VoiceTranscriptEvent[],
): { id: string; text: string } | null {
	for (let i = events.length - 1; i >= 0; i--) {
		const ev = events[i];
		if (
			ev &&
			ev.role === "assistant" &&
			ev.kind === "text" &&
			typeof ev.text === "string" &&
			ev.text.trim().length > 0
		) {
			return { id: ev.id, text: ev.text };
		}
	}
	return null;
}

function VoiceReplyControlsImpl({
	events,
	streamingIds,
	mobile,
	agentId,
}: {
	events: readonly VoiceTranscriptEvent[];
	streamingIds: ReadonlySet<string>;
	mobile: boolean;
	agentId: string;
}) {
	const supported = speechSupported();
	const prefs = voicePrefs.value;
	const speaking = speechPlayer.speaking.value;
	const latest = useMemo(() => latestAssistantText(events), [events]);
	const latestId = latest?.id ?? null;
	const isLatestStreaming = latestId ? streamingIds.has(latestId) : false;

	const seenId = useRef<string | null>(null);
	const initializedAgent = useRef<string | null>(null);

	useEffect(() => {
		if (initializedAgent.current !== agentId) {
			initializedAgent.current = agentId;
			seenId.current = latestId;
			speechPlayer.stop();
		}
	}, [agentId, latestId]);

	useEffect(() => () => speechPlayer.stop(), []);

	useEffect(() => {
		if (!latest || isLatestStreaming) return;
		if (seenId.current === latest.id) return;
		seenId.current = latest.id;
		if (prefs.autoSpeak && supported) {
			speechPlayer.speak(latest.text);
		}
	}, [latest, isLatestStreaming, prefs.autoSpeak, supported]);

	if (!supported) return null;

	return (
		<div
			className={`flex items-center flex-wrap gap-1.5 ${mobile ? "px-1 pt-0.5 pb-1.5" : "pb-1.5"}`}
			role="group"
			aria-label="Voice replies"
		>
			<button
				type="button"
				className={`${PILL}${prefs.autoSpeak ? ` ${PILL_ON}` : ""}`}
				data-voice-tts
				aria-pressed={prefs.autoSpeak}
				aria-label={prefs.autoSpeak ? "Auto-speak replies on" : "Speak replies"}
				onClick={() => {
					const next = !prefs.autoSpeak;
					setVoicePrefs({ autoSpeak: next });
					if (!next) speechPlayer.stop();
				}}
			>
				{prefs.autoSpeak ? (
					<Volume2Icon aria-hidden="true" />
				) : (
					<VolumeXIcon aria-hidden="true" />
				)}
				<span>{mobile ? "Auto-speak" : "Speak replies"}</span>
			</button>
			{speaking ? (
				<button
					type="button"
					className={`${PILL} ${PILL_SPEAK}`}
					aria-label="Stop speaking"
					onClick={() => speechPlayer.stop()}
				>
					<SquareIcon aria-hidden="true" />
					<span>Stop speaking</span>
				</button>
			) : (
				latest && (
					<button
						type="button"
						className={PILL}
						aria-label="Read last reply"
						onClick={() => speechPlayer.speak(latest.text)}
					>
						<Volume2Icon aria-hidden="true" />
						<span>{mobile ? "Read reply" : "Read last reply"}</span>
					</button>
				)
			)}
		</div>
	);
}

export const VoiceReplyControls = observer(VoiceReplyControlsImpl);

function useAvailableVoices(): SpeechVoiceLike[] {
	const [voices, setVoices] = useState<SpeechVoiceLike[]>(() =>
		speechPlayer.listVoices(),
	);
	useEffect(() => {
		const synth = globalThis.speechSynthesis;
		if (!synth || typeof synth.addEventListener !== "function") return;
		const refresh = () => setVoices(speechPlayer.listVoices());
		refresh();
		synth.addEventListener("voiceschanged", refresh);
		return () => synth.removeEventListener("voiceschanged", refresh);
	}, []);
	return voices;
}

function VoiceSettingsDesktopImpl() {
	const supported = speechSupported();
	const prefs = voicePrefs.value;
	const speaking = speechPlayer.speaking.value;
	const voices = useAvailableVoices();

	if (!supported) {
		return (
			<p className="d-set-desc">
				Speech synthesis is unavailable in this browser. Composer microphone
				dictation still works wherever speech recognition is supported.
			</p>
		);
	}

	return (
		<ul className="d-card d-set-card">
			<li className="d-set-row">
				<span className="d-set-text">
					<span className="d-set-label">Speak replies aloud</span>
					<span className="d-set-help">
						Automatically read new completed agent replies using browser speech
						synthesis. Saved on this device.
					</span>
				</span>
				<input
					type="checkbox"
					role="switch"
					className="d-switch"
					aria-label="Speak replies aloud"
					aria-checked={prefs.autoSpeak}
					checked={prefs.autoSpeak}
					onChange={(e) => {
						const checked = e.currentTarget.checked;
						setVoicePrefs({ autoSpeak: checked });
						if (!checked) speechPlayer.stop();
					}}
				/>
			</li>
			<li className="d-set-row">
				<span className="d-set-label">Speech speed</span>
				<div className="d-seg" role="radiogroup" aria-label="Speech speed">
					{RATES.map((rate) => (
						<button
							type="button"
							key={rate}
							role="radio"
							aria-checked={prefs.rate === rate}
							onClick={() => setVoicePrefs({ rate })}
						>
							{rate}×
						</button>
					))}
				</div>
			</li>
			{voices.length > 0 && (
				<li className="d-set-row">
					<span className="d-set-label">Voice</span>
					<select
						className={`d-input ${SELECT}`}
						aria-label="Voice"
						value={prefs.voiceURI}
						onChange={(e) => setVoicePrefs({ voiceURI: e.currentTarget.value })}
					>
						<option value="">System default</option>
						{voices.map((v) => (
							<option key={v.voiceURI} value={v.voiceURI}>
								{v.name} ({v.lang})
							</option>
						))}
					</select>
				</li>
			)}
			<li className="d-set-row">
				<span className="d-set-text">
					<span className="d-set-label">Voice playback</span>
					<span className="d-set-help">
						Preview your current speed and voice selection.
					</span>
				</span>
				<button
					type="button"
					className="d-btn sm"
					onClick={() =>
						speaking
							? speechPlayer.stop()
							: void speechPlayer.speak("Pulsar voice is ready.")
					}
				>
					{speaking ? "Stop" : "Test voice"}
				</button>
			</li>
		</ul>
	);
}

function VoiceSettingsPhoneImpl() {
	const supported = speechSupported();
	const prefs = voicePrefs.value;
	const speaking = speechPlayer.speaking.value;
	const voices = useAvailableVoices();

	if (!supported) {
		return (
			<p className="m-0 text-[13px] text-[var(--fg-3,#6b7280)]">
				Speech synthesis is unavailable in this browser.
			</p>
		);
	}

	return (
		<div className="flex flex-col gap-3">
			<label className={SET_ROW}>
				<span>Speak replies aloud</span>
				<input
					type="checkbox"
					role="switch"
					aria-label="Speak replies aloud"
					aria-checked={prefs.autoSpeak}
					checked={prefs.autoSpeak}
					onChange={(e) => {
						const checked = e.currentTarget.checked;
						setVoicePrefs({ autoSpeak: checked });
						if (!checked) speechPlayer.stop();
					}}
				/>
			</label>
			<div className={SET_ROW}>
				<span>Speed</span>
				<div
					className="flex flex-wrap gap-1.5"
					role="radiogroup"
					aria-label="Speech speed"
				>
					{RATES.map((rate) => (
						<button
							type="button"
							key={rate}
							role="radio"
							aria-checked={prefs.rate === rate}
							className={`${PILL}${prefs.rate === rate ? ` ${PILL_ON}` : ""}`}
							onClick={() => setVoicePrefs({ rate })}
						>
							{rate}×
						</button>
					))}
				</div>
			</div>
			{voices.length > 0 && (
				<label className={SET_ROW}>
					<span>Voice</span>
					<select
						className={SELECT}
						aria-label="Voice"
						value={prefs.voiceURI}
						onChange={(e) => setVoicePrefs({ voiceURI: e.currentTarget.value })}
					>
						<option value="">System default</option>
						{voices.map((v) => (
							<option key={v.voiceURI} value={v.voiceURI}>
								{v.name} ({v.lang})
							</option>
						))}
					</select>
				</label>
			)}
			<div className={SET_ROW}>
				<span>Preview</span>
				<button
					type="button"
					className={PILL}
					onClick={() =>
						speaking
							? speechPlayer.stop()
							: void speechPlayer.speak("Pulsar voice is ready.")
					}
				>
					{speaking ? "Stop" : "Test voice"}
				</button>
			</div>
		</div>
	);
}

export const VoiceSettingsDesktop = observer(VoiceSettingsDesktopImpl);
export const VoiceSettingsPhone = observer(VoiceSettingsPhoneImpl);
