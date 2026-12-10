/**
 * What a permission prompt asks, per tool: Bash as its description then the
 * highlighted command, Edit/Write as a diff, Read as a path, WebFetch as a
 * URL and prompt, MCP tools as JSON. Every view runs under MarkHidden, so
 * control, zero-width and bidi characters stay visible as red tags inside
 * the highlighting. Every input key is shown: the keys a view does not
 * render go to the "Other arguments" list, exactly.
 */
import { lazy, type ReactNode, Suspense } from "react";
import { InlineCode, langForPath, MarkHidden } from "../session/highlight.tsx";
import { Exact, Marked } from "./exact.tsx";

const Diff = lazy(() =>
	import("../session/Diff.tsx").then((m) => ({ default: m.Diff })),
);

type Input = Record<string, unknown>;
const str = (v: unknown) => (typeof v === "string" ? v : null);

interface View {
	/** The lead line (Bash's description). */
	lead?: string | null;
	body: ReactNode;
	/** Keys the view shows; the rest are listed exactly. */
	used: string[];
}

function Code({ code, lang }: { code: string; lang: string }) {
	return (
		<pre className="ds-ap-code m-0 px-3 py-2.5 rounded-[var(--ds-radius-md)] bg-[var(--ds-code-bg)] shadow-[inset_0_0_0_1px_var(--ds-code-border)] font-mono text-[length:var(--ds-text-code)] leading-[var(--ds-text-code-lh)] text-[var(--ds-syn-fg)] whitespace-pre-wrap [overflow-wrap:anywhere] max-h-80 overflow-y-auto [unicode-bidi:isolate] [direction:ltr] [&_code]:[font:inherit] [&_code]:bg-transparent [&_code]:p-0">
			<InlineCode code={code} lang={lang} />
		</pre>
	);
}

function PathLine({ label, value }: { label: string; value: string }) {
	return (
		<p className="flex items-baseline gap-2 m-0 min-w-0">
			<span className="flex-none text-[var(--ds-text-3)] text-[length:var(--ds-text-footnote)]">
				{label}
			</span>
			<code className="min-w-0 font-mono text-[length:var(--ds-text-code)] leading-[1.4] [overflow-wrap:anywhere] [unicode-bidi:isolate] [direction:ltr]">
				<Marked text={value} />
			</code>
		</p>
	);
}

function DiffView({
	path,
	before,
	after,
}: {
	path: string;
	before: string;
	after: string;
}) {
	return (
		<Suspense fallback={<Code code={after} lang="text" />}>
			<Diff
				before={before}
				after={after}
				lang={langForPath(path)}
				className="max-h-[360px] overflow-auto"
			/>
		</Suspense>
	);
}

function viewFor(tool: string, input: Input): View | null {
	const path =
		str(input.file_path) ??
		str(input.notebook_path) ??
		str(input.Path) ??
		str(input.TargetFile) ??
		str(input.AbsolutePath) ??
		str(input.path);
	switch (tool) {
		case "Bash": {
			const command = str(input.command);
			if (command === null) return null;
			return {
				lead: str(input.description),
				body: <Code code={command} lang="bash" />,
				used: ["command", "description"],
			};
		}
		case "run_command": {
			const command = str(input.CommandLine);
			if (command === null) return null;
			const cwd = str(input.Cwd);
			return {
				lead: str(input.toolSummary),
				body: (
					<>
						<Code code={command} lang="bash" />
						{cwd && <PathLine label="In" value={cwd} />}
					</>
				),
				used: ["CommandLine", "toolSummary", "Cwd"],
			};
		}
		case "Edit": {
			const before = str(input.old_string);
			const after = str(input.new_string);
			if (!path || before === null || after === null) return null;
			return {
				body: (
					<>
						<PathLine label="File" value={path} />
						<DiffView path={path} before={before} after={after} />
					</>
				),
				used: ["file_path", "old_string", "new_string"],
			};
		}
		case "edit_file":
		case "replace_file_content":
		case "multi_replace_file_content": {
			if (!path) return null;
			const singleBefore = str(input.Target) ?? str(input.TargetContent);
			const singleAfter =
				str(input.Replacement) ?? str(input.ReplacementContent);
			const rawList = Array.isArray(input.Edits)
				? input.Edits
				: Array.isArray(input.ReplacementChunks)
					? input.ReplacementChunks
					: null;
			const chunks = rawList
				?.map((item) => {
					const obj =
						item && typeof item === "object"
							? (item as Record<string, unknown>)
							: null;
					const before = str(obj?.Target) ?? str(obj?.TargetContent);
					const after = str(obj?.Replacement) ?? str(obj?.ReplacementContent);
					return before !== null && after !== null ? { before, after } : null;
				})
				.filter((c): c is { before: string; after: string } => c !== null);
			const diffs =
				singleBefore !== null && singleAfter !== null
					? [{ before: singleBefore, after: singleAfter }]
					: chunks?.length && chunks.length === rawList?.length
						? chunks
						: null;
			if (!diffs) return null;
			return {
				body: (
					<>
						<PathLine label="File" value={path} />
						{diffs.map((d, i) => (
							<DiffView key={i} path={path} before={d.before} after={d.after} />
						))}
					</>
				),
				used: [
					"Path",
					"TargetFile",
					"path",
					...(singleBefore !== null
						? ["Target", "Replacement", "TargetContent", "ReplacementContent"]
						: [Array.isArray(input.Edits) ? "Edits" : "ReplacementChunks"]),
				],
			};
		}
		case "Write": {
			const content = str(input.content);
			if (!path || content === null) return null;
			return {
				body: (
					<>
						<PathLine label="New file" value={path} />
						<DiffView path={path} before="" after={content} />
					</>
				),
				used: ["file_path", "content"],
			};
		}
		case "write_file":
		case "write_to_file": {
			const content = str(input.Content) ?? str(input.CodeContent);
			if (!path || content === null) return null;
			return {
				body: (
					<>
						<PathLine label="New file" value={path} />
						<DiffView path={path} before="" after={content} />
					</>
				),
				used: ["Path", "TargetFile", "path", "Content", "CodeContent"],
			};
		}
		case "MultiEdit": {
			const edits = Array.isArray(input.edits)
				? (input.edits as { old_string?: unknown; new_string?: unknown }[])
				: null;
			if (
				!path ||
				!edits?.every(
					(e) =>
						typeof e?.old_string === "string" &&
						typeof e?.new_string === "string" &&
						Object.keys(e).every((k) =>
							["old_string", "new_string"].includes(k),
						),
				)
			)
				return null;
			return {
				body: (
					<>
						<PathLine label="File" value={path} />
						{edits.map((e, i) => (
							<DiffView
								key={i}
								path={path}
								before={e.old_string as string}
								after={e.new_string as string}
							/>
						))}
					</>
				),
				used: ["file_path", "edits"],
			};
		}
		case "Read":
		case "NotebookRead": {
			if (!path) return null;
			return {
				body: <PathLine label="File" value={path} />,
				used: ["file_path", "notebook_path"],
			};
		}
		case "read_file":
		case "view_file": {
			if (!path) return null;
			return {
				body: <PathLine label="File" value={path} />,
				used: ["Path", "AbsolutePath", "path"],
			};
		}
		case "WebFetch": {
			const url = str(input.url);
			if (!url) return null;
			const prompt = str(input.prompt);
			return {
				body: (
					<>
						<PathLine label="URL" value={url} />
						{prompt !== null && (
							<p className="ds-ap-prose">
								<Marked text={prompt} />
							</p>
						)}
					</>
				),
				used: ["url", "prompt"],
			};
		}
		case "WebSearch": {
			const q = str(input.query);
			if (!q) return null;
			return {
				body: <PathLine label="Search" value={q} />,
				used: ["query"],
			};
		}
		case "Grep":
		case "Glob": {
			const pattern = str(input.pattern);
			if (pattern === null) return null;
			const where = str(input.path);
			return {
				body: (
					<>
						<PathLine label="Pattern" value={pattern} />
						{where && <PathLine label="In" value={where} />}
					</>
				),
				used: ["pattern", "path"],
			};
		}
		case "pulsar.manage_agent": {
			const action = str(input.action);
			if (!action) return null;
			const target = str(input.target);
			const cwd = str(input.cwd);
			const prompt = str(input.prompt);
			const pills: { key: string; label: string; value: string }[] = [];
			const addStr = (key: string, label: string) => {
				const v = str(input[key]);
				if (v) pills.push({ key, label, value: v });
			};
			addStr("harness", "harness");
			addStr("profile", "profile");
			addStr("branch", "branch");
			addStr("ref", "ref");
			addStr("label", "label");
			if (typeof input.worktree === "boolean")
				pills.push({
					key: "worktree",
					label: "worktree",
					value: input.worktree ? "yes" : "no",
				});
			if (typeof input.copyEnv === "boolean")
				pills.push({
					key: "copyEnv",
					label: "copyEnv",
					value: input.copyEnv ? "yes" : "no",
				});
			addStr("mode", "mode");
			const dangerAction =
				action === "stop" || action === "archive" || action === "restore";
			const used = [
				"action",
				...(target ? ["target"] : []),
				...(cwd ? ["cwd"] : []),
				...pills.map((p) => p.key),
				...(prompt !== null ? ["prompt"] : []),
			];
			return {
				body: (
					<>
						<div className="flex flex-wrap items-center gap-2">
							<span
								className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-semibold ${
									dangerAction
										? "bg-[var(--ds-danger-soft)] text-[var(--ds-danger-text)]"
										: "bg-[var(--ds-primary-soft)] text-[var(--ds-primary)]"
								}`}
							>
								<Marked text={action} />
							</span>
							{pills.map((p) => (
								<span
									key={p.key}
									className="inline-flex items-center gap-1 rounded-md border border-[var(--ds-control-border)] bg-[var(--ds-control)] px-2 py-0.5 text-xs text-[var(--ds-text-2)]"
								>
									<span>{p.label}:</span>
									<strong className="font-medium text-[var(--ds-text)]">
										<Marked text={p.value} />
									</strong>
								</span>
							))}
						</div>
						{target && <PathLine label="Target" value={target} />}
						{cwd && <PathLine label="Folder" value={cwd} />}
						{prompt !== null && (
							<p className="m-0 text-[var(--ds-text-2)] whitespace-pre-wrap [overflow-wrap:anywhere] rounded-md border border-[var(--ds-border)] bg-[var(--ds-surface-2)] p-2.5">
								<Marked text={prompt} />
							</p>
						)}
					</>
				),
				used,
			};
		}
	}
	if (tool.startsWith("mcp__") && Object.keys(input).length)
		return {
			body: <Code code={JSON.stringify(input, null, 2)} lang="json" />,
			used: Object.keys(input),
		};
	return null;
}

/** The tool's input: its own view when it has one, then any other keys exactly. */
export function ToolInput({ tool, input }: { tool: string; input: Input }) {
	const view = viewFor(tool, input);
	const rest = Object.entries(input).filter(([k]) => !view?.used.includes(k));
	return (
		<MarkHidden.Provider value>
			{view?.lead && (
				<p className="ds-ap-lead m-0 text-[length:var(--ds-text-headline)] font-medium leading-[1.4] [overflow-wrap:anywhere]">
					<Marked text={view.lead} />
				</p>
			)}
			{view?.body}
			{rest.length > 0 && (
				<dl className="flex flex-col gap-2 m-0">
					{rest.map(([k, v]) => (
						<div key={k}>
							<dt className="m-0 mb-1 font-mono font-medium text-[length:var(--ds-text-footnote)] leading-[1.3] text-[var(--ds-text-2)]">
								<Marked text={k} />
							</dt>
							<dd className="m-0">
								<Exact value={v} />
							</dd>
						</div>
					))}
				</dl>
			)}
		</MarkHidden.Provider>
	);
}
