const unlimited =
	process.env.PULSAR_NO_RATE_LIMIT === "1" && !!process.env.PULSAR_HOME;

export const LIMITS = {
	maxBody: 64 * 1024,
	inboxCap: 50,
	sendsPerMinute: unlimited ? 1_000_000 : 60,
	broadcastsPerMinute: unlimited ? 1_000_000 : 6,
	allAgentsFactor: 10,
	goneGraceMs: 60 * 60_000,
	messageRetentionMs: 14 * 24 * 3600_000,
	idleExitMs: 30 * 60_000,
	confirmAbove: 25,
	maxDrift: 0.05,
	resolveTokenMs: 10 * 60_000,
	maxResolveTokens: 500,
	maxSendIds: 10_000,
};

export const INTERVALS = {
	sweepMs: 5000,
	subagentsMs: 15_000,
	refreshGitMs: 30_000,
	refreshPrsMs: 60_000,
	refreshModelsMs: 30_000,
	usageMs: 60_000,
	limitsPoolMs: 5 * 60_000,
	refreshMachineMs: 10 * 60_000,
	pruneMs: 3600_000,
	rateWindowMs: 60_000,
};
