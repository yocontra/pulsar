import { createInterface } from "node:readline/promises";
import { style } from "../style.ts";

export async function confirm(
	question: string,
	byDefault = true,
): Promise<boolean> {
	const rl = createInterface({ input: process.stdin, output: process.stdout });
	try {
		const answer = (
			await rl.question(
				`${style.bold(question)} ${style.dim(byDefault ? "[Y/n]" : "[y/N]")} `,
			)
		)
			.trim()
			.toLowerCase();
		return answer === "" ? byDefault : answer === "y" || answer === "yes";
	} catch {
		return false;
	} finally {
		rl.close();
	}
}
