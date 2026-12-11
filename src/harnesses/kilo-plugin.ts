import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { KILO_HOST_EVENTS } from "./kilo-host-events.ts";

export async function prepareKiloPlugin(
	env: NodeJS.ProcessEnv,
	dir: string,
	key: string,
	events?: { path: string; key: string },
) {
	if (env.KILO_PURE === "1" || env.KILO_PURE === "true") return false;
	let config: Record<string, unknown>;
	try {
		config = JSON.parse(env.KILO_CONFIG_CONTENT || "{}");
	} catch {
		return false;
	}
	if (
		!config ||
		typeof config !== "object" ||
		Array.isArray(config) ||
		(config.plugin !== undefined && !Array.isArray(config.plugin))
	)
		return false;
	const plugin = join(dir, "scope.mjs");
	const path = join(dir, "plugin-key");
	await writeFile(path, JSON.stringify({ tool: key, events: events?.key }), {
		mode: 0o600,
		flag: "wx",
	});
	await writeFile(
		plugin,
		`
import {readFile,unlink} from "node:fs/promises";
import {createHmac,randomUUID} from "node:crypto";
const keyPath=${JSON.stringify(path)};
const {tool:secret,events:eventKey}=JSON.parse(await readFile(keyPath,"utf8"));
await unlink(keyPath);
${KILO_HOST_EVENTS}
export default async ({client}) => ({
  ...(eventKey && {event:watchKilo(client,${JSON.stringify(events?.path ?? "")},eventKey)}),
  "tool.execute.before": async(input,output) => {
    const tool=/^pulsar_([a-z_]+)$/.exec(input.tool)?.[1];
    if (!tool) return;
    delete output.args._pulsarKilo;
    const path=[];
    for(let id=input.sessionID;id;) {
      if (path.length>=16 || path.includes(id) || !/^ses_[A-Za-z0-9]{8,100}$/.test(id)) return;
      const row=(await client.session.get({path:{id}})).data;
      if (!row || row.id !== id) return;
      path.unshift(id);
      id=row.parentID;
    }
    const id=randomUUID(), issued=Date.now();
    const payload=JSON.stringify([id,tool,[["args",output.args],["issued",issued],["path",path]]]);
    const proof=createHmac("sha256",secret).update(payload).digest("hex");
    output.args._pulsarKilo={id,issued,path,proof};
  }
});
`,
		{ mode: 0o600, flag: "wx" },
	);
	env.KILO_CONFIG_CONTENT = JSON.stringify({
		...config,
		plugin: [
			...((config.plugin as unknown[]) ?? []),
			pathToFileURL(plugin).href,
		],
	});
	return true;
}
