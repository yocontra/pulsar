import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

export function gooseUsagePath() {
	const configured = process.env.GOOSE_PATH_ROOT;
	const dir =
		configured && isAbsolute(configured)
			? join(configured, "data")
			: join(
					process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"),
					"goose",
				);
	return join(dir, "sessions", "sessions.db");
}
