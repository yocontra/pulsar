import { constants } from "node:fs";
import { type FileHandle, open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { ContentBlock } from "@agentclientprotocol/sdk";
import { claudeProjectSlug } from "../util.ts";

const MAX_APPEND = 32 * 1024 * 1024;
const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
type Result = "recorded" | "unclaimed" | "unconfirmed";

export async function qwenProject(
	cwd: string,
	env: Readonly<Record<string, string | undefined>>,
) {
	const canonical = await realpath(cwd);
	const project = claudeProjectSlug(
		process.platform === "win32" ? canonical.toLowerCase() : canonical,
	);
	const home = env.HOME || homedir();
	const configured =
		env.QWEN_RUNTIME_DIR || env.QWEN_HOME || join(home, ".qwen");
	const root =
		configured === "~" || /^~[/\\]/.test(configured)
			? join(home, configured.slice(2))
			: resolve(cwd, configured);
	return { canonical, directory: join(root, "projects", project) };
}

/** A signal alone is not a receipt. Qwen can drop the drained input in a
 * UserPromptSubmit hook, or cancel it before it enters the model history. */
export class QwenSteeringInput {
	private claimed = false;
	private finished = false;
	private timer?: ReturnType<typeof setInterval>;
	private checking?: Promise<void>;
	private settle!: (result: Result) => void;
	readonly result = new Promise<Result>((resolve) => {
		this.settle = resolve;
	});
	private readonly journal: FileHandle;
	private offset: number;
	private readonly end: number;
	private readonly target: {
		cwd: string;
		session: string;
		text: string;
		content: ContentBlock[];
	};

	private constructor(
		journal: FileHandle,
		offset: number,
		target: QwenSteeringInput["target"],
	) {
		this.journal = journal;
		this.offset = offset;
		this.end = offset + MAX_APPEND;
		this.target = target;
	}

	static async prepare(
		cwd: string,
		session: string,
		text: string,
		content: ContentBlock[],
		env: Readonly<Record<string, string | undefined>>,
	) {
		if (!UUID.test(session)) return;
		const { canonical, directory } = await qwenProject(cwd, env);
		const path = join(directory, "chats", `${session}.jsonl`);
		const journal = await open(
			path,
			constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
		);
		try {
			const stat = await journal.stat();
			if (!stat.isFile()) throw new Error("Qwen session journal unavailable");
			return new QwenSteeringInput(journal, stat.size, {
				cwd: canonical,
				session,
				text,
				content,
			});
		} catch (error) {
			await journal.close();
			throw error;
		}
	}

	drain(params: unknown) {
		const p = params as {
			sessionId?: unknown;
			userInputOnly?: unknown;
			promptId?: unknown;
		} | null;
		if (
			this.finished ||
			this.claimed ||
			p?.sessionId !== this.target.session ||
			p.userInputOnly !== true ||
			p.promptId !== undefined
		)
			return { items: [] };
		this.claimed = true;
		// The native writer can buffer several updates before flushing.
		this.timer = setInterval(() => this.check(), 200);
		this.timer.unref?.();
		return {
			items: [{ content: this.target.content, displayText: this.target.text }],
		};
	}

	private check() {
		if (!this.claimed || this.finished) return;
		this.checking ??= this.readAppendedRecords()
			.catch(() => this.resolve("unconfirmed"))
			.finally(() => {
				this.checking = undefined;
			});
		return this.checking;
	}

	private async readAppendedRecords() {
		const size = (await this.journal.stat()).size;
		const length = size - this.offset;
		if (length < 0 || size > this.end) {
			this.resolve("unconfirmed");
			return;
		}
		if (!length) return;
		const data = Buffer.allocUnsafe(length);
		const { bytesRead } = await this.journal.read(data, 0, length, this.offset);
		const complete = data.subarray(0, bytesRead);
		let start = 0;
		for (
			let newline = complete.indexOf(10);
			newline !== -1;
			newline = complete.indexOf(10, start)
		) {
			const line = complete.subarray(start, newline);
			start = newline + 1;
			if (!line.includes('"mid_turn_user_message"')) continue;
			try {
				const row = JSON.parse(line.toString());
				if (
					row?.type !== "user" ||
					row.message?.role !== "user" ||
					row.provenance !== "real_user" ||
					row.subtype !== "mid_turn_user_message" ||
					row.sessionId !== this.target.session ||
					row.cwd !== this.target.cwd ||
					row.systemPayload?.displayText !== this.target.text
				)
					continue;
				const parts = row.message.parts;
				if (
					!Array.isArray(parts) ||
					!this.target.content.every(
						(block) =>
							block.type !== "image" ||
							parts.some(
								(part) =>
									part?.inlineData?.mimeType === block.mimeType &&
									part.inlineData.data === block.data,
							),
					)
				)
					continue;
				this.resolve("recorded");
				return;
			} catch {
				/* Ignore malformed journal records. */
			}
		}
		this.offset += start;
	}

	async finish() {
		this.finished ||= !this.claimed;
		clearInterval(this.timer);
		await this.checking;
		await this.check();
		this.resolve(this.claimed ? "unconfirmed" : "unclaimed");
	}

	private resolve(result: Result) {
		this.finished = true;
		clearInterval(this.timer);
		this.settle(result);
	}
	async close() {
		await this.finish();
		await this.journal.close();
	}
}
