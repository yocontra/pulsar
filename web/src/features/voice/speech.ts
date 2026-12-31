import { signal } from "../../base/signals.ts";
import { readJsonStorage, writeJsonStorage } from "../../base/storage.ts";

export const VOICE_PREFS_KEY = "pulsar.voice.v1";
export const MAX_SPEECH_CHARS = 2400;

export interface VoicePrefs {
	autoSpeak: boolean;
	rate: number;
	voiceURI: string;
}

const DEFAULT_PREFS: VoicePrefs = {
	autoSpeak: false,
	rate: 1,
	voiceURI: "",
};

export function clampSpeechRate(rate: number): number {
	if (!Number.isFinite(rate)) return 1;
	return Math.min(1.75, Math.max(0.75, Math.round(rate * 100) / 100));
}

function loadVoicePrefs(): VoicePrefs {
	const parsed = readJsonStorage<Partial<VoicePrefs> | null>(
		VOICE_PREFS_KEY,
		null,
	);
	if (!parsed) return DEFAULT_PREFS;
	return {
		autoSpeak: parsed.autoSpeak === true,
		rate:
			typeof parsed.rate === "number"
				? clampSpeechRate(parsed.rate)
				: DEFAULT_PREFS.rate,
		voiceURI: typeof parsed.voiceURI === "string" ? parsed.voiceURI : "",
	};
}

export const voicePrefs = signal<VoicePrefs>(loadVoicePrefs());

export function setVoicePrefs(patch: Partial<VoicePrefs>): void {
	const cur = voicePrefs.peek();
	const next: VoicePrefs = {
		autoSpeak:
			patch.autoSpeak !== undefined ? Boolean(patch.autoSpeak) : cur.autoSpeak,
		rate: patch.rate !== undefined ? clampSpeechRate(patch.rate) : cur.rate,
		voiceURI: patch.voiceURI !== undefined ? patch.voiceURI : cur.voiceURI,
	};
	voicePrefs.value = next;
	writeJsonStorage(VOICE_PREFS_KEY, next);
}

export function stripMarkdownForSpeech(markdown: string): string {
	// Code keeps its characters: it goes back in after the markers are gone.
	const code: string[] = [];
	const cleaned = markdown
		.replace(/\0/g, "")
		.replace(/```[\s\S]*?```/g, " code block ")
		.replace(/`([^`]*)`/g, (_, text: string) => `\0${code.push(text) - 1}\0`)
		.replace(/!\[([^\]]*)\]\([^)]*\)/g, (_, alt: string) =>
			alt.trim() ? alt : "image",
		)
		.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
		.replace(/^\s{0,3}#{1,6}\s+/gm, "")
		.replace(/^\s{0,3}>\s?/gm, "")
		.replace(/^\s{0,3}(?:[-*+]|\d+\.)\s+/gm, "")
		.replace(/(\*\*|~~)(?=\S)(.*?\S)\1/g, "$2")
		.replace(/\*(?=\S)([^*\n]*[^\s*])\*/g, "$1")
		// "_" marks emphasis only at the edges of a word, not in a file name.
		.replace(/(^|[^\w])(__|_)(?=\S)(.*?\S)\2(?!\w)/g, "$1$3")
		.replace(/\0(\d+)\0/g, (_, i: string) => code[Number(i)]!)
		.replace(/\|/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	return cleaned.slice(0, MAX_SPEECH_CHARS);
}

export interface SpeechVoiceLike {
	voiceURI: string;
	name: string;
	lang: string;
}

export interface SpeechUtteranceLike {
	text: string;
	rate: number;
	voice?: SpeechVoiceLike | null;
	onstart: (() => void) | null;
	onend: (() => void) | null;
	onerror: (() => void) | null;
}

export interface SpeechSynthesisLike {
	speak(utterance: SpeechUtteranceLike): void;
	cancel(): void;
	getVoices?(): SpeechVoiceLike[];
}

export interface SpeechHost {
	speechSynthesis?: SpeechSynthesisLike;
	SpeechSynthesisUtterance?: new (text: string) => SpeechUtteranceLike;
}

export function speechSupported(w: object = globalThis): boolean {
	const host = w as SpeechHost;
	return (
		Boolean(host.speechSynthesis) &&
		typeof host.speechSynthesis?.speak === "function" &&
		typeof host.SpeechSynthesisUtterance === "function"
	);
}

export class SpeechPlayer {
	readonly speaking = signal(false);
	private current: SpeechUtteranceLike | null = null;

	constructor(
		private readonly host: () => SpeechHost = () =>
			globalThis as unknown as SpeechHost,
	) {}

	listVoices(): SpeechVoiceLike[] {
		try {
			const h = this.host();
			return h.speechSynthesis?.getVoices?.() ?? [];
		} catch {
			return [];
		}
	}

	speak(
		rawText: string,
		opts?: Partial<Pick<VoicePrefs, "rate" | "voiceURI">>,
	): boolean {
		const h = this.host();
		const synth = h.speechSynthesis;
		const Utterance = h.SpeechSynthesisUtterance;
		if (!synth || !Utterance) return false;

		const spoken = stripMarkdownForSpeech(rawText);
		if (!spoken) return false;

		this.stop();

		const prefs = voicePrefs.peek();
		const rate = clampSpeechRate(opts?.rate ?? prefs.rate);
		const voiceURI = opts?.voiceURI ?? prefs.voiceURI;
		const u = new Utterance(spoken);
		u.rate = rate;
		if (voiceURI) {
			const match = this.listVoices().find((v) => v.voiceURI === voiceURI);
			if (match) u.voice = match;
		}
		this.current = u;
		this.speaking.value = true;
		u.onstart = () => {
			if (this.current === u) this.speaking.value = true;
		};
		const finish = () => {
			if (this.current === u) {
				this.current = null;
				this.speaking.value = false;
			}
		};
		u.onend = finish;
		u.onerror = finish;
		try {
			synth.speak(u);
			return true;
		} catch {
			finish();
			return false;
		}
	}

	stop(): void {
		this.current = null;
		this.speaking.value = false;
		try {
			this.host().speechSynthesis?.cancel();
		} catch {}
	}
}

export const speechPlayer = new SpeechPlayer();
