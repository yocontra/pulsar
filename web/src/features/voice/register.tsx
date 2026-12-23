import { type ComponentType, lazy as reactLazy } from "react";
import { lazy } from "../../lib/lazy.tsx";
import {
	type ComposerSlotProps,
	registerSlot,
	type SlotProps,
} from "../../lib/registry.tsx";

const Mic = lazy<ComposerSlotProps>(
	() =>
		import("./voice.tsx").then((m) => ({
			default: m.MicButton as ComponentType<ComposerSlotProps>,
		})),
	() => <></>,
);

registerSlot("session.voice", {
	id: "voice.reply",
	component: reactLazy<ComponentType<SlotProps["session.voice"]>>(() =>
		import("./voice.tsx").then((m) => ({
			default: m.VoiceReplyControls,
		})),
	),
});

if (
	typeof window !== "undefined" &&
	("SpeechRecognition" in window || "webkitSpeechRecognition" in window)
) {
	registerSlot("composer.left", {
		id: "composer.voice",
		order: -5,
		component: (p: ComposerSlotProps) => (p.compact ? null : <Mic {...p} />),
	});
	registerSlot("composer.end", {
		id: "composer.voice-phone",
		component: (p: ComposerSlotProps) => (p.compact ? <Mic {...p} /> : null),
	});
}
