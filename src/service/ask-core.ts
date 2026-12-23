import { ago } from "../format.ts";
import type {
	AgentRow,
	AskIntent,
	AskMatch,
	AskResponse,
} from "../http/wire.ts";
import { shortPath } from "../transcripts/summary.ts";
import type { AgentWork } from "../transcripts/touches.ts";

const STOP = new Set(
	"who what whos who's is are was the a an on in of to for and or with working work doing editing edited edit touched touching changed changing recently lately now right file files path idle busy any anyone somebody someone agent agents project projects machine branch pr issue ticket me tell about there has have".split(
		" ",
	),
);

export function parseQuestion(question: string, rows: AgentRow[]): AskIntent {
	const q = question.trim();
	const words = q.split(/[\s,?!;:()"'`]+/).filter(Boolean);
	const lower = q.toLowerCase();
	const known = (pick: (r: AgentRow) => string | null | undefined) =>
		new Set(
			rows
				.map(pick)
				.filter((v): v is string => Boolean(v))
				.map((v) => v.toLowerCase()),
		);
	const projects = known((r) => r.project);
	const machines = known((r) => r.machine);
	const branches = known((r) => r.branch);
	const names = known((r) => r.name);
	const intent: AskIntent = {
		paths: [],
		numbers: [],
		branches: [],
		projects: [],
		machines: [],
		agents: [],
		state: null,
		words: [],
	};
	const add = (list: string[], v: string) => {
		if (!list.includes(v)) list.push(v);
	};
	for (const m of q.matchAll(
		/(?:#|\b(?:pr|pull request|issue|ticket)\s*#?)(\d{1,7})\b/gi,
	))
		add(intent.numbers, m[1]!);
	if (/\bidle\b|\bfree\b|\bavailable\b/.test(lower)) intent.state = "idle";
	else if (/\bbusy\b/.test(lower)) intent.state = "busy";
	for (const raw of words) {
		const w = raw.replace(/^[.]+|[.]+$/g, "");
		const lw = w.toLowerCase();
		if (!w || /^#?\d+$/.test(w)) continue;
		if (names.has(lw) || names.has(lw.replace(/^@/, "")))
			add(intent.agents, lw.replace(/^@/, ""));
		else if (branches.has(lw)) add(intent.branches, lw);
		else if (projects.has(lw)) add(intent.projects, lw);
		else if (machines.has(lw)) add(intent.machines, lw);
		else if (w.includes("/") || /\.[a-z0-9]{1,8}$/i.test(w))
			add(intent.paths, w.replace(/^\.\//, ""));
		else if (!STOP.has(lw) && lw.length > 2) add(intent.words, lw);
	}
	return intent;
}

function pathMatches(path: string, asked: string): boolean {
	const a = asked.replace(/^\/+/, "");
	return path === asked || path.endsWith(`/${a}`) || path === a;
}

export function rank(
	question: string,
	intent: AskIntent,
	rows: AgentRow[],
	work: (row: AgentRow) => AgentWork | null,
	now = Date.now(),
	max = 20,
	excludeId?: string,
): AskResponse {
	const candidates: Array<{
		agent: AgentRow;
		score: number;
		evidence: string[];
		strongMatch: boolean;
	}> = [];
	const scoped =
		intent.projects.length > 0 ||
		intent.machines.length > 0 ||
		intent.state !== null;
	const specific =
		intent.paths.length +
			intent.numbers.length +
			intent.branches.length +
			intent.agents.length +
			intent.words.length >
		0;
	for (const r of rows) {
		if (
			excludeId &&
			r.id === excludeId &&
			!intent.agents.includes(r.name.toLowerCase())
		)
			continue;
		if (
			intent.projects.length &&
			!intent.projects.includes((r.project ?? "").toLowerCase())
		)
			continue;
		if (
			intent.machines.length &&
			!intent.machines.includes((r.machine ?? "").toLowerCase())
		)
			continue;
		if (intent.state === "idle" && r.state !== "idle") continue;
		if (intent.state === "busy" && r.state !== "busy") continue;
		const evidence: string[] = [];
		let score = 0;
		let strongMatch = false;
		const w = specific ? work(r) : null;
		for (const p of intent.paths)
			for (const t of w?.touches ?? [])
				if (pathMatches(t.path, p)) {
					evidence.push(
						`${t.verb} ${shortPath(t.path, r.cwd)} ${ago(t.at, now)}`,
					);
					score += 100 + Math.max(0, 50 - (now - t.at) / 60_000);
					strongMatch = true;
				}
		const pr = r.tags.find((t) => t.startsWith("pr:"))?.slice(3) ?? null;
		for (const n of intent.numbers) {
			if (pr === n) {
				evidence.push(`PR #${n}`);
				score += 120;
				strongMatch = true;
			}
			if (r.branch?.includes(n)) {
				evidence.push(`branch ${r.branch}`);
				score += 80;
				strongMatch = true;
			}
			if (r.activity?.includes(n)) {
				evidence.push(`says: ${r.activity}`);
				score += 60;
				strongMatch = true;
			}
			if (w?.lastText?.includes(`#${n}`) || w?.lastText?.includes(n)) {
				evidence.push(`mentioned ${n} ${ago(w.lastTextAt ?? now, now)}`);
				score += 30;
				strongMatch = true;
			}
		}
		for (const b of intent.branches)
			if ((r.branch ?? "").toLowerCase() === b) {
				evidence.push(`branch ${r.branch}`);
				score += 100;
			}
		if (intent.agents.includes(r.name.toLowerCase())) {
			score += 200;
			strongMatch = true;
			if (r.activity) evidence.push(`says: ${r.activity}`);
			if (w?.lastText) evidence.push(`last said: ${w.lastText}`);
			const t = w?.touches[0];
			if (t)
				evidence.push(
					`${t.verb} ${shortPath(t.path, r.cwd)} ${ago(t.at, now)}`,
				);
			if (!evidence.length)
				evidence.push(`${r.state}, seen ${ago(r.lastSeen, now)}`);
		}
		for (const word of intent.words) {
			const hay =
				`${r.branch ?? ""} ${r.activity ?? ""} ${r.tags.join(" ")}`.toLowerCase();
			if (hay.includes(word)) {
				const tag = r.tags.find((t) => t.toLowerCase().includes(word));
				evidence.push(
					r.activity?.toLowerCase().includes(word)
						? `says: ${r.activity}`
						: r.branch?.toLowerCase().includes(word)
							? `branch ${r.branch}`
							: `tag ${tag}`,
				);
				score += 20;
				strongMatch = true;
			} else if (w?.touches.some((t) => t.path.toLowerCase().includes(word))) {
				const t = w.touches.find((t) => t.path.toLowerCase().includes(word))!;
				evidence.push(
					`${t.verb} ${shortPath(t.path, r.cwd)} ${ago(t.at, now)}`,
				);
				score += 15;
				strongMatch = true;
			}
		}
		if (!specific && scoped) {
			evidence.push(
				[
					r.state,
					r.branch && `branch ${r.branch}`,
					r.activity && `says: ${r.activity}`,
				]
					.filter(Boolean)
					.join(" · "),
			);
			score += r.state === "idle" ? 2 : 1;
		}
		if (score > 0)
			candidates.push({
				agent: r,
				score: Math.round(score),
				evidence: [...new Set(evidence)],
				strongMatch,
			});
	}
	const hasStrong =
		intent.branches.length > 0 &&
		intent.words.length > 0 &&
		candidates.some((c) => c.strongMatch);
	const matches: AskMatch[] = (
		hasStrong ? candidates.filter((c) => c.strongMatch) : candidates
	).map(({ agent, score, evidence }) => ({ agent, score, evidence }));
	matches.sort(
		(a, b) => b.score - a.score || b.agent.lastSeen - a.agent.lastSeen,
	);
	return {
		question,
		intent,
		matches: matches.slice(0, max),
		total: matches.length,
		scanned: rows.length,
	};
}

export function withoutTranscriptText(r: AskResponse): AskResponse {
	return {
		...r,
		matches: r.matches.map((m) => ({
			...m,
			evidence: m.evidence.filter(
				(e) => !e.startsWith("last said: ") && !e.startsWith("mentioned "),
			),
		})),
	};
}
