import type { ChangedFile } from "../api/types.ts";
import { num } from "../lib/format.ts";
import { STATUS_LABEL, STATUS_LETTER, splitPath } from "./model.ts";

/** The git status letter; `word` also prints the status in words. */
export function StatusMark({
	file,
	word = false,
}: {
	file: ChangedFile;
	word?: boolean;
}) {
	return (
		<span
			className={`cv-status s-${file.status}${word ? " has-word" : ""}`}
			title={word ? undefined : STATUS_LABEL[file.status]}
		>
			<span aria-hidden="true">{STATUS_LETTER[file.status]}</span>
			<span className={word ? "cv-status-word" : "ds-sr"}>
				{STATUS_LABEL[file.status]}
			</span>
		</span>
	);
}

export function Dir({ dir }: { dir: string }) {
	if (!dir) return null;
	return (
		<span className="cv-dir">
			<bdi>{dir.replace(/\/$/, "")}</bdi>
		</span>
	);
}

export function Counts({ file }: { file: ChangedFile }) {
	if (file.binary) return <span className="cv-counts muted">binary</span>;
	if (file.added === null && file.removed === null) return null;
	return (
		<span className="cv-counts">
			<span className="ds-sr">
				{file.added ?? 0} added, {file.removed ?? 0} removed
			</span>
			{!!file.added && (
				<span className="add" aria-hidden="true">
					+{num(file.added)}
				</span>
			)}
			{!!file.removed && (
				<span className="del" aria-hidden="true">
					−{num(file.removed)}
				</span>
			)}
		</span>
	);
}

export function FileList({
	files,
	selected,
	reviewed,
	onSelect,
	label,
}: {
	files: ChangedFile[];
	selected?: string | null;
	reviewed?: (file: ChangedFile) => boolean;
	onSelect: (f: ChangedFile) => void;
	label: string;
}) {
	return (
		<ul className="list-none m-0 p-0" aria-label={label}>
			{files.map((f) => {
				const { dir, name } = splitPath(f.path);
				const current = f.path === selected;
				return (
					<li key={f.path}>
						<button
							type="button"
							className={`cv-file${current ? " current" : ""}`}
							aria-current={current ? "true" : undefined}
							data-path={f.path}
							title={f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}
							onClick={() => onSelect(f)}
						>
							<StatusMark file={f} />
							<span className="cv-name">
								<span className="cv-base">{name}</span>
								<Dir dir={dir} />
							</span>
							{reviewed?.(f) && (
								<span className="flex-none" role="img" aria-label="Reviewed">
									✓
								</span>
							)}
							<Counts file={f} />
						</button>
					</li>
				);
			})}
		</ul>
	);
}
