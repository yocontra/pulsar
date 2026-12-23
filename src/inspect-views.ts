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

export const INSPECT_LIMITS = {
	summary: 2048,
	turns: 8192,
	brief: 4096,
	instructions: 1024,
	read: 8192,
	readChars: 2 * 1024 * 1024,
	maxTurns: 10,
	defaultTurns: 3,
} as const;

export interface InspectTarget {
	id: string;
	name: string;
	harness: string;
	machine: string;
	cwd: string | null;
	state: string;
	stateSince?: number | null;
	activity?: string | null;
	parent?: string | null;
	handedOffTo?: string | null;
}

export function cutMiddle(text: string, max: number): string {
	if (text.length <= max) return text;
	const note = (n: number) => ` … [${n} characters cut] … `;
	const room = Math.max(0, max - note(text.length).length);
	const head = Math.ceil(room / 2);
	const tail = Math.floor(room / 2);
	return `${text.slice(0, head)}${note(text.length - head - tail)}${text.slice(text.length - tail)}`;
}
