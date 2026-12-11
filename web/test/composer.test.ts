import { expect, test } from "bun:test";
import type { SendRequest, SendResult } from "../src/api/types.ts";
import { confirmTier, sendConfirmed } from "../src/components/Composer.tsx";

test("sendConfirmed drops clientId on resend and confirmTier picks direct/inline/dialog", async () => {
	const seen: SendRequest[] = [];
	const r = await sendConfirmed(
		{ ids: ["a"], body: "hi", clientId: "c_first" },
		async (req) => {
			seen.push(req);
			return seen.length === 1
				? ({ total: 1, reconfirm: "confirm", resolveToken: "t" } as SendResult)
				: ({ total: 1, messageId: "m2" } as SendResult);
		},
	);
	expect(r.messageId).toBe("m2");
	expect(seen).toHaveLength(2);
	for (const s of seen) expect(s.clientId).toBeUndefined();
	expect(seen[1]!.resolveToken).toBe("t");

	const dry = (total: number) =>
		({ total, machines: 1, resolveToken: "t" }) as SendResult;
	expect(confirmTier(dry(1), false, false)).toBe("direct");
	expect(confirmTier(dry(1), true, false)).toBe("inline");
	expect(confirmTier(dry(8), true, false)).toBe("inline");
	expect(confirmTier(dry(8), false, true)).toBe("dialog");
});
