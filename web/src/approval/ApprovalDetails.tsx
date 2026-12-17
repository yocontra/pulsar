import { FolderIcon, GitBranchIcon } from "lucide-react";
import { Fragment } from "react";
import type { Approval } from "../api/types.ts";
import { AgentAvatar } from "../components/ui/agent-avatar.tsx";
import { Exact, Marked } from "./exact.tsx";
import { ToolInput } from "./ToolInput.tsx";

export { Exact, Marked };

export function projectName(
	project: string | null | undefined,
	cwd: string | null | undefined,
): string | null {
	if (project) return project;
	const base = cwd
		?.replace(/[\\/]+$/, "")
		.split(/[\\/]/)
		.pop();
	return base || null;
}

export function WhereLine({
	project,
	cwd,
	branch,
	className = "ds-ap-meta flex flex-wrap items-center gap-x-3.5 gap-y-1 m-0 text-[var(--ds-text-2)] text-[length:var(--ds-text-secondary)] leading-[var(--ds-text-secondary-lh)]",
}: {
	project: string | null | undefined;
	cwd: string | null | undefined;
	branch: string | null | undefined;
	className?: string;
}) {
	const name = projectName(project, cwd);
	if (!name && !branch) return null;
	return (
		<p className={className}>
			{name && (
				<span
					className="inline-flex items-center gap-[5px] min-w-0 [overflow-wrap:anywhere] [&_svg]:flex-none [&_svg]:size-3.5 [&_svg]:text-[var(--ds-text-3)]"
					title={cwd ?? undefined}
				>
					<FolderIcon aria-hidden="true" />
					<Marked text={name} />
				</span>
			)}
			{branch && (
				<span className="inline-flex items-center gap-[5px] min-w-0 [overflow-wrap:anywhere] [&_svg]:flex-none [&_svg]:size-3.5 [&_svg]:text-[var(--ds-text-3)]">
					<GitBranchIcon aria-hidden="true" />
					<Marked text={branch} />
				</span>
			)}
		</p>
	);
}

export function ApprovalDetails({
	approval: ap,
	agent,
	variant,
	showRules = true,
	readOnly = false,
}: {
	approval: Approval;
	agent: {
		name: string;
		machine?: string | null;
		harness?: string | null;
		project?: string | null;
	};
	variant: "phone" | "desktop";
	showRules?: boolean;
	readOnly?: boolean;
}) {
	const rules = ap.sessionRules?.length && !readOnly ? ap.sessionRules : null;
	const { acpPermissionOptions, sessionRuleWarning, ...details } = ap.input;
	const acp = Array.isArray(acpPermissionOptions);
	return (
		<div
			className={`ds-approval ds-approval--${variant} flex flex-col gap-[var(--ds-space-3)] font-sans text-[length:var(--ds-text-body)] leading-[var(--ds-text-body-lh)] text-[var(--ds-text)] min-w-0`}
		>
			<p className="flex items-center gap-2 m-0 text-[var(--ds-text-2)] [overflow-wrap:anywhere] [&>:first-child]:flex-none">
				<AgentAvatar harness={agent.harness} size="xs" />
				<span>
					<span className="text-[var(--ds-text)] font-semibold">
						<Marked text={agent.name} />
					</span>{" "}
					on <Marked text={agent.machine ?? "?"} />{" "}
					{readOnly ? "asks to run" : "wants to run"}{" "}
					<strong className="text-[var(--ds-text)] font-semibold">
						<Marked text={ap.tool} />
					</strong>
				</span>
			</p>

			<section
				className="flex flex-col gap-[var(--ds-space-2)] min-w-0"
				aria-label="Exactly what it runs"
				title={readOnly ? undefined : `Input ${ap.inputHash}`}
			>
				<ToolInput tool={ap.tool} input={acp ? details : ap.input} />
			</section>

			<WhereLine project={agent.project} cwd={ap.cwd} branch={ap.branch} />

			{showRules && rules && (
				<p className="m-0 text-[var(--ds-text-3)] text-[length:var(--ds-text-footnote)] leading-[var(--ds-text-footnote-lh)] [&_code]:font-mono [&_code]:text-[length:var(--ds-text-footnote)] [&_code]:leading-[1.3] [&_code]:text-[var(--ds-text-2)] [&_code]:[overflow-wrap:anywhere]">
					{acp ? "Always allow uses" : "Allow for session adds"}{" "}
					{rules.map((r, i) => (
						<Fragment key={i}>
							{i ? ", " : ""}
							<code>
								<Marked text={r} />
							</code>
						</Fragment>
					))}
				</p>
			)}
		</div>
	);
}
