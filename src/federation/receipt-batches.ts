import { MAX_BATCH_BYTES, MAX_BATCH_FRAMES, type UpFrame } from "./protocol.ts";

export interface ReceiptUpdate {
	frame: Extract<UpFrame, { type: "receipts" }>;
	sig: string;
}

const envelope = Buffer.byteLength('{"frames":[]}');

function* parts(
	update: ReceiptUpdate,
): Generator<{ update: ReceiptUpdate; size: number }> {
	const { frame, sig } = update;
	const size = Buffer.byteLength(JSON.stringify(frame));
	if (envelope + size <= MAX_BATCH_BYTES) {
		yield { update, size };
		return;
	}
	if (frame.receipts.length < 2) throw new Error("receipt exceeds batch size");
	const mid = Math.floor(frame.receipts.length / 2);
	yield* parts({
		frame: { ...frame, receipts: frame.receipts.slice(0, mid) },
		sig,
	});
	yield* parts({
		frame: { ...frame, receipts: frame.receipts.slice(mid) },
		sig,
	});
}

export async function sendReceiptBatches(
	updates: ReceiptUpdate[],
	post: (frames: ReceiptUpdate["frame"][]) => Promise<{ ok: boolean }[]>,
	mark: (messageId: string, sig: string) => void,
) {
	let batch: ReceiptUpdate[] = [];
	let bytes = envelope;
	const outstanding = new Map<string, number>();
	const flush = async () => {
		const results = await post(batch.map((item) => item.frame));
		for (const [i, { frame, sig }] of batch.entries()) {
			if (!results[i]?.ok) continue;
			const left = outstanding.get(frame.messageId)! - 1;
			outstanding.set(frame.messageId, left);
			if (left === 0) mark(frame.messageId, sig);
		}
		batch = [];
		bytes = envelope;
	};
	for (const update of updates) {
		const frames = [...parts(update)];
		outstanding.set(update.frame.messageId, frames.length);
		for (const { update: part, size } of frames) {
			if (
				batch.length &&
				(batch.length >= MAX_BATCH_FRAMES || bytes + 1 + size > MAX_BATCH_BYTES)
			)
				await flush();
			bytes += size + Number(batch.length > 0);
			batch.push(part);
		}
	}
	if (batch.length) await flush();
}
