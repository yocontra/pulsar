import { homedir } from "node:os";
import { join } from "node:path";
import { boundedCommands } from "../command-choices.ts";
import type { CommandEntry } from "../http/wire.ts";
import { projectDirs, skillFilesIn } from "../service/catalog-files.ts";
import { antigravityCommands } from "./antigravity-commands.ts";

type LocalSkill = CommandEntry & { path: string };
type Command = {
	entry: CommandEntry;
	skillPath?: string;
	revalidateSkill?: true;
};
const SKILL_REFRESH_MS = 5000;
const RETIRED_SKILLS_LIMIT = 500;

export class AcpCommandCatalog {
	private skills: LocalSkill[] = [];
	private knownAntigravitySkills = new Map<string, Set<string>>();
	private checkedAt = 0;
	private refreshing?: Promise<void>;
	private readonly options: { harness: string; cwd: string; home?: string };

	constructor(options: { harness: string; cwd: string; home?: string }) {
		this.options = options;
	}

	async refresh(force = false): Promise<void> {
		const { harness } = this.options;
		if (!["antigravity", "kilo", "dirac"].includes(harness)) return;
		if (force && this.refreshing) await this.refreshing;
		if (!force && Date.now() - this.checkedAt < SKILL_REFRESH_MS) return;
		this.refreshing ??= this.installedSkills()
			.then((skills) => {
				this.skills = boundedCommands(skills);
				if (harness === "antigravity") {
					for (const skill of this.skills) {
						const descriptions =
							this.knownAntigravitySkills.get(skill.name) ?? new Set<string>();
						if (descriptions.size < 4) descriptions.add(skill.description);
						this.knownAntigravitySkills.set(skill.name, descriptions);
					}
				}
			})
			.catch(() => {
				this.skills = [];
			})
			.finally(() => {
				this.checkedAt = Date.now();
				this.refreshing = undefined;
			});
		await this.refreshing;
	}

	private async installedSkills(): Promise<LocalSkill[]> {
		const { harness, cwd, home = homedir() } = this.options;
		if (harness === "antigravity") return antigravityCommands(cwd, home);
		const dirac = harness === "dirac";
		const directories = dirac ? [cwd] : await projectDirs(cwd, home);
		const prefixes = dirac
			? [".dirac", ".agents", ".claude", ".ai"]
			: [".kilo", ".agents"];
		const inventory = await Promise.all([
			...directories.flatMap((dir) =>
				(dirac ? [".diracrules", ...prefixes] : prefixes).map((prefix) =>
					skillFilesIn(join(dir, prefix, "skills"), "project"),
				),
			),
			...prefixes.map((prefix) =>
				skillFilesIn(join(home, prefix, "skills"), "user"),
			),
		]);
		return inventory.flat();
	}

	list(advertised: CommandEntry[]): Map<string, Command> {
		if (
			this.knownAntigravitySkills.size >
			this.skills.length + advertised.length + RETIRED_SKILLS_LIMIT
		) {
			const relevant = new Set(this.skills.map(({ name }) => name));
			for (const entry of advertised)
				relevant.add(entry.name.replace(/^skill:/, ""));
			for (const name of this.knownAntigravitySkills.keys())
				if (!relevant.has(name)) this.knownAntigravitySkills.delete(name);
		}
		const entries = new Map<string, Command>();
		for (const entry of advertised) {
			if (entries.has(entry.name)) continue;
			if (this.options.harness === "antigravity") {
				const qualified = entry.name.startsWith("skill:");
				const name = qualified ? entry.name.slice("skill:".length) : entry.name;
				const descriptions = this.knownAntigravitySkills.get(name);
				if (
					descriptions &&
					(qualified || descriptions.has(entry.description))
				) {
					const local = this.skills.find((skill) => skill.name === name);
					if (!local) continue;
					const { path: _, ...skill } = local;
					entries.set(entry.name, {
						entry: {
							...skill,
							name: entry.name,
							args: entry.args ?? skill.args,
						},
						revalidateSkill: true,
					});
					continue;
				}
			}
			const skill =
				(this.options.harness === "mistral-vibe" &&
					entry.args === "instructions for the skill") ||
				(this.options.harness === "kilo" && entry.name.endsWith(":skill")) ||
				((this.options.harness === "kilo" ||
					this.options.harness === "dirac") &&
					this.skills.some(
						(candidate) =>
							candidate.name === entry.name &&
							candidate.description === entry.description,
					));
			entries.set(entry.name, {
				entry: skill ? { ...entry, skill: true } : entry,
			});
		}
		if (this.options.harness !== "antigravity") return entries;
		for (const { path, ...skill } of this.skills) {
			const qualified = `skill:${skill.name}`;
			if (
				entries.get(qualified)?.revalidateSkill ||
				entries.get(skill.name)?.revalidateSkill
			)
				continue;
			const name = entries.has(skill.name) ? qualified : skill.name;
			if (name.length > 128 || entries.has(name)) continue;
			entries.set(name, {
				entry: { ...skill, name },
				skillPath: path,
				revalidateSkill: true,
			});
		}
		return entries;
	}
}
