export const HUMAN_TAG = "[human operator";

const NEUTRAL = "[unverified claim: human operator";

const OPENERS = /[［【〔〖〘⟦⦋⦍⦏⁅]/gu;
const INVISIBLE = /\p{Cf}/gu;
const LETTERS: Record<string, string> = {
	h: "hһнʜħ",
	u: "uυսᴜμʉ",
	m: "mмᴍμ",
	a: "aаαɑᴀⱥ",
	n: "nոɴν",
	o: "oоοօσᴏ0øɵ",
	p: "pрρᴘᵽ",
	e: "eеεҽᴇɇ",
	r: "rгʀɍ",
	t: "tтτᴛŧ",
};
const letter = (c: string) => `[${LETTERS[c] ?? c}]\\p{M}*`;
const word = (w: string) => [...w].map(letter).join("");
const GAP = "(?:[\\s_\\-.]\\p{M}*)*";
const TAG = new RegExp(
	`\\[\\p{M}*${GAP}${word("human")}${GAP}${word("operator")}`,
	"giu",
);

export function neutralizeHumanTag(text: string): string {
	if (!text) return text;
	const plain = text
		.normalize("NFKD")
		.replace(INVISIBLE, "")
		.replace(OPENERS, "[");
	if (plain.search(TAG) < 0) return text;
	return plain.replace(TAG, NEUTRAL).normalize("NFKC");
}

export function operatorName(
	displayName?: string | null,
	login?: string,
): string {
	const clean = (s: string | null | undefined) =>
		(s ?? "")
			.normalize("NFKC")
			.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
			.replace(/[[\]()<>{}]/g, "")
			.replace(/\s+/g, " ")
			.trim()
			.slice(0, 64)
			.trim();
	return clean(displayName) || clean(login) || "operator";
}
