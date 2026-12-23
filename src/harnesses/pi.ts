import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { cliUndo, piPackageIsCurrent } from "../setup-kit/actions.ts";
import {
	exists,
	listDir,
	readJsonc,
	runCli,
	tryCli,
	which,
} from "../setup-kit/files.ts";
import { piTurnFailed } from "../transcripts/turn-outcome.ts";
import { verifyPiChildTranscript } from "./pi-child-transcript.ts";
import { piAgentDir } from "./pi-paths.ts";
import { piStyleActivity, piStyleModel } from "./pi-session-metadata.ts";
import { locatePiStyle, piSessionLog, piStyleResume } from "./pi-sessions.ts";
import { parsePi } from "./pi-transcript.ts";
import { piIdent } from "./simple-ident.ts";
import { standaloneSessions } from "./standalone.ts";
import type { HarnessDriver } from "./types.ts";

export const pi: HarnessDriver = {
	...piIdent,
	...piStyleResume("pi"),
	scan: {
		discoveryOnly: true,
		intervalMs: 10000,
		sessions: async (known) => ({
			sessions: await standaloneSessions("pi", known),
			partial: true as const,
		}),
	},
	activity: piStyleActivity,
	model: piStyleModel,
	subagents: {
		list: async () => [],
		async transcript(parent, child) {
			const path = await verifyPiChildTranscript(
				parent,
				child.sessionId,
				child.file,
			);
			return path ? { source: { kind: "file", path }, parse: parsePi } : null;
		},
	},

	transcript: {
		locate: (agent) => locatePiStyle("pi", agent),
		parse: parsePi,
		turnFailed: piTurnFailed,
	},

	sessionLog: (agent) => piSessionLog("pi", agent),

	setup: {
		detect: (path) => !!which("pi", path) || exists(piAgentDir("pi")),
		configured: () =>
			JSON.stringify(
				readJsonc(join(piAgentDir("pi"), "settings.json")) ?? {},
			).includes("pulsar"),
		plan: (ctx) => [
			{
				client: "pi",
				kind: "extension",
				describe: `pi install ${ctx.installDir.replace(homedir(), "~")} (extension: push delivery, MCP tools, skill)`,
				apply: () => {
					const root = dirname(ctx.installDir);
					for (const entry of listDir(root)) {
						const path = join(root, entry);
						if (path !== ctx.installDir) tryCli("pi", ["remove", path]);
					}
					runCli("pi", ["install", ctx.installDir]);
				},
				undo: cliUndo("pi", ["remove", ctx.installDir]),
				check: () => piPackageIsCurrent(piAgentDir("pi"), ctx.installDir),
			},
		],
	},
};
