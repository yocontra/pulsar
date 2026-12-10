export interface SseFrame {
	id?: string;
	event: string;
	data: string;
}

/**
 * Decodes an HTTP `text/event-stream` response body into parsed SSE frames
 * (`id`, `event`, `data`), normalizing CRLF line endings.
 */
export async function readSseStream(
	body: ReadableStream<Uint8Array>,
	handlers: {
		onFrame: (frame: SseFrame) => void;
		onChunk?: () => void;
		shouldStop?: () => boolean;
	},
): Promise<void> {
	const reader = (body as ReadableStream<BufferSource>)
		.pipeThrough(new TextDecoderStream())
		.getReader();
	let buf = "";
	while (!handlers.shouldStop?.()) {
		const { value, done } = await reader.read();
		if (done || handlers.shouldStop?.()) break;
		handlers.onChunk?.();
		buf += value.replaceAll("\r\n", "\n");
		let sep = buf.indexOf("\n\n");
		while (sep >= 0) {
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
			if (event && data)
				handlers.onFrame({ ...(id ? { id } : {}), event, data });
			sep = buf.indexOf("\n\n");
		}
	}
}
