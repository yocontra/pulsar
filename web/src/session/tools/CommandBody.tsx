import { ChevronDownIcon } from "lucide-react";
import { useContext, useMemo, useState } from "react";
import {
	type CommandRun,
	commandRun,
	isShell,
	isTool,
	scriptResult,
	type ToolStep,
} from "../../../../src/transcripts/command.ts";
import {
	describeCall,
	type ToolKind,
} from "../../../../src/transcripts/describe.ts";
import { addAgentDraftText } from "../../lib/composer-draft.ts";
import { duration } from "../../lib/format.ts";
import { CodeBlock } from "../../render/CodeBlock.tsx";
import { CommandDraft } from "../CommandDraft.ts";
import {
	type BodyProps,
	CodeBody,
	ShellBody,
	StateNote,
	shellOutput,
	shellStatus,
	default as ToolBody,
} from "./bodies.tsx";
import { CommandBlock } from "./CommandBlock.tsx";

export function CommandBody(p: BodyProps) {
	const run = useMemo(() => commandRun(p.name, p.input), [p.name, p.input]);
	if (!run)
		return typeof p.input === "string" ? (
			<CodeBody {...p} />
		) : (
			<ShellBody {...p} />
		);
	return (
		<>
			{run.script ? (
				<ScriptRun run={run} p={p} />
			) : (
				<SingleRun run={run} p={p} />
			)}
			{p.retryable && (
				<RetryDraft run={run} input={p.input} cwd={p.callCwd ?? p.agentCwd} />
			)}
		</>
	);
}

function RetryDraft({
	run,
	input,
	cwd,
}: {
	run: CommandRun;
	input: unknown;
	cwd?: string | null;
}) {
	const target = useContext(CommandDraft);
	const [status, setStatus] = useState("");
	if (!target) return null;
	const step = run.steps[0];
	const fields = input as {
		command?: unknown;
		cmd?: unknown;
		action?: { command?: unknown };
	} | null;
	const source = fields?.command ?? fields?.cmd ?? fields?.action?.command;
	const command =
		run.script?.code ??
		(Array.isArray(source)
			? JSON.stringify(source)
			: step && isShell(step)
				? step.cmd
				: "");
	const workdir = step && isShell(step) ? (step.cwd ?? cwd) : cwd;
	if (!command.trim()) return null;
	return (
		<div className="ds-tool-note">
			<button
				type="button"
				className="ds-btn is-sm"
				disabled={status === "Added to draft"}
				onClick={() => {
					const quote = command
						.split("\n")
						.map((line) => `    ${line}`)
						.join("\n");
					const location = workdir && !run.script ? ` in ${workdir}` : "";
					const argumentsNote = Array.isArray(source)
						? " with these arguments"
						: "";
					const error = addAgentDraftText(
						target.id,
						`Retry the interrupted ${run.script ? "script" : "command"}${location}${argumentsNote}:\n\n${quote}`,
						target.viaParent,
					);
					setStatus(error ?? "Added to draft");
				}}
			>
				Draft retry
			</button>
			{status && <span role="status"> {status}</span>}
		</div>
	);
}

const settled = (p: BodyProps) => !!p.detail?.denied || !!p.detail?.interrupted;

function SingleRun({ run, p }: { run: CommandRun; p: BodyProps }) {
	const step = run.steps[0];
	if (!step || !isShell(step)) return null;
	const result = run.wrapped ? scriptResult(p.output) : null;
	const exit =
		result?.parts?.length === 1 ? result.parts[0]?.exitCode : undefined;
	const status =
		shellStatus(p) ??
		(exit
			? `Exit ${exit}`
			: run.background && p.done
				? "In background"
				: undefined);
	return (
		<>
			<CommandBlock
				command={step.cmd}
				cwd={step.cwd ?? p.callCwd ?? p.agentCwd}
				project={p.agentCwd}
				description={run.description}
				output={
					settled(p) ? undefined : (result?.output ?? shellOutput(p.output))
				}
				status={status}
				failed={p.isError || !!exit}
				formatCommand
			/>
			{settled(p) && <StateNote {...p} />}
		</>
	);
}

/** Their bodies show the result, which a script prints as a whole. */
const FROM_OUTPUT = new Set<ToolKind>([
	"shell",
	"read",
	"image",
	"search",
	"list",
	"websearch",
	"fetch",
]);

/** One tool that a script called, drawn as that tool's own card is. */
function StepCall({ step, p }: { step: ToolStep; p: BodyProps }) {
	const line = describeCall(step.tool, step.input, {
		cwd: p.agentCwd,
		done: p.done && !p.isError && !settled(p),
	});
	return (
		<section className="ds-stack gap-1.5" data-step={step.tool}>
			{line.kind !== "patch" && (
				<header className="flex gap-1.5 mx-0.5 min-w-0 text-[length:var(--ds-text-secondary)]">
					<span className="flex-none text-[var(--ds-text-2)]">{line.verb}</span>
					{line.target && (
						<span className="ds-ellipsis min-w-0 mono text-[calc(var(--ds-text-code)-0.5px)]">
							{line.target.text}
						</span>
					)}
				</header>
			)}
			{!FROM_OUTPUT.has(line.kind) && (
				<ToolBody
					{...p}
					name={step.tool}
					input={step.input}
					output=""
					detail={undefined}
					isError={false}
					kind={line.kind}
					hasCall
				/>
			)}
		</section>
	);
}

function ScriptRun({ run, p }: { run: CommandRun; p: BodyProps }) {
	const [open, setOpen] = useState(false);
	const res = useMemo(() => scriptResult(p.output), [p.output]);
	const shells = run.steps.filter(isShell).length;
	const perStep = res.parts?.length === shells ? res.parts : undefined;
	let k = 0;
	return (
		<>
			{run.steps.map((step, i) => {
				if (isTool(step)) return <StepCall key={i} step={step} p={p} />;
				if (!isShell(step))
					return (
						<CodeBlock
							key={i}
							code={step.call}
							lang="typescript"
							title="Script call"
							format
							className="ds-cmd-call"
						/>
					);
				const part = perStep?.[k++];
				const exit = part?.exitCode;
				return (
					<CommandBlock
						key={i}
						command={step.cmd}
						cwd={step.cwd ?? p.callCwd ?? p.agentCwd}
						project={p.agentCwd}
						output={part?.output}
						status={
							exit !== undefined && exit !== 0 ? `Exit ${exit}` : undefined
						}
						failed={exit !== undefined && exit !== 0}
						formatCommand
					/>
				);
			})}
			{run.script && (
				<div className="ds-cmd-script">
					<button
						type="button"
						className="ds-code-more ds-cmd-script-toggle"
						aria-expanded={open}
						onClick={() => setOpen((o) => !o)}
					>
						<ChevronDownIcon
							aria-hidden="true"
							className={open ? "flip" : ""}
						/>
						{open ? "Hide script" : "Show script"}
						{res.wallMs !== undefined && (
							<span className="ds-cmd-wall"> · {duration(res.wallMs)}</span>
						)}
					</button>
					{open && (
						<CodeBlock
							code={run.script.code}
							lang={run.script.lang}
							title="Script"
							maxLines={30}
							format
						/>
					)}
				</div>
			)}
			{settled(p) || p.isError ? (
				<StateNote {...p} />
			) : !perStep && res.output.trim() ? (
				<CodeBlock
					className="tool-out"
					code={res.output}
					tone="terminal"
					title="Output"
					maxLines={14}
				/>
			) : null}
		</>
	);
}
