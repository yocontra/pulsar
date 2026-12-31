import { expect, mock, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import * as win from "../src/win-command.ts";
import { withTempDir } from "./helpers.ts";

const AGENT = `
import {createInterface} from "node:readline";
const reply=(id,result)=>console.log(JSON.stringify({jsonrpc:"2.0",id,result}));
for await(const line of createInterface({input:process.stdin})){
 const {id,method}=JSON.parse(line);
 if(method==="initialize")reply(id,{protocolVersion:1,agentCapabilities:{}});
 if(method==="session/new")reply(id,{sessionId:"fixture"});
}`;

// On Windows a provider can be a .cmd file, which only the resolver can start.
test("a Sensitive session starts its provider through the platform resolver", () =>
	withTempDir("ps-launch-", async (dir) => {
		const script = join(dir, "agent.mjs");
		await writeFile(script, AGENT);
		const asked: string[] = [];
		mock.module("../src/win-command.ts", () => ({
			...win,
			platformCommandAsync: async (cmd: string) => {
				asked.push(cmd);
				return { cmd: process.execPath, args: [script] };
			},
		}));
		const { SensitiveSession } = await import("../src/harnesses/sensitive.ts");
		const session = new SensitiveSession("gemini", dir);
		try {
			await session.open();
			expect(asked).toEqual(["gemini"]);
		} finally {
			session.close();
		}
		const late = new SensitiveSession("gemini", dir);
		const opening = late.open();
		late.close();
		await expect(opening).rejects.toThrow();
	}));
