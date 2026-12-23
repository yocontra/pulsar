import { MessageResponse } from "../../components/ai-elements/message.tsx";
import { CodeBlock } from "../CodeBlock.tsx";
import type { Cell } from "./notebook.ts";

export default function NotebookCells({
	cells,
	lang = "python",
	mode,
}: {
	cells: Cell[];
	lang?: string;
	mode?: string;
}) {
	return (
		<ol className="ds-nb list-none m-0 p-0 ds-stack gap-2">
			{cells.map((c, i) => (
				<li key={c.id ?? i} className={`ds-nb-cell t-${c.type}`}>
					<div className="flex items-center gap-2 mx-0.5 mb-1 text-[var(--ds-text-3)] text-[length:var(--ds-text-footnote)]">
						<span className="ds-pill bg-[var(--ds-surface-2)] text-[var(--ds-text-2)] font-medium">
							{c.type === "markdown"
								? "Markdown"
								: c.type === "raw"
									? "Raw"
									: "Code"}
						</span>
						{c.id && <span className="mono">{c.id}</span>}
						{mode && mode !== "replace" && (
							<span className="ds-pill ds-tone-primary font-medium">
								{mode === "insert"
									? "New cell"
									: mode === "delete"
										? "Deleted"
										: mode}
							</span>
						)}
					</div>
					{mode === "delete" ? null : c.type === "markdown" ? (
						<div className="px-3 py-1.5 rounded-[var(--ds-radius-sm)] shadow-[inset_0_0_0_1px_var(--ds-border)]">
							<MessageResponse>{c.source}</MessageResponse>
						</div>
					) : (
						<CodeBlock
							code={c.source}
							lang={c.type === "code" ? lang : null}
							header={false}
							maxLines={20}
						/>
					)}
				</li>
			))}
		</ol>
	);
}
