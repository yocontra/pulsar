import type { ToolCardMap } from "./card-types.ts";
import { lazyBody, ompBody } from "./lazy-body.ts";

export const HARNESS_TOOL_CARDS: ReadonlyMap<string, ToolCardMap> = new Map<
	string,
	ToolCardMap
>([
	[
		"antigravity",
		{
			run_command: { Body: lazyBody("CommandBody") },
			ask_question: { Body: lazyBody("QuestionBody") },
			update_steps: { Body: lazyBody("TodoBody") },
			send_message: { Body: lazyBody("MessageBody") },
		},
	],
	[
		"claude",
		{
			Bash: { Body: lazyBody("CommandBody") },
			AskUserQuestion: { Body: lazyBody("QuestionBody") },
			ExitPlanMode: { Body: lazyBody("PlanBody") },
			EnterPlanMode: { kind: "plan" },
			ToolSearch: { Body: lazyBody("ToolsBody") },
			SendMessage: { Body: lazyBody("MessageBody") },
			Skill: { Body: lazyBody("SkillBody") },
		},
	],
	[
		"codex",
		{
			exec: { kind: "shell", Body: lazyBody("CommandBody") },
			exec_command: { Body: lazyBody("CommandBody") },
			shell: { Body: lazyBody("CommandBody") },
			local_shell: { Body: lazyBody("CommandBody") },
			apply_patch: { Body: lazyBody("PatchBody") },
			update_plan: { Body: lazyBody("TodoBody") },
		},
	],
	[
		"omp",
		{
			bash: { Body: lazyBody("CommandBody") },
			read: { Body: ompBody("OmpReadBody") },
			grep: { Body: ompBody("OmpGrepBody") },
			glob: { Body: ompBody("OmpGlobBody") },
			eval: { Body: lazyBody("CodeBody") },
			ask: { Body: lazyBody("QuestionBody") },
			task: { kind: "task", Body: lazyBody("TaskBody") },
			todo: { Body: lazyBody("TodoBody") },
		},
	],
	[
		"opencode",
		{
			bash: { Body: lazyBody("CommandBody") },
			todowrite: { Body: lazyBody("TodoBody") },
			question: { Body: lazyBody("QuestionBody") },
		},
	],
	[
		"pi",
		{
			bash: { Body: lazyBody("CommandBody") },
		},
	],
]);
