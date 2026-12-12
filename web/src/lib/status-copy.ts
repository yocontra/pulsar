import {
	CircleAlertIcon,
	PowerOffIcon,
	UserRoundXIcon,
	WifiOffIcon,
} from "lucide-react";
import type { FailureKind } from "../api/client.ts";

export const FAILURE_ICONS = {
	offline: WifiOffIcon,
	"daemon-down": PowerOffIcon,
	forbidden: UserRoundXIcon,
	http: CircleAlertIcon,
} as const;

export const FAILURE_COPY: Record<
	FailureKind,
	{
		title: string;
		body: string;
		moreLabel: string;
		bullets?: readonly string[];
		command?: string;
		note?: string;
	}
> = {
	offline: {
		title: "",
		body: "",
		moreLabel: "What to check",
		bullets: [
			"Open the Tailscale app and check that it's connected.",
			"Use the same Tailscale account as your machines.",
			"If a laptop served this page, it may be asleep. Open another machine's address.",
		],
	},
	"daemon-down": {
		title: "Pulsar isn't running on that machine",
		body: "Tailscale answered, but Pulsar on that machine didn't.",
		moreLabel: "How to fix it",
		command: "pulsar doctor\npulsar setup",
		note: "Messages you send from another node wait until it's back.",
	},
	forbidden: {
		title: "Wrong Tailscale account",
		body: "These machines belong to another Tailscale user.",
		moreLabel: "How to fix it",
		note: "Switch accounts in the Tailscale app, then retry.",
	},
	http: {
		title: "Something went wrong",
		body: "Pulsar returned an error. Try again in a moment.",
		moreLabel: "Error details",
	},
};

export const FIRST_RUN_STEPS = [
	{
		n: 1,
		lead: "Set up each machine.",
		bodyPrefix: "On each machine, run ",
		code: "npx pulsar setup",
		bodySuffix: " and turn on the agent mesh.",
	},
	{
		n: 2,
		lead: "Restart your agents.",
		body: "Claude Code, Codex, OpenCode, Google Antigravity, pi, or omp show up here automatically. For Kiro CLI, run pulsar acp kiro.",
	},
	{
		n: 3,
		lead: "That's it.",
		body: "Machines on your Tailscale account join automatically. No codes, no pairing.",
	},
] as const;
