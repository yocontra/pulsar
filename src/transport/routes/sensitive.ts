import type { Hono } from "hono";
import { z } from "zod";
import { SENSITIVE_SAYS, SensitiveSession } from "../../harnesses/sensitive.ts";
import { fail, refuse } from "../../rpc.ts";
import type { PulsarService } from "../../service/index.ts";
import { protectSession } from "../../service/protect-session.ts";
import {
	checkLaunchPolicy,
	protect,
	protectedId,
	unlockProject,
} from "../../service/sensitive-policy.ts";
import { type Env, jsonBody, parse, requireSession } from "../http-schemas.ts";

const command = z.discriminatedUnion("action", [
	z.object({ action: z.literal("discover"), cwd: z.string().min(1) }),
	z.object({ action: z.literal("unlock"), cwd: z.string().min(1) }),
	z.object({
		action: z.literal("protect"),
		id: z.string(),
		revision: z.number().int().nonnegative(),
	}),
	z.object({
		action: z.literal("open"),
		harness: z.string(),
		cwd: z.string().min(1),
		resume: z.string().min(1).max(200).optional(),
		lock: z.boolean().optional(),
	}),
	z.object({
		action: z.literal("send"),
		id: z.string(),
		text: z.string().min(1).max(65536),
	}),
	z.object({
		action: z.literal("answer"),
		id: z.string(),
		key: z.string(),
		choice: z.string().optional(),
	}),
	z.object({
		action: z.enum(["close", "stop", "read"]),
		id: z.string(),
		version: z.number().optional(),
	}),
	z.object({ action: z.literal("list") }),
]);

export function sensitiveRoutes(
	api: Hono<Env>,
	service: PulsarService,
	owner: string,
) {
	const sessions = new Map<string, SensitiveSession>();
	const opening = new Set<string>();
	api.post("/sensitive", async (c) => {
		if (c.get("teamIdentity")) fail("not_found", "No such session");
		requireSession(c);
		c.header("Cache-Control", "no-store");
		const input = parse(command, await jsonBody(c));
		if ("cwd" in input) input.cwd = await service.launches.folder(input.cwd);
		if (input.action === "discover") {
			const discovery = new SensitiveSession("kiro", input.cwd);
			try {
				const ids = (await discovery.open(undefined, true)) ?? [];
				const saved: string[] = [];
				for (const id of ids) if (await protectedId("kiro", id)) saved.push(id);
				return c.json(saved);
			} finally {
				discovery.close();
			}
		}
		if (input.action === "unlock") {
			await unlockProject(input.cwd);
			return c.json([]);
		}
		if (
			(input.action === "protect" || input.action === "open") &&
			sessions.size >= 12
		)
			refuse("conflict", SENSITIVE_SAYS.limit);
		const op =
			input.action === "protect"
				? {
						action: "open" as const,
						lock: false,
						...(await protectSession(service, owner, input.id, input.revision)),
					}
				: input;
		if (op.action === "list")
			return c.json(
				[...sessions.values()].map(({ id, harness }) => ({ id, harness })),
			);
		if (op.action === "open") {
			await checkLaunchPolicy(op.harness, op.cwd, op.resume, true);
			const key = JSON.stringify([op.harness, op.resume]);
			if (sessions.size >= 12 || (op.resume && opening.has(key)))
				refuse(
					"conflict",
					sessions.size >= 12 ? SENSITIVE_SAYS.limit : SENSITIVE_SAYS.opening,
				);
			if (
				op.resume &&
				[...sessions.values()].some(
					(s) =>
						s.harness === op.harness &&
						s.view().sessionId === op.resume &&
						!s.view().closed,
				)
			)
				refuse("conflict", SENSITIVE_SAYS.alreadyOpen);
			const session = new SensitiveSession(op.harness, op.cwd);
			sessions.set(session.id, session);
			if (op.resume) opening.add(key);
			try {
				await session.open(op.resume);
				await protect(
					"session",
					JSON.stringify([op.harness, session.view().sessionId]),
				);
				if (op.lock && op.harness === "kiro") await protect("project", op.cwd);
				return c.json(session.view());
			} catch (e) {
				sessions.delete(session.id);
				session.close();
				throw e;
			} finally {
				if (op.resume) opening.delete(key);
			}
		}
		const session = sessions.get(op.id);
		if (!session) refuse("not_found", SENSITIVE_SAYS.gone);
		if (op.action === "read" && op.version === session.view().version)
			return c.json(null);
		if (op.action === "send") {
			if (session.view().active || session.view().closed || !op.text.trim())
				refuse(
					"conflict",
					session.view().closed
						? SENSITIVE_SAYS.closed
						: session.view().active
							? SENSITIVE_SAYS.busy
							: SENSITIVE_SAYS.prompt,
				);
			void session.prompt(op.text).catch(() => session.close());
		}
		if (op.action === "stop") session.cancel();
		if (op.action === "answer") session.decide(op.key, op.choice);
		if (op.action === "close") {
			sessions.delete(op.id);
			session.close();
		}
		return c.json(session.view());
	});
	return () => {
		for (const session of sessions.values()) session.close();
		sessions.clear();
	};
}
