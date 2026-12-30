import type { MessageBlockInfo } from "./http/wire.ts";

export type JsonSchemaType =
	| "object"
	| "array"
	| "string"
	| "number"
	| "integer"
	| "boolean"
	| "null";

export interface JsonSchema {
	type?: JsonSchemaType | JsonSchemaType[];
	properties?: Record<string, JsonSchema>;
	required?: string[];
	additionalProperties?: boolean | JsonSchema;
	items?: JsonSchema;
	enum?: unknown[];
	const?: unknown;
	minLength?: number;
	maxLength?: number;
	minimum?: number;
	maximum?: number;
	description?: string;
}

export interface ParsedMessageBlock {
	schema: string;
	version: number;
	id: string;
	raw: string;
	data: Record<string, unknown> | null;
	parseError?: string;
}

export interface BlockValidationError {
	schema: string;
	version: number;
	id: string;
	path: string;
	message: string;
}

export interface ValidatedMessageBlocks {
	blocks: MessageBlockInfo[];
	errors: BlockValidationError[];
}

export type BlockSchemaLookup = (
	schemaId: string,
) => JsonSchema | null | undefined;

const INFO_RE = /^json#([a-z0-9][a-z0-9._-]{0,63})@(\d+)$/i;
const SCHEMA_ID_RE = /^([a-z0-9][a-z0-9._-]{0,63})@(\d+)$/i;
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const BLOCKQUOTE_RE = /^ {0,3}>/;

export const BUILTIN_MESSAGE_SCHEMAS: Readonly<Record<string, JsonSchema>> = {
	"git-commit@1": {
		type: "object",
		description: "Reference to a git commit.",
		required: ["sha"],
		additionalProperties: false,
		properties: {
			sha: { type: "string", minLength: 7, maxLength: 64 },
			branch: { type: "string", minLength: 1, maxLength: 200 },
			repo: { type: "string", minLength: 1, maxLength: 200 },
			message: { type: "string", maxLength: 4000 },
			summary: { type: "string", maxLength: 4000 },
			author: { type: "string", maxLength: 200 },
			files: { type: "array", items: { type: "string" } },
			url: { type: "string", maxLength: 2000 },
		},
	},
	"test-report@1": {
		type: "object",
		description: "Structured summary of a test run.",
		required: ["status"],
		additionalProperties: false,
		properties: {
			status: { type: "string", enum: ["pass", "fail", "error", "skipped"] },
			command: { type: "string", maxLength: 1000 },
			passed: { type: "number", minimum: 0 },
			failed: { type: "number", minimum: 0 },
			skipped: { type: "number", minimum: 0 },
			total: { type: "number", minimum: 0 },
			durationMs: { type: "number", minimum: 0 },
			summary: { type: "string", maxLength: 4000 },
			logPath: { type: "string", maxLength: 1000 },
			failures: {
				type: "array",
				items: {
					type: "object",
					required: ["name"],
					additionalProperties: false,
					properties: {
						name: { type: "string", minLength: 1, maxLength: 500 },
						message: { type: "string", maxLength: 4000 },
						file: { type: "string", maxLength: 1000 },
					},
				},
			},
		},
	},
	"review-verdict@1": {
		type: "object",
		description: "Code review decision and findings.",
		required: ["verdict"],
		additionalProperties: false,
		properties: {
			verdict: {
				type: "string",
				enum: ["approve", "request_changes", "comment", "block"],
			},
			summary: { type: "string", maxLength: 4000 },
			target: { type: "string", maxLength: 500 },
			score: { type: "number", minimum: 0, maximum: 10 },
			findings: {
				type: "array",
				items: {
					type: "object",
					required: ["message"],
					additionalProperties: false,
					properties: {
						severity: {
							type: "string",
							enum: ["critical", "high", "medium", "low", "info"],
						},
						path: { type: "string", maxLength: 1000 },
						line: { type: "integer", minimum: 1 },
						message: { type: "string", minLength: 1, maxLength: 4000 },
					},
				},
			},
		},
	},
	"pr-ref@1": {
		type: "object",
		description: "Reference to a pull request.",
		required: ["number", "url"],
		additionalProperties: false,
		properties: {
			number: { type: "integer", minimum: 1 },
			url: { type: "string", minLength: 1, maxLength: 2000 },
			repo: { type: "string", minLength: 1, maxLength: 200 },
			title: { type: "string", maxLength: 500 },
			state: { type: "string", enum: ["open", "draft", "merged", "closed"] },
			branch: { type: "string", maxLength: 200 },
			base: { type: "string", maxLength: 200 },
			headSha: { type: "string", minLength: 7, maxLength: 64 },
		},
	},
};

function isPlainObject(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

function deepEqual(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (typeof a !== typeof b || a === null || b === null) return false;
	if (Array.isArray(a) && Array.isArray(b)) {
		if (a.length !== b.length) return false;
		return a.every((v, i) => deepEqual(v, b[i]));
	}
	if (isPlainObject(a) && isPlainObject(b)) {
		const ka = Object.keys(a);
		const kb = Object.keys(b);
		if (ka.length !== kb.length) return false;
		return ka.every((k) => Object.hasOwn(b, k) && deepEqual(a[k], b[k]));
	}
	return false;
}

function matchesType(value: unknown, expected: JsonSchemaType): boolean {
	switch (expected) {
		case "null":
			return value === null;
		case "boolean":
			return typeof value === "boolean";
		case "number":
			return typeof value === "number" && Number.isFinite(value);
		case "integer":
			return typeof value === "number" && Number.isInteger(value);
		case "string":
			return typeof value === "string";
		case "array":
			return Array.isArray(value);
		case "object":
			return isPlainObject(value);
	}
}

export function validateJsonSchema(
	value: unknown,
	schema: JsonSchema,
	path = "$",
): Array<{ path: string; message: string }> {
	const errors: Array<{ path: string; message: string }> = [];

	if (schema.const !== undefined && !deepEqual(value, schema.const)) {
		errors.push({
			path,
			message: `Expected constant value ${JSON.stringify(schema.const)}.`,
		});
		return errors;
	}

	if (
		schema.enum !== undefined &&
		!schema.enum.some((candidate) => deepEqual(value, candidate))
	) {
		errors.push({
			path,
			message: `Expected one of ${JSON.stringify(schema.enum)}.`,
		});
	}

	if (schema.type !== undefined) {
		const allowed = Array.isArray(schema.type) ? schema.type : [schema.type];
		if (!allowed.some((t) => matchesType(value, t))) {
			errors.push({
				path,
				message: `Expected type ${allowed.join(" | ")}.`,
			});
			return errors;
		}
	}

	if (typeof value === "string") {
		if (schema.minLength !== undefined && value.length < schema.minLength) {
			errors.push({
				path,
				message: `String length ${value.length} is less than minLength ${schema.minLength}.`,
			});
		}
		if (schema.maxLength !== undefined && value.length > schema.maxLength) {
			errors.push({
				path,
				message: `String length ${value.length} exceeds maxLength ${schema.maxLength}.`,
			});
		}
	}

	if (typeof value === "number") {
		if (schema.minimum !== undefined && value < schema.minimum) {
			errors.push({
				path,
				message: `Value ${value} is less than minimum ${schema.minimum}.`,
			});
		}
		if (schema.maximum !== undefined && value > schema.maximum) {
			errors.push({
				path,
				message: `Value ${value} exceeds maximum ${schema.maximum}.`,
			});
		}
	}

	if (Array.isArray(value) && schema.items) {
		for (let i = 0; i < value.length; i++) {
			errors.push(
				...validateJsonSchema(value[i], schema.items, `${path}[${i}]`),
			);
		}
	}

	if (isPlainObject(value)) {
		if (schema.required) {
			for (const key of schema.required) {
				if (!Object.hasOwn(value, key) || value[key] === undefined) {
					errors.push({
						path: `${path}.${key}`,
						message: `Missing required property "${key}".`,
					});
				}
			}
		}
		if (schema.properties) {
			for (const [key, propSchema] of Object.entries(schema.properties)) {
				if (Object.hasOwn(value, key) && value[key] !== undefined) {
					errors.push(
						...validateJsonSchema(value[key], propSchema, `${path}.${key}`),
					);
				}
			}
		}
		if (schema.additionalProperties === false && schema.properties) {
			for (const key of Object.keys(value)) {
				if (!Object.hasOwn(schema.properties, key)) {
					errors.push({
						path: `${path}.${key}`,
						message: `Unexpected property "${key}".`,
					});
				}
			}
		} else if (
			schema.additionalProperties &&
			typeof schema.additionalProperties === "object"
		) {
			for (const key of Object.keys(value)) {
				if (!schema.properties || !Object.hasOwn(schema.properties, key)) {
					errors.push(
						...validateJsonSchema(
							value[key],
							schema.additionalProperties,
							`${path}.${key}`,
						),
					);
				}
			}
		}
	}

	return errors;
}

function isClosingFence(
	line: string,
	char: "`" | "~",
	minLen: number,
): boolean {
	const match = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
	if (!match) return false;
	const marker = match[1]!;
	return marker[0] === char && marker.length >= minLen;
}

/**
 * Extracts top-level CommonMark fenced code blocks whose info string matches
 * `json#<name>@<version>`. Fences nested inside longer fences or inside
 * blockquotes are ignored.
 */
export function parseMessageBlocks(text: string): ParsedMessageBlock[] {
	if (!text || !text.includes("json#")) return [];
	const lines = text.split(/\r?\n/);
	const out: ParsedMessageBlock[] = [];

	let open: {
		char: "`" | "~";
		len: number;
		info: string;
		lines: string[];
	} | null = null;

	for (const line of lines) {
		if (open) {
			if (isClosingFence(line, open.char, open.len)) {
				const infoMatch = INFO_RE.exec(open.info);
				if (infoMatch) {
					const schema = infoMatch[1]!.toLowerCase();
					const version = Number.parseInt(infoMatch[2]!, 10);
					const id = `${schema}@${version}`;
					const raw = open.lines.join("\n").trim();
					try {
						const parsed: unknown = JSON.parse(raw);
						if (isPlainObject(parsed)) {
							out.push({ schema, version, id, raw, data: parsed });
						} else {
							out.push({
								schema,
								version,
								id,
								raw,
								data: null,
								parseError: "Block JSON must be an object.",
							});
						}
					} catch (err) {
						out.push({
							schema,
							version,
							id,
							raw,
							data: null,
							parseError:
								err instanceof Error ? err.message : "Invalid JSON in block.",
						});
					}
				}
				open = null;
			} else {
				open.lines.push(line);
			}
			continue;
		}

		// Ignore blockquoted lines completely when looking for top-level fences.
		if (BLOCKQUOTE_RE.test(line)) continue;

		const openMatch = FENCE_OPEN_RE.exec(line);
		if (!openMatch) continue;
		const marker = openMatch[1]!;
		const char = marker[0] as "`" | "~";
		const info = openMatch[2]!.trim();
		// CommonMark rule: info strings on backtick fences cannot contain backticks.
		if (char === "`" && info.includes("`")) continue;
		open = { char, len: marker.length, info, lines: [] };
	}

	return out;
}

export function validateMessageBlocks(
	text: string,
	lookupSchema?: BlockSchemaLookup,
): ValidatedMessageBlocks {
	const parsed = parseMessageBlocks(text);
	const blocks: MessageBlockInfo[] = [];
	const errors: BlockValidationError[] = [];

	for (const block of parsed) {
		if (block.parseError || block.data === null) {
			errors.push({
				schema: block.schema,
				version: block.version,
				id: block.id,
				path: "$",
				message: block.parseError ?? "Invalid block JSON.",
			});
			continue;
		}

		const schema =
			lookupSchema?.(block.id) ?? BUILTIN_MESSAGE_SCHEMAS[block.id];
		if (!schema) {
			errors.push({
				schema: block.schema,
				version: block.version,
				id: block.id,
				path: "$",
				message: `Unknown block schema "${block.id}".`,
			});
			continue;
		}

		const issues = validateJsonSchema(block.data, schema, "$");
		if (issues.length > 0) {
			for (const issue of issues) {
				errors.push({
					schema: block.schema,
					version: block.version,
					id: block.id,
					path: issue.path,
					message: issue.message,
				});
			}
			continue;
		}

		blocks.push({
			schema: block.schema,
			version: block.version,
			data: block.data,
		});
	}

	return { blocks, errors };
}

export function formatBlock(
	schemaId: string,
	data: Record<string, unknown>,
): string {
	const match = SCHEMA_ID_RE.exec(schemaId.trim());
	if (!match) {
		throw new Error(
			`Invalid block schema id "${schemaId}"; expected "<name>@<version>".`,
		);
	}
	const normalizedId = `${match[1]!.toLowerCase()}@${Number.parseInt(match[2]!, 10)}`;
	const json = JSON.stringify(data, null, 2);
	let maxTicks = 0;
	for (const m of json.matchAll(/`+/g)) {
		if (m[0].length > maxTicks) maxTicks = m[0].length;
	}
	const fence = "`".repeat(Math.max(3, maxTicks + 1));
	return `${fence}json#${normalizedId}\n${json}\n${fence}`;
}
