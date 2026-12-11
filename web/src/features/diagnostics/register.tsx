import { lazy } from "../../lib/lazy.tsx";
import {
	registerCommand,
	registerDualPage,
	registerSettingsSection,
} from "../../lib/registry.tsx";
import { navigate } from "../../lib/router.ts";
import { can } from "../../lib/store.ts";

const none = () => <></>;
registerDualPage(
	"diagnostics",
	() =>
		import("./DiagnosticsView.tsx").then((m) => ({
			default: m.DiagnosticsDesktop,
		})),
	() => import("./PhoneView.tsx"),
);
const DesktopSection = lazy<{ close: () => void }>(
	() => import("./Section.tsx"),
	none,
);
const PhoneSection = lazy<object>(() => import("./PhoneSection.tsx"), none);

const offered = () => can("diagnostics");

registerSettingsSection({
	id: "diagnostics",
	title: "Diagnostics",
	when: offered,
	desktop: ({ close }) => <DesktopSection close={close} />,
	phone: () => <PhoneSection />,
});

registerCommand({
	id: "diagnostics.open",
	label: "Diagnostics",
	group: "Go to",
	keywords: [
		"doctor",
		"health",
		"check",
		"version",
		"tailscale",
		"certificate",
	],
	when: offered,
	run: () => navigate({ view: "page", name: "diagnostics" }),
});
