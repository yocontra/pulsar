import type { ComponentType } from "react";
import { lazy } from "../../lib/lazy.tsx";
import { type ComposerSlotProps, registerSlot } from "../../lib/registry.tsx";

const Mic = lazy<ComposerSlotProps>(
	() =>
		import("./voice.tsx").then((m) => ({
			default: m.MicButton as ComponentType<ComposerSlotProps>,
		})),
	() => <></>,
);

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
