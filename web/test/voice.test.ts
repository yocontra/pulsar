import { describe, expect, test } from "bun:test";
import {
	Dictation,
	type DictationState,
	type DraftField,
	errorText,
	type Recognition,
	type RecognitionResultEvent,
	recognitionCtor,
} from "../src/features/voice/dictation.ts";
import {
	clampSpeechRate,
	MAX_SPEECH_CHARS,
	type SpeechHost,
	SpeechPlayer,
	type SpeechUtteranceLike,
	setVoicePrefs,
	speechSupported,
	stripMarkdownForSpeech,
	voicePrefs,
} from "../src/features/voice/speech.ts";
import { replyToSpeak } from "../src/features/voice/voice.tsx";

class FakeRecognition implements Recognition {
	static last: FakeRecognition | null = null;
	static failStart = false;
	lang = "";
	continuous = false;
	interimResults = false;
	onresult: ((e: RecognitionResultEvent) => void) | null = null;
	onerror: ((e: { error: string }) => void) | null = null;
	onend: (() => void) | null = null;
	calls: string[] = [];
	constructor() {
		FakeRecognition.last = this;
	}
	start() {
		if (FakeRecognition.failStart) throw new Error("InvalidStateError");
		this.calls.push("start");
	}
	stop() {
		this.calls.push("stop");
	}
	abort() {
		this.calls.push("abort");
	}
	say(...pieces: string[]) {
		this.onresult?.({ results: pieces.map((t) => [{ transcript: t }]) });
	}
}

class Field implements DraftField {
	constructor(
		public value = "",
		public selectionStart = value.length,
		public selectionEnd = selectionStart,
	) {}
	replace(value: string, caret: number) {
		this.value = value;
		this.selectionStart = this.selectionEnd = caret;
	}
}

function setup(field = new Field()) {
	const states: DictationState[] = [],
		errors: string[] = [];
	const d = new Dictation(
		FakeRecognition,
		() => field,
		{ state: (s) => states.push(s), error: (e) => errors.push(e.message) },
		"en-GB",
		() => 1000,
	);
	FakeRecognition.failStart = false;
	return { d, field, states, errors, rec: () => FakeRecognition.last! };
}

describe("voice dictation & TTS", () => {
	test("dictation lifecycle, errors, and start failure", () => {
		expect(recognitionCtor({})).toBeNull();
		expect(recognitionCtor({ webkitSpeechRecognition: FakeRecognition })).toBe(
			FakeRecognition,
		);
		expect(recognitionCtor({ SpeechRecognition: FakeRecognition })).toBe(
			FakeRecognition,
		);

		const s1 = setup();
		expect(s1.d.start()).toBe(true);
		expect([
			s1.rec().continuous,
			s1.rec().interimResults,
			s1.rec().lang,
			s1.d.startedAt,
		]).toEqual([true, true, "en-GB", 1000]);
		expect(s1.d.start()).toBe(false);
		s1.rec().say("fix the");
		s1.rec().say("fix the bug", " in");
		expect(s1.field.value).toBe("fix the bug in");
		s1.d.stop();
		expect(s1.d.state).toBe("finishing");
		s1.rec().say("fix the bug", " in login");
		s1.rec().onend?.();
		expect(s1.field.value).toBe("fix the bug in login");
		expect(s1.states).toEqual(["listening", "finishing", "idle"]);

		const s2 = setup(new Field("Please now", 6));
		s2.d.start();
		s2.rec().say("check");
		expect([s2.field.value, s2.field.selectionStart]).toEqual([
			"Please check now",
			12,
		]);
		s2.d.commit();
		s2.rec().say("ignored");
		expect(s2.field.value).toBe("Please check now");

		const s3 = setup(new Field("one two three", 4, 7));
		s3.d.start();
		s3.rec().say("2");
		expect(s3.field.value).toBe("one 2 three");
		s3.d.cancel();
		expect([s3.field.value, s3.field.selectionStart, s3.d.state]).toEqual([
			"one two three",
			4,
			"idle",
		]);

		const s4 = setup();
		s4.d.start();
		s4.rec().say("a");
		s4.field.replace("typed", 5);
		s4.rec().say("a b");
		expect([s4.field.value, s4.d.state]).toEqual(["typed", "idle"]);
		s4.d.cancel();
		expect(s4.field.value).toBe("typed");

		const s5 = setup();
		s5.d.start();
		s5.rec().say("done");
		s5.rec().onend?.();
		s5.rec().say("late");
		expect(s5.field.value).toBe("done");

		const e = setup();
		e.d.start();
		e.rec().say("partial");
		e.rec().onerror?.({ error: "not-allowed" });
		expect([e.errors[0], e.field.value, e.d.state]).toEqual([
			"Microphone access was denied",
			"partial",
			"idle",
		]);
		e.d.start();
		e.rec().onerror?.({ error: "aborted" });
		expect(e.errors).toHaveLength(1);
		FakeRecognition.failStart = true;
		e.states.length = 0;
		expect(e.d.start()).toBe(false);
		expect(e.states).toEqual([]);
		for (const [err, want] of [
			["aborted", null],
			["not-allowed", "Microphone access was denied"],
			["service-not-allowed", "Dictation is turned off"],
			["audio-capture", "No microphone found"],
			["network", "Dictation needs a network connection"],
			["language-not-supported", "Dictation doesn't support this language"],
			["something-new", "Dictation stopped"],
		] as const)
			expect(errorText(err)?.message ?? null).toBe(want);
	});

	test("stripMarkdownForSpeech and SpeechPlayer controls", () => {
		expect(
			stripMarkdownForSpeech(
				"## Summary\nFixed [router](https://x) & `auth.ts`.\n```ts\nconst x=1;\n```\n- **Done**: pass.",
			),
		).toBe("Summary Fixed router & auth.ts. code block Done: pass.");
		expect(
			stripMarkdownForSpeech(
				"Set `MAX_RETRY_COUNT` in my_config_file.ts, then 2 * 3 * 4 and `**kw`.",
			),
		).toBe(
			"Set MAX_RETRY_COUNT in my_config_file.ts, then 2 * 3 * 4 and **kw.",
		);
		expect(
			stripMarkdownForSpeech(
				"***Both***, *one*, __two__, _three_, ~~old~~ and **run `a_b` now**",
			),
		).toBe("Both, one, two, three, old and run a_b now");
		expect(
			stripMarkdownForSpeech("word ".repeat(1000)).length,
		).toBeLessThanOrEqual(MAX_SPEECH_CHARS);

		const spoken: SpeechUtteranceLike[] = [];
		let cancelled = 0;
		class FakeUtt implements SpeechUtteranceLike {
			rate = 1;
			voice = null;
			onstart: (() => void) | null = null;
			onend: (() => void) | null = null;
			onerror: (() => void) | null = null;
			constructor(public text: string) {}
		}
		const host: SpeechHost = {
			SpeechSynthesisUtterance: FakeUtt,
			speechSynthesis: {
				speak: (u) => {
					spoken.push(u);
				},
				cancel: () => {
					cancelled++;
				},
				getVoices: () => [
					{ voiceURI: "en-US-samantha", name: "Samantha", lang: "en-US" },
				],
			},
		};
		expect([speechSupported(host), speechSupported({})]).toEqual([true, false]);
		expect([clampSpeechRate(3), clampSpeechRate(0.2)]).toEqual([1.75, 0.75]);
		setVoicePrefs({ autoSpeak: true, rate: 1.25, voiceURI: "en-US-samantha" });
		expect(voicePrefs.value.autoSpeak).toBe(true);

		const player = new SpeechPlayer(() => host);
		expect(player.speak("**Hello** `world`")).toBe(true);
		expect(player.speaking.value).toBe(true);
		expect(spoken[0]).toMatchObject({ text: "Hello world", rate: 1.25 });
		expect(spoken[0]!.voice?.voiceURI).toBe("en-US-samantha");
		spoken[0]!.onend?.();
		expect(player.speaking.value).toBe(false);
		player.speak("Second");
		player.stop();
		expect(player.speaking.value).toBe(false);
		expect(cancelled).toBeGreaterThanOrEqual(2);
	});

	test("auto-speak skips replies that were there before the transcript loaded", () => {
		const old = { id: "old", ts: 10 },
			earlier = { id: "earlier", ts: 5 },
			fresh = { id: "new", ts: 20 };
		expect(replyToSpeak(undefined, null, false, false)).toBeNull();
		expect(replyToSpeak(undefined, old, false, false)).toEqual({
			seen: old,
			speak: false,
		});
		expect(replyToSpeak(undefined, null, false, true)).toEqual({
			seen: null,
			speak: false,
		});
		expect(replyToSpeak(null, fresh, false, true)?.speak).toBe(true);
		expect(replyToSpeak(old, old, false, true)).toBeNull();
		expect(replyToSpeak(old, earlier, false, true)).toBeNull();
		expect(replyToSpeak(old, fresh, true, true)).toBeNull();
		expect(replyToSpeak(old, fresh, false, true)).toEqual({
			seen: fresh,
			speak: true,
		});
	});
});
