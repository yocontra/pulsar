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
] as const;
export type InspectView = (typeof INSPECT_VIEWS)[number];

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
}
