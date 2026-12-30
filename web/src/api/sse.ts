export interface SseFrame {
	id?: string;
	event: string;
	data: string;
}

export async function readSseStream(
	body: ReadableStream<Uint8Array>,
	handlers: {
		onFrame: (frame: SseFrame) => void;
		onChunk?: () => void;
		shouldStop?: () => boolean;
		signal?: AbortSignal;
	},
): Promise<void> {
	const { signal, shouldStop, onChunk, onFrame } = handlers;
	const stop = () => signal?.aborted || shouldStop?.();
	if (stop()) return;
	const reader = (body as ReadableStream<BufferSource>)
		.pipeThrough(new TextDecoderStream())
		.getReader();
	let onAbort: (() => void) | undefined;
	const abortP =
		signal &&
		new Promise<ReadableStreamReadResult<string>>((r) => {
			onAbort = () => {
				void reader.cancel().catch(() => {});
				r({ value: undefined, done: true });
			};
			signal.addEventListener("abort", onAbort, { once: true });
		});
	try {
		let buf = "";
		while (!stop()) {
			const { value, done } = await (abortP
				? Promise.race([reader.read(), abortP])
				: reader.read());
			if (done || stop()) break;
			onChunk?.();
			buf += value.replaceAll("\r\n", "\n");
			for (let sep = buf.indexOf("\n\n"); sep >= 0; sep = buf.indexOf("\n\n")) {
				const block = buf.slice(0, sep);
				buf = buf.slice(sep + 2);
				let id: string | undefined;
				let event = "";
				let data = "";
				for (const line of block.split("\n")) {
					if (line.startsWith("id:")) id = line.slice(3).trim();
					else if (line.startsWith("event:")) event = line.slice(6).trim();
					else if (line.startsWith("data:"))
						data += (data ? "\n" : "") + line.slice(5).trimStart();
				}
				if (event && data) onFrame({ ...(id ? { id } : {}), event, data });
			}
		}
	} finally {
		if (onAbort) signal?.removeEventListener("abort", onAbort);
		if (stop()) void reader.cancel().catch(() => {});
		try {
			reader.releaseLock();
		} catch {}
	}
}
