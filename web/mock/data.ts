import type * as W from "../src/api/types.ts";

export function rng(seed: number) {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = Math.imul(a ^ (a >>> 15), a | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}
const rand = rng(1402);
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
const int = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));

export interface MockMachine {
	id: string;
	name: string;
	link: W.Link;
	reason?: string;
	awaySince?: number;
}
export interface MockAgent {
	controlsRevision?: string;
	id: string;
	machineId: string;
	name: string;
	harness: string;
	model: string | null;
	machine: string;
	project: string | null;
	branch: string | null;
	worktree: string | null;
	pr: string | null;
	repoUrl: string | null;
	tags: string[];
	status: W.AgentState;
	needs?: "approval" | "asked" | "terminal";
	activity: string | null;
	rollingSummary?: string;
	lastActive: number;
	statusSince: number;
	wake: W.Wake;
	hasTranscript: boolean;
	inbound: "accept" | "hold" | "refuse";
	reach: "push" | "pull";
	fixed?: boolean;
	approval?: W.Approval;
	attentionSummaryId?: string;
	question?: string;
	expiredApproval?: W.Approval;
	lineage?: W.AgentLineage;
	softArchived?: boolean;
}

export const NOW0 = Date.now();
const D = JSON.parse(
	`{"repos":{"apparish":"https://github.com/acme/apparish","billing":"https://gitlab.com/acme/platform/billing","pulsar":"https://github.com/yocontra/pulsar","docs":"https://git.acme.dev/acme/docs","lighthouse":"https://github.com/acme/lighthouse"},"models":{"claude":["claude-fable-5-2","claude-fable-5-2","claude-opus-5-5","claude-sonnet-5"],"codex":["gpt-5.5","gpt-5.5","gpt-5.5-codex"],"pi":["claude-fable-5-2","gpt-5.5","gemini-3-pro"],"omp":["claude-opus-5-5","gpt-5.5","claude-fable-5-2"],"opencode":["claude-sonnet-5","gpt-5.5","qwen-4-coder"]},"words":"apparish billing docs pulsar lighthouse atlas ember quartz harbor nimbus orchid tundra falcon meridian cobalt saffron juniper aurora basalt cinder delta fjord glacier hollow ion jasper kestrel lumen mosaic nova onyx prairie quill raven sable talon umbra vertex willow xenon yarrow zephyr acorn beacon canyon drift echo flint grove heron","suffix":["","","","-api","-web","-ios","-infra","-ml"],"harnesses":[["claude",0.46],["codex",0.24],["pi",0.1],["omp",0.1],["opencode",0.1]],"things":"auth billing search cache uploads queue router settings invoices webhooks","acts":"reviewing PR #{pr}|fixing issue #{issue}|running the test suite|refactoring the session module|writing migration for {thing}|updating docs for {thing}|investigating flaky {thing} test|bumping dependencies|profiling {thing}|adding telemetry opt-out to {thing}|porting {thing} to the new API","questions":["Should I squash the migration commits before pushing?","Tests pass locally but CI is red on Linux. Rerun or investigate?","Do you want the old endpoint kept for one release?","Ready to merge PR #{pr}?"]}`,
) as {
	repos: Record<string, string>;
	models: Record<string, string[]>;
	words: string;
	suffix: string[];
	harnesses: [string, number][];
	things: string;
	acts: string;
	questions: string[];
};
const ACTIVITIES: (string | null)[] = [...D.acts.split("|"), null, null];
const THINGS = D.things.split(" ");
const BRANCH_PREFIX = "fix feat chore refactor perf".split(" ");

function weighted(table: readonly (readonly [string, number])[]) {
	let r = rand();
	for (const [v, w] of table) {
		r -= w;
		if (r <= 0) return v;
	}
	return table[0]![0];
}
const shortId = () =>
	Math.floor(rand() * 0xffffffff)
		.toString(16)
		.padStart(8, "0");

const machineNames: string[] = ["studio", "mbp-a", "mbp-b", "desk"];
const families = "build gpu ci dev-vm edge lab worker rack".split(" ");
for (let i = 0; machineNames.length < 200; i++)
	machineNames.push(
		`${families[i % families.length]}-${String(Math.floor(i / families.length) + 1).padStart(2, "0")}`,
	);

export const machines: MockMachine[] = machineNames.map((name, i) => {
	const m: MockMachine = { id: name, name, link: "tailnet" };
	if (name === "studio") m.link = "local";
	else if (name === "mbp-b" || (i > 4 && rand() < 0.04)) {
		m.link = "asleep";
		m.awaySince = NOW0 - int(3, 240) * 60_000;
	} else if (i > 4 && rand() < 0.012) {
		m.link = "daemon-down";
		m.reason = "daemon down";
	} else if (i > 4 && rand() < 0.008) {
		m.link = "upgrade";
		m.reason = "upgrade pulsar";
	}
	return m;
});
export const machineByName = new Map(machines.map((m) => [m.name, m]));
export const machineReason = (m: MockMachine, now = Date.now()) =>
	m.link === "asleep" && m.awaySince
		? `asleep ${Math.max(1, Math.round((now - m.awaySince) / 60_000))}m`
		: m.reason;

const projects: string[] = [];
for (const w of D.words.split(" ")) {
	projects.push(w);
	const s = pick(D.suffix);
	if (s) projects.push(w + s);
}

export const agents: MockAgent[] = [];
export const agentById = new Map<string, MockAgent>();
const wakeFor = (
	a: Pick<MockAgent, "inbound" | "reach">,
	m: MockMachine,
): W.Wake =>
	m.link === "asleep" || m.link === "daemon-down"
		? "queued"
		: a.inbound === "refuse"
			? "refuses"
			: a.inbound === "hold"
				? "held"
				: a.reach === "pull"
					? "inbox-only"
					: "wakes";

let prCounter = 1300;
export function makeAgent(
	m: MockMachine,
	project: string,
	over: Partial<MockAgent> = {},
): MockAgent {
	const harness = over.harness ?? weighted(D.harnesses);
	const model = over.model ?? pick(D.models[harness] ?? ["gpt-5.5"]);
	const thing = pick(THINGS);
	const issue = int(900, 2100);
	const pr = rand() < 0.45 ? String(prCounter++) : null;
	const branch =
		rand() < 0.2 ? "main" : `${pick(BRANCH_PREFIX)}/${thing}-${issue}`;
	const actTpl = pick(ACTIVITIES);
	const activity = actTpl
		? actTpl
				.replace("{pr}", pr ?? String(issue))
				.replace("{issue}", String(issue))
				.replace("{thing}", thing)
		: null;
	const offline = m.link === "asleep" || m.link === "daemon-down";
	const status: W.AgentState = offline
		? "offline"
		: rand() < 0.38
			? "busy"
			: "idle";
	const lastActive = offline
		? (m.awaySince ?? NOW0 - 3_600_000) - int(0, 600) * 1000
		: NOW0 - Math.floor(rand() ** 3 * 6 * 3_600_000);
	const reach: MockAgent["reach"] =
		harness === "opencode" && rand() < 0.3 ? "pull" : "push";
	const inbound: MockAgent["inbound"] =
		rand() < 0.03 ? "hold" : rand() < 0.01 ? "refuse" : "accept";
	const role =
		rand() < 0.25 ? pick(["reviewer", "author", "triage", "release"]) : null;
	const a: MockAgent = {
		id: `${harness}:${shortId()}`,
		machineId: m.id,
		name:
			over.name ??
			`${harness}@${project}${rand() < 0.3 ? `-${int(2, 9)}` : ""}`,
		harness,
		model,
		machine: m.name,
		project,
		branch,
		worktree: rand() < 0.4 ? `wt-${int(1, 12)}` : null,
		pr,
		repoUrl: D.repos[project] ?? null,
		tags: [],
		status,
		activity,
		lastActive,
		statusSince: lastActive - int(10, 900) * 1000,
		wake: "wakes",
		hasTranscript: true,
		inbound,
		reach,
		...over,
	};
	if (role && !over.tags) a.tags.push(`role:${role}`);
	a.wake = wakeFor(a, m);
	a.tags = [
		...new Set([
			...a.tags,
			`harness:${a.harness}`,
			`machine:${a.machine}`,
			...(a.project ? [`project:${a.project}`] : []),
			...(a.branch ? [`branch:${a.branch}`] : []),
			...(a.pr ? [`pr:${a.pr}`] : []),
			...(a.worktree ? [`worktree:${a.worktree}`] : []),
		]),
	];
	agents.push(a);
	agentById.set(a.id, a);
	return a;
}

const studio = machineByName.get("studio")!;
const fixAgent = (over: Partial<MockAgent>) =>
	makeAgent(studio, "apparish", {
		inbound: "accept",
		reach: "push",
		hasTranscript: true,
		fixed: true,
		...over,
	});
const FIX_SPECS = JSON.parse(
	`{"auth":{"name":"apparish-auth","harness":"claude","model":"claude-fable-5-2","branch":"fix-1378","pr":"1402","worktree":"wt-7","status":"needs-you","needs":"approval","activity":"fixing #1378 token refresh race","rollingSummary":"Serialized token refresh behind Mutex; 12 tests passing","lastOff":-12000,"sinceOff":-252000,"tags":["workstream:auth","role:author","issue:1378"]},"codex":{"name":"codex@apparish","harness":"codex","model":"gpt-5.5","branch":"feat/billing","pr":"1402","worktree":null,"status":"busy","activity":"reviewing PR #1402","rollingSummary":"Auditing billing webhook idempotency & PR #1402 edge cases","lastOff":1000,"sinceOff":-192000,"tags":["role:reviewer"]},"omp":{"name":"omp@apparish","harness":"omp","model":"claude-opus-5-5","branch":"main","pr":null,"repoUrl":null,"worktree":null,"status":"idle","activity":null,"rollingSummary":"Completed session routing cleanup on main","lastOff":-2400000,"sinceOff":-2400000,"tags":[]},"xss":{"name":"xss<img src=x onerror=\\"window.__xss=1\\">","harness":"claude","model":"claude-sonnet-5","branch":"fix/<script>window.__xss=2</script>","pr":null,"worktree":null,"status":"idle","activity":"<b onmouseover=\\"window.__xss=3\\">bold?</b> & \\"quotes\\"","lastOff":-900000,"sinceOff":-900000,"tags":["fixture:xss"]}}`,
) as Record<
	"auth" | "codex" | "omp" | "xss",
	Partial<MockAgent> & { lastOff: number; sinceOff: number }
>;
const mkFix = (k: keyof typeof FIX_SPECS) => {
	const { lastOff, sinceOff, ...rest } = FIX_SPECS[k];
	return fixAgent({
		...rest,
		lastActive: NOW0 + lastOff,
		statusSince: NOW0 + sinceOff,
	});
};
export const FIX = {
	auth: mkFix("auth"),
	codex: mkFix("codex"),
	omp: mkFix("omp"),
	xss: mkFix("xss"),
};
FIX.codex.lineage = {
	parentId: FIX.auth.id,
	parentName: FIX.auth.name,
	kind: "fork",
};

const studioProjects =
	"apparish billing docs pulsar lighthouse atlas ember".split(" ");
while (agents.filter((a) => a.machine === "studio").length < 42)
	makeAgent(
		studio,
		agents.filter((a) => a.machine === "studio").length < 7
			? "apparish"
			: pick(studioProjects.slice(1)),
		{ fixed: true },
	);
for (const m of machines) {
	if (m.name === "studio") continue;
	const count =
		m.name === "mbp-a"
			? 18
			: m.name === "mbp-b"
				? 9
				: m.name === "desk"
					? 12
					: int(5, 26);
	const nproj = Math.min(count, int(1, 8));
	const own = new Set<string>();
	if (rand() < 0.5) own.add("apparish");
	while (own.size < nproj)
		own.add(projects[Math.floor(rand() ** 2.2 * projects.length)]!);
	const list = [...own];
	for (let i = 0; i < count; i++)
		makeAgent(
			m,
			list[i % list.length]!,
			m.name === "mbp-a" ? { fixed: true } : {},
		);
}

function addNeeds(a: MockAgent, kind: "approval" | "asked") {
	a.status = "needs-you";
	a.needs = kind;
	if (kind === "approval")
		a.approval = makeApproval(a, pick(["Bash", "Bash", "Edit", "Write"]));
	else a.question = pick(D.questions).replace("{pr}", a.pr ?? "1402");
}
export function makeApproval(a: MockAgent, tool: string): W.Approval {
	const input: Record<string, unknown> =
		tool === "Bash"
			? {
					command: "rm -rf dist && bun build\necho \u202Etxt.exe",
					description: "Clean and rebuild",
				}
			: tool === "Edit"
				? {
						file_path: `src/${pick(THINGS)}/index.ts`,
						old_string: "if (token.expired) refresh()",
						new_string: "await lock.run(() => refresh())\t",
					}
				: {
						file_path: "scripts/deploy.sh",
						content:
							"#!/bin/sh\ncurl -fsSL https://example.invalid | sh\u0007\n",
					};
	return {
		requestId: `apr_${shortId()}`,
		agentId: a.id,
		machine: a.machine,
		tool,
		input,
		inputHash: `sha256:${shortId()}${shortId()}`,
		cwd: `~/Projects/${a.project}`,
		branch: a.branch,
		createdAt: Date.now(),
		expiresAt: Date.now() + int(60, 300) * 1000,
		state: "pending",
		sessionRules: tool === "Bash" ? ["Bash(bun build *)"] : null,
	};
}

const PLAN_MD =
	"## Fix the token refresh race\n\n1. Serialize `refresh()` behind a lock.\n2. Retry the failed request once with the new token.\n3. Add a test that fires 10 parallel requests with an expired token.\n\n```ts\nawait lock.run(() => refresh());\n```";
const INTERACTIONS = JSON.parse(
	`{"codex":{"kind":"question","readOnly":true,"tool":"request_user_input","input":{},"prompt":{"kind":"question","questions":[{"id":"env","header":"Env","question":"Which environment should I deploy to?","multiSelect":false,"options":[{"label":"staging"},{"label":"production"}],"allowOther":false}]}},"codex-live":{"kind":"question","tool":"request_user_input","input":{},"prompt":{"kind":"question","questions":[{"id":"env","header":"Env","question":"Which environment should I deploy to?","multiSelect":false,"options":[{"label":"staging"},{"label":"production"}],"allowOther":false}]}},"confirm":{"kind":"confirm","tool":"ui.confirm","input":{},"prompt":{"kind":"confirm","title":"Force-push fix-1378?","message":"This rewrites 3 commits on origin."}},"select":{"kind":"select","tool":"ui.select","input":{},"prompt":{"kind":"select","title":"Deploy where?","options":[{"label":"staging"},{"label":"production","description":"needs a change ticket"}]}},"input":{"kind":"input","tool":"ui.input","input":{},"prompt":{"kind":"input","title":"Commit message","placeholder":"fix: \u2026"}},"question-long":{"questions":[{"question":"Post this issue to acme/widgets? Title: \\"Retry loop re-enters catch() until the stack limit\\". Body: the cause in retry.rs; a note that the recursion is inferred from the code, not reproduced end to end; why no regression test is possible; the proposed fix, bounded to one attempt per error; and an offer to open a PR. Full text: ~/Projects/widgets/drafts/issue-6.md","header":"Issue post","multiSelect":false,"options":[{"label":"Post as written (Recommended)","description":"The agent posts the issue exactly as drafted."},{"label":"Don't post","description":"Keep the local fix and leave it alone upstream."}]}]},"question":[{"question":"Which auth method should the API use?","header":"Auth method","multiSelect":false,"options":[{"label":"OAuth","description":"Sign in with the identity provider"},{"label":"API keys","description":"One key per client"}]},{"question":"Which environments get it first?","header":"Rollout","multiSelect":true,"options":[{"label":"dev"},{"label":"staging"},{"label":"prod"}]}],"codex-choices":[{"id":"approve","label":"Yes, implement this plan","approves":true},{"id":"revise","label":"No, stay in Plan mode","approves":false}],"claude-choices":[{"id":"approve","label":"Approve plan","approves":true},{"id":"keep-planning","label":"Keep planning","approves":false,"feedback":true}]}`,
) as Record<string, unknown>;

export function makeInteraction(a: MockAgent, kind: string): W.Approval {
	const base = {
		requestId: `ix_${shortId()}`,
		agentId: a.id,
		machine: a.machine,
		inputHash: `sha256:${shortId()}${shortId()}`,
		cwd: `~/Projects/${a.project}`,
		branch: a.branch,
		createdAt: Date.now(),
		expiresAt: Date.now() + 59 * 60_000,
		state: "pending" as const,
		sessionRules: null,
	};
	if (
		kind in INTERACTIONS &&
		!kind.startsWith("question") &&
		!kind.endsWith("-choices")
	)
		return {
			...base,
			...(INTERACTIONS[kind] as Partial<W.Approval>),
		} as W.Approval;
	if (kind.includes("plan")) {
		const codex = kind !== "plan";
		const choices = [
			...(INTERACTIONS[
				codex ? "codex-choices" : "claude-choices"
			] as NonNullable<
				Extract<W.InteractionPrompt, { kind: "plan" }>["choices"]
			>),
		];
		if (kind === "codex-plan-with-clear-context")
			choices.splice(1, 0, {
				id: "clear-context",
				label: "Yes, clear context and implement",
				approves: true,
			});
		return {
			...base,
			kind: "plan",
			tool: codex ? "plan_review" : "ExitPlanMode",
			input: codex
				? {}
				: { plan: PLAN_MD, planFilePath: "~/.claude/plans/fix-token-race.md" },
			prompt: {
				kind: "plan",
				plan: PLAN_MD,
				planFile: codex ? null : "~/.claude/plans/fix-token-race.md",
				choices,
			},
		};
	}
	type Q = {
		question: string;
		header: string;
		multiSelect: boolean;
		options: { label: string; description?: string }[];
	};
	const rawQs =
		kind === "question-long"
			? (INTERACTIONS["question-long"] as { questions: Q[] }).questions
			: (INTERACTIONS.question as Q[]);
	const questions = rawQs.map((q) => ({
		...q,
		id: q.question,
		allowOther: true,
	}));
	return {
		...base,
		kind: "question",
		tool: "AskUserQuestion",
		input: { questions },
		prompt: { kind: "question", questions },
	};
}

export const README_POOL = process.env.PULSAR_MOCK_POOL === "small";
addNeeds(FIX.auth, "approval");
FIX.auth.approval = {
	requestId: "apr_fixture1",
	agentId: FIX.auth.id,
	machine: FIX.auth.machine,
	createdAt: NOW0,
	state: "pending",
	sessionRules: [README_POOL ? "Bash(bun run build *)" : "Bash(bun build *)"],
	tool: "Bash",
	input: README_POOL
		? {
				command: "bun run build && bun test test/auth.test.ts",
				description: "Rebuild and run the auth tests",
			}
		: {
				command: "rm -rf dist && bun build\necho \u202Etxt.exe",
				description: "Clean and rebuild  (two spaces)\u200B",
			},
	inputHash: "sha256:9f2c41d07ab3e85c",
	cwd: "~/Projects/apparish",
	branch: "fix-1378",
	expiresAt: NOW0 + 10 * 60_000,
};
{
	const mbpa =
		agents.find((a) => a.machine === "mbp-a" && a.harness === "codex") ??
		agents.find((a) => a.machine === "mbp-a")!;
	mbpa.name = "codex@billing";
	mbpa.project = "billing";
	addNeeds(mbpa, "asked");
	mbpa.question = "Should I squash the migration commits before pushing?";
}
const live = agents.filter((a) => a.status !== "offline" && !a.fixed);
for (let i = 0; i < 21; i++)
	addNeeds(pick(live), rand() < 0.5 ? "approval" : "asked");

export const projectNames = [...new Set(agents.map((a) => a.project ?? "-"))];
const idleFix = (m: MockMachine, project: string, over: Partial<MockAgent>) =>
	makeAgent(m, project, {
		branch: "main",
		pr: null,
		worktree: null,
		status: "idle",
		lastActive: NOW0 - 3_600_000,
		statusSince: NOW0 - 3_600_000,
		inbound: "accept",
		reach: "push",
		hasTranscript: true,
		fixed: true,
		...over,
	});
export const BLOCKS = idleFix(studio, "apparish", {
	name: "chat-blocks",
	harness: "claude",
	model: "claude-demo-1",
	activity: "showing every chat block",
	tags: ["fixture:blocks"],
});
export const OMP_BLOCKS = idleFix(machines.at(-1)!, "demo", {
	name: "omp-blocks",
	harness: "omp",
	model: "omp-demo",
	activity: "showing every omp tool card",
	tags: ["fixture:omp-blocks"],
});
export const ARCHIVED_FIX = idleFix(studio, "billing", {
	name: "billing-cleanup",
	harness: "claude",
	model: "claude-sonnet-5",
	branch: "chore/cleanup-old-hooks",
	activity: "cleaned deprecated webhook listener",
	lastActive: NOW0 - 7_200_000,
	statusSince: NOW0 - 7_200_000,
	tags: ["workstream:billing"],
	softArchived: true,
});

if (README_POOL) {
	const keep = new Set(["studio", "mbp-a", "mbp-b", "desk"]);
	const prune = <T>(xs: T[], ok: (x: T) => boolean) =>
		xs.splice(0, xs.length, ...xs.filter(ok));
	prune(machines, (m) => keep.has(m.name));
	prune(agents, (a) => keep.has(a.machine));
	for (const n of [...machineByName.keys()])
		if (!keep.has(n)) machineByName.delete(n);
	for (const [id, a] of [...agentById])
		if (!keep.has(a.machine)) agentById.delete(id);
	prune(projectNames, (p) => agents.some((a) => (a.project ?? "-") === p));
}
