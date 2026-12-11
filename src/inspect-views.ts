export const INSPECT_VIEWS = [
	"summary",
	"turns",
	"brief",
	"instructions",
	"files",
	"checkpoints",
] as const;
export type InspectView = (typeof INSPECT_VIEWS)[number];

export const INSPECT_FILES_TIMEOUT_MS = 5 * 60_000;

export interface InspectFile {
	path: string;
	bytes: number;
	lines: number;
}

export interface InspectResult {
	agent: string;
	name: string;
	view: InspectView;
	text: string;
	cursor: string | null;
	files?: InspectFile[];
	cwd?: string | null;
}
