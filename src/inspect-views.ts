/**
 * `inspect_agent` names shared by the MCP tools (which load nothing from the
 * service at startup) and the service (src/service/inspect.ts).
 */
export const INSPECT_VIEWS = [
	"summary",
	"turns",
	"brief",
	"instructions",
	"files",
	"checkpoints",
] as const;
export type InspectView = (typeof INSPECT_VIEWS)[number];

/**
 * How long a client waits for `view=files`: the patch of a large repository,
 * then (from another machine) every 1 MB part, takes longer than an RPC's
 * usual 30 s.
 */
export const INSPECT_FILES_TIMEOUT_MS = 5 * 60_000;

export interface InspectFile {
	path: string;
	bytes: number;
	lines: number;
}

/** One `agents.inspect` answer. */
export interface InspectResult {
	agent: string;
	name: string;
	view: InspectView;
	text: string;
	/** Pass back as `since` to get only newer events. */
	cursor: string | null;
	files?: InspectFile[];
	/** Source agent's working directory on its machine, when known. */
	cwd?: string | null;
}
