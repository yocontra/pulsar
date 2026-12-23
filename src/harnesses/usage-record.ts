export interface UsageRecord {
	piAuxiliary?: true;
	sessionId?: string;
	t: number;
	model: string;
	input: number;
	inputUnspecified?: number;
	cacheRead: number;
	cacheWrite5m: number;
	cacheWrite1h: number;
	cacheWriteUnspecified?: number;
	output: number;
	longRequests?: UsageRecord[];
	claudeSession?: string;
	claudeAdjustment?: {
		sessionId?: string;
		executor: UsageRecord;
		advisors: UsageRecord[];
	};
	dedupeId?: string;
	account?: string;
	provider?: string;
}

export interface FileState {
	cwd?: string;
	model?: string;
	provider?: string;
	total?: CodexTotals;
	context?: { used: number; window: number | null };
	claudeIterations?: true;
	piAuxiliary?: true;
	piReplayUntil?: number;
	claudeContextReplay?: boolean;
	claudeReplayUntil?: number;
	fileId?: string;
	kimiStep?: string;
	kimiUsage?: UsageRecord;
}

export type CodexTotals = {
	input: number;
	cached: number;
	write: number;
	output: number;
};
