export function jsonError(
	status: number,
	code: string,
	message: string,
): Response {
	return Response.json({ error: { code, message } }, { status });
}

interface CodedError extends Error {
	readonly code: string;
	readonly status: number;
}

/** The body reader and the error reply of a plugin that throws `Failure`. */
export function jsonHttp(
	Failure: new (message: string, code: string, status: number) => CodedError,
) {
	return {
		async readJsonBody(req: Request): Promise<Record<string, unknown>> {
			const text = await req.text();
			if (!text.trim()) return {};
			const parsed = JSON.parse(text) as unknown;
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
				throw new Failure(
					"request body must be a JSON object",
					"invalid_body",
					400,
				);
			}
			return parsed as Record<string, unknown>;
		},

		errorResponse(err: unknown): Response {
			if (err instanceof Failure)
				return jsonError(err.status, err.code, err.message);
			if (err instanceof SyntaxError)
				return jsonError(400, "invalid_json", err.message);
			return jsonError(
				500,
				"internal_error",
				err instanceof Error ? err.message : String(err),
			);
		},
	};
}
