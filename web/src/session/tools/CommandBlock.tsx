import { folderLabel } from "../../../../src/transcripts/command.ts";
import { TerminalBlock } from "../../render/CodeBlock.tsx";

export function CommandBlock({
	command,
	cwd,
	project,
	description,
	output,
	status,
	failed,
	formatCommand = false,
	maxLines,
	className,
}: {
	command: string;
	formatCommand?: boolean;
	cwd?: string | null;
	project?: string | null;
	description?: string;
	output?: string;
	status?: string;
	failed?: boolean;
	maxLines?: number;
	className?: string;
}) {
	return (
		<TerminalBlock
			command={command}
			output={output}
			title={description}
			folder={folderLabel(cwd, project)}
			status={status}
			failed={failed}
			formatCommand={formatCommand}
			maxLines={maxLines}
			className={`ds-cmd${className ? ` ${className}` : ""}`}
		/>
	);
}
