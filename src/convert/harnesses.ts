import type { Format } from "./txcript.ts";

const FORMATS: Readonly<Record<string, Format>> = {
	claude: "claude_code",
	codex: "codex",
	pi: "pi",
	omp: "pi",
};

export const formatOf = (harness: string): Format | undefined =>
	Object.hasOwn(FORMATS, harness) ? FORMATS[harness] : undefined;

/** Pulsar converts conversations between these harnesses, in all directions. */
export const canConvert = (harness: string) => !!formatOf(harness);
