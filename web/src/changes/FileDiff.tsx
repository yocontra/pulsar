import { useMemo, useState } from "react";
import { ApiError } from "../api/client.ts";
import type { ChangedFile, ChangesMode } from "../api/types.ts";
import { ContentSkeleton } from "../components/ui/ContentSkeleton.tsx";
import { Btn, Msg } from "../components/ui/kit.tsx";
import { DiffBody, type DiffRow, type DiffSide } from "../render/Diff.tsx";
import { langForPath, useTokens } from "../render/highlight.tsx";
import { useChangeFile } from "./data.ts";
import { parsePatch } from "./patch.ts";
import { ReviewLines } from "./ReviewLines.tsx";

type PatchP = {
	recordedFileLines?: boolean;
	agentId: string;
	oldPath?: string;
	mode: ChangesMode;
	patch: string;
	path: string;
	layout: "split" | "unified";
};

export function PatchView({
	recordedFileLines,
	agentId,
	oldPath,
	mode,
	patch,
	path,
	layout,
}: PatchP) {
	const child = agentId.includes("/sub:");
	const excerpt = child && !recordedFileLines;
	const p = useMemo(() => {
		const parsed = parsePatch(patch);
		if (excerpt) {
			let number = 0;
			for (const item of parsed.items)
				if ("hunk" in item) item.hunk = `Recorded edit ${++number}`;
		}
		return parsed;
	}, [patch, excerpt]);
	const lang = langForPath(path);
	const A = useTokens(p.before, p.before ? lang : null);
	const B = useTokens(p.after, p.after ? lang : null);
	const [selection, select] = useState<{
		side: DiffSide;
		excerpt?: string;
		at: number;
		first: number;
		lines: string[];
	} | null>(null);
	function pick(row: DiffRow, side: DiffSide) {
		const prop = side === "LEFT" ? "oldLine" : "newLine";
		const at = row[prop];
		if (!at) return;
		const index = p.items.indexOf(row);
		let start = index,
			stop = index + 1;
		while (start > 0 && "sign" in p.items[start - 1]!) start--;
		while (stop < p.items.length && "sign" in p.items[stop]!) stop++;
		const rows = (p.items.slice(start, stop) as DiffRow[]).filter(
			(r) => r[prop] !== undefined,
		);
		const header = p.items[start - 1];
		select({
			...(excerpt && header && "hunk" in header && { excerpt: header.hunk }),
			side,
			at,
			first: rows[0]![prop]!,
			lines: rows.map((r) => r.text),
		});
	}
	return (
		<>
			{p.notes.length > 0 && <p className="cv-notes">{p.notes.join(" · ")}</p>}
			{selection && (
				<ReviewLines
					key={`${selection.excerpt ?? ""}:${selection.side}:${selection.at}`}
					agentId={agentId}
					path={selection.side === "LEFT" ? (oldPath ?? path) : path}
					source={`${selection.excerpt ?? (child ? "recorded file edit" : mode === "base" ? "branch vs base" : "working tree")}, ${selection.side === "LEFT" ? "before" : "after"}`}
					{...selection}
					onClose={() => select(null)}
				/>
			)}
			{p.hunks > 0 ? (
				<DiffBody
					items={p.items}
					A={A}
					B={B}
					layout={layout}
					className="cv-diff"
					extras={{
						bothContextGutters: true,
						gutter: (row, side) => {
							const n = side === "LEFT" ? row.oldLine : row.newLine;
							return (
								<Btn
									cls="text-[var(--ds-diff-gutter)] [font:inherit] w-[4ch] flex-none self-start text-right cursor-pointer hover:underline focus-visible:underline"
									aria-label={`Review ${side === "LEFT" ? "old" : "new"} line ${n}`}
									title={excerpt ? "Review excerpt line" : "Review line"}
									onClick={() => pick(row, side)}
								>
									{n}
								</Btn>
							);
						},
					}}
				/>
			) : (
				p.notes.length === 0 && <p className="cv-placeholder">Empty file</p>
			)}
		</>
	);
}

export function FileDiff({
	agentId,
	mode,
	file,
	layout,
	enabled = true,
}: {
	agentId: string;
	mode: ChangesMode;
	file: ChangedFile;
	layout: "split" | "unified";
	enabled?: boolean;
}) {
	const q = useChangeFile(agentId, mode, file, enabled);
	const d = q.data;
	if (file.binary || d?.binary)
		return <Msg cls="cv-placeholder" text="Binary file, not shown." />;
	if (d?.tooLarge)
		return (
			<Msg
				cls="cv-placeholder"
				text="This diff is over 512 KB. Open the file in your editor to see it."
			/>
		);
	if (d?.patch != null)
		return (
			<PatchView
				key={`${agentId}:${file.key}:${mode}`}
				agentId={agentId}
				mode={mode}
				oldPath={file.oldPath}
				patch={d.patch}
				recordedFileLines={d.recordedFileLines}
				path={file.path}
				layout={layout}
			/>
		);
	if (q.error)
		return (
			<Msg
				cls="cv-placeholder"
				text={
					q.error instanceof ApiError && q.error.code === "not_found"
						? "This file has no changes any more."
						: "Couldn't load this diff."
				}
			/>
		);
	if (d && d.patch === null)
		return <Msg cls="cv-placeholder" text="Nothing to show." />;
	return <ContentSkeleton layout="code" label="Loading diff" />;
}
