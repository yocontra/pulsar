import { useMemo } from "react";
import { Streamdown } from "streamdown";
import { CodeBlock } from "../../render/CodeBlock.tsx";
import { FileRefAgent } from "../../render/file-ref.tsx";
import { components, rehypePlugins } from "../../render/streamdown.tsx";

const MAX_CSV_ROWS = 500;

export function parseCsv(
	text: string,
	delimiter: "," | "\t" = ",",
	maxRows = MAX_CSV_ROWS,
): { rows: string[][]; truncated: boolean } {
	const rows: string[][] = [];
	let row: string[] = [];
	let cell = "";
	let quoted = false;
	let truncated = false;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i]!;
		if (quoted) {
			if (ch === '"') {
				if (text[i + 1] === '"') {
					cell += '"';
					i++;
				} else quoted = false;
			} else cell += ch;
			continue;
		}
		// A quote opens a cell only at its start: 5" is text.
		if (ch === '"' && !cell.trim()) {
			quoted = true;
		} else if (ch === delimiter) {
			row.push(cell);
			cell = "";
		} else if (ch === "\n" || ch === "\r") {
			if (ch === "\r" && text[i + 1] === "\n") i++;
			row.push(cell);
			cell = "";
			if (row.length > 1 || row[0] !== "") {
				if (rows.length >= maxRows) {
					truncated = true;
					break;
				}
				rows.push(row);
			}
			row = [];
		} else cell += ch;
	}
	if (!truncated && (cell !== "" || row.length > 0)) {
		row.push(cell);
		rows.push(row);
	}
	return { rows, truncated };
}

export function CsvTablePreview({
	text,
	delimiter = ",",
}: {
	text: string;
	delimiter?: "," | "\t";
}) {
	const { rows, truncated } = useMemo(
		() => parseCsv(text, delimiter),
		[text, delimiter],
	);
	if (!rows.length)
		return <p className="ds-muted m-0 py-4 text-center">Empty table.</p>;
	const [head, ...body] = rows;
	const cols = Math.max(...rows.map((r) => r.length));
	return (
		<div className="min-w-0">
			<div className="overflow-x-auto rounded-[var(--ds-radius-md)] border border-[var(--ds-border)] bg-[var(--ds-surface)]">
				<table className="w-full border-collapse text-left text-[length:var(--ds-text-secondary)]">
					<thead>
						<tr>
							{Array.from({ length: cols }, (_, i) => (
								<th
									key={i}
									scope="col"
									className="whitespace-nowrap border-b border-[var(--ds-border)] bg-[var(--ds-surface-2)] px-3 py-2 font-semibold text-[var(--ds-text)]"
								>
									{head![i] ?? ""}
								</th>
							))}
						</tr>
					</thead>
					<tbody>
						{body.map((r, ri) => (
							<tr
								key={ri}
								className="border-t border-[var(--ds-hairline,var(--ds-border))]"
							>
								{Array.from({ length: cols }, (_, ci) => (
									<td
										key={ci}
										className="max-w-[280px] truncate px-3 py-1.5 text-[var(--ds-text-2)]"
										title={r[ci] ?? ""}
									>
										{r[ci] ?? ""}
									</td>
								))}
							</tr>
						))}
					</tbody>
				</table>
			</div>
			{truncated && (
				<p className="ds-muted mt-2 mb-0 text-xs" role="status">
					Showing the first {MAX_CSV_ROWS} rows. Switch to Source to view the
					rest.
				</p>
			)}
		</div>
	);
}

export function MarkdownFilePreview({
	text,
	agentId,
	cwd,
}: {
	text: string;
	agentId: string;
	cwd?: string | null;
}) {
	return (
		<FileRefAgent.Provider value={{ id: agentId, cwd }}>
			<div className="ds-conv max-w-[820px] rounded-[var(--ds-radius-md)] border border-[var(--ds-border)] bg-[var(--ds-surface)] px-5 py-4">
				<Streamdown rehypePlugins={rehypePlugins} components={components}>
					{text}
				</Streamdown>
			</div>
		</FileRefAgent.Provider>
	);
}

/** Changes only the space between the tokens: a parsed number loses digits. */
function formatJson(text: string): string {
	JSON.parse(text);
	const tokens =
		text.match(/"(?:[^"\\]+|\\.)*"|[{}[\],:]|[^\s{}[\],:"]+/g) ?? [];
	let out = "";
	let depth = 0;
	const line = () => `\n${"  ".repeat(depth)}`;
	tokens.forEach((t, i) => {
		if (t === "{" || t === "[") {
			depth++;
			out += /^[}\]]$/.test(tokens[i + 1]!) ? t : t + line();
		} else if (t === "}" || t === "]") {
			depth--;
			out += /^[{[]$/.test(tokens[i - 1]!) ? t : line() + t;
		} else if (t === ",") out += t + line();
		else if (t === ":") out += ": ";
		else out += t[0] === '"' ? JSON.stringify(JSON.parse(t)) : t;
	});
	return out;
}

export function JsonFilePreview({ text }: { text: string }) {
	const formatted = useMemo(() => {
		try {
			return formatJson(text);
		} catch {
			return null;
		}
	}, [text]);
	if (formatted === null) return null;
	return (
		<CodeBlock code={formatted} lang="json" className="ds-markdown-code" />
	);
}
