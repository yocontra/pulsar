import type { AgentRow } from "./agents.ts";

export type ChangesMode = "worktree" | "base";

export type ChangeStatus =
	| "modified"
	| "added"
	| "deleted"
	| "renamed"
	| "copied"
	| "typechange"
	| "conflicted"
	| "untracked";

export interface ChangedFile {
	path: string;
	oldPath?: string;
	status: ChangeStatus;
	staged: boolean;
	unstaged: boolean;
	binary: boolean;
	symlink?: boolean;
	added: number | null;
	removed: number | null;
	key: string;
}

export interface BranchCompare {
	ref: string;
	ahead: number;
	behind: number;
}

export interface ChangesSummary {
	recordedChild?: string;
	cursor?: string;
	hasChanges?: boolean;
	nextCursor?: string;
	changesHistoryIncomplete?: true;
	agent: string;
	mode: ChangesMode;
	available: boolean;
	reason?: "no_cwd" | "not_a_repo" | "git_failed" | "unsupported" | "no_base";
	repo: string | null;
	root: string | null;
	branch: string | null;
	head: string | null;
	upstream: BranchCompare | null;
	base: (BranchCompare & { mergeBase: string | null }) | null;
	files: ChangedFile[];
	total: number;
	truncated: boolean;
	added: number;
	removed: number;
	stamp: string;
}

export interface FileDiff {
	recordedFileLines?: true;
	recordedChild?: string;
	cursor?: string;
	path: string;
	oldPath?: string;
	status: ChangeStatus;
	binary: boolean;
	tooLarge: boolean;
	patch: string | null;
	key: string;
}

export interface GitPr {
	number: number;
	url: string;
	title: string;
	state: "open" | "draft" | "merged" | "closed";
	base: string;
	head: string;
}

export interface GitStatus {
	agent: string;
	available: boolean;
	reason?: "no_cwd" | "not_a_repo" | "git_failed" | "unsupported";
	root: string | null;
	branch: string | null;
	head: string | null;
	defaultBranch: string | null;
	onDefault: boolean;
	remote: string | null;
	upstream: string | null;
	pushTo: string | null;
	upstreamGone: boolean;
	ahead: number;
	behind: number;
	dirty: number;
	conflicted: number;
	operation: "merge" | "rebase" | "cherry-pick" | "revert" | null;
	github: boolean;
	gh: "ok" | "missing" | "logged_out" | "error" | null;
	pr: GitPr | null;
}

export interface GitCheck {
	name: string;
	state: "pass" | "fail" | "pending" | "skipped";
	url: string | null;
	workflow: string | null;
}

export interface GitReviewComment {
	author: string;
	body: string;
	path: string | null;
	line: number | null;
	verdict?: "approved" | "changes_requested" | "commented";
	url: string | null;
	at: string | null;
}

export interface GitPrDetails {
	agent: string;
	pr: GitPr | null;
	reason?: "no_github" | "gh_missing" | "gh_logged_out" | "gh_error";
	message?: string;
	checks: GitCheck[];
	review: "approved" | "changes_requested" | "review_required" | null;
	comments: GitReviewComment[];
}

export type ForgeProvider = "github" | "gitlab" | "linear" | "jira";

export type IssueSource = "tag" | "branch" | "pr" | "message";

export interface IssueInfo {
	provider?: ForgeProvider;
	key?: string;
	number: number;
	title: string;
	state: "open" | "closed";
	stateReason: "completed" | "not_planned" | null;
	url: string | null;
	labels: { name: string; color: string | null }[];
	assignees: string[];
	author: string | null;
	body: string;
	truncated: boolean;
	updatedAt: string | null;
}

export interface IssueDetails {
	agent: string;
	provider?: ForgeProvider;
	key?: string;
	number: number | null;
	source?: IssueSource;
	issue: IssueInfo | null;
	reason?:
		| "no_issue"
		| "no_github"
		| "gh_missing"
		| "gh_logged_out"
		| "not_found"
		| "gh_error"
		| "unsupported";
	message?: string;
}

export interface GitCommitParams {
	files: string[];
	message: string;
	newBranch?: string;
	confirmBusy?: boolean;
	confirmDefault?: boolean;
}
export interface GitCommitResult {
	sha: string;
	branch: string | null;
	subject: string;
	files: number;
}

export interface GitPushParams {
	confirmBusy?: boolean;
	confirmDefault?: boolean;
}
export interface GitPushResult {
	branch: string;
	remote: string;
	upstream: string;
	pushed: boolean;
}

export interface GitPrParams {
	title?: string;
	body?: string;
	draft?: boolean;
}
export interface GitPrResult {
	pr: GitPr;
	created: boolean;
}

export interface GitMergeParams {
	method?: "merge" | "squash" | "rebase";
	deleteBranch?: boolean;
	removeWorktree?: boolean;
	confirmBusy?: boolean;
}

export interface GitMergeResult {
	ok: true;
	method: "merge" | "squash" | "rebase";
	via: "gh" | "glab" | "local";
	branch: string | null;
	target: string | null;
	prNumber?: number | null;
	branchDeleted: boolean;
	worktreeRemoved: boolean;
	/** What the cleanup after the merge could not do. */
	problem?: string;
	message: string;
}

export interface GitSuggestParams {
	kind: "commit" | "pr";
	files?: string[];
}

export interface GitSuggestResult {
	source: "llm" | "heuristic";
	model?: string;
	message?: string;
	title?: string;
	body?: string;
}

export interface LlmConfigStatus {
	configured: boolean;
	harness: string | null;
	available: { id: string; label: string }[];
}

export interface ForgesStatus {
	gh: { installed: boolean; loggedIn: boolean };
	glab: { installed: boolean; loggedIn: boolean };
	linear: { configured: boolean; source: "env" | "file" | "none" };
	jira: {
		configured: boolean;
		baseUrl: string | null;
		email?: string | null;
		source: "env" | "file" | "none";
	};
}

export interface IntegrationsStatus {
	llm: LlmConfigStatus;
	forges: ForgesStatus;
}

export interface ForgeIssueItem {
	id: string;
	provider: ForgeProvider;
	key: string;
	number?: number;
	title: string;
	state: "open" | "closed";
	url: string | null;
	labels: string[];
	branchSuggestion: string;
	project?: string;
	body?: string;
}

export interface GitReviewFile {
	path: string;
	oldPath: string | null;
	status: "added" | "removed" | "modified" | "renamed";
	added: number;
	removed: number;
	binary: boolean;
	tooLarge: boolean;
}

export interface GitThreadComment {
	id: number;
	author: string;
	body: string;
	at: string | null;
	url: string | null;
}

export interface GitReviewThread {
	id: string;
	path: string;
	line: number | null;
	startLine: number | null;
	originalLine: number | null;
	side: "LEFT" | "RIGHT";
	outdated: boolean;
	resolved: boolean;
	canResolve: boolean;
	canReply: boolean;
	comments: GitThreadComment[];
	moreComments?: number;
}

export interface GitPrReview {
	agent: string;
	pr: GitPr | null;
	reason?: GitPrDetails["reason"];
	message?: string;
	head: string | null;
	body: string;
	author: string | null;
	ownPr: boolean;
	checks: GitCheck[];
	review: GitPrDetails["review"];
	reviews: GitReviewComment[];
	files: GitReviewFile[];
	truncated: boolean;
	threads: GitReviewThread[];
	threadsTruncated: boolean;
}

export interface GitReviewPatch {
	agent: string;
	path: string;
	patch: string | null;
	binary: boolean;
	tooLarge: boolean;
}

export interface GitCommentParams {
	number: number;
	head: string;
	path: string;
	line: number;
	side: "LEFT" | "RIGHT";
	body: string;
}

export interface GitReplyParams {
	number: number;
	thread: string;
	body: string;
}

export interface GitResolveParams {
	number: number;
	thread: string;
	resolved: boolean;
}

export interface GitReviewParams {
	number: number;
	head: string;
	event: "comment" | "approve" | "request_changes";
	body: string;
}

export interface AskIntent {
	paths: string[];
	numbers: string[];
	branches: string[];
	projects: string[];
	machines: string[];
	agents: string[];
	state: "idle" | "busy" | null;
	words: string[];
}

export interface AskMatch {
	agent: AgentRow;
	score: number;
	evidence: string[];
}

export interface AskRequest {
	question: string;
	selector?: string;
}

export interface AskResponse {
	question: string;
	intent: AskIntent;
	matches: AskMatch[];
	total: number;
	scanned: number;
	partial?: boolean;
	missing?: string[];
}

export interface AttachmentFileSpec {
	name: string;
	type: string;
	size: number;
	sha256: string;
}

export interface AttachmentManifest {
	forwardTo?: string;
	nonce: string;
	files: AttachmentFileSpec[];
}

export interface AttachmentUpload {
	upload: string;
	resumable?: true;
	expiresAt: number;
	files: { index: number; name: string }[];
}

export interface AttachmentSaved {
	forwardRef?: string;
	imageDelivery?: "inline" | "path";
	imageRef?: string;
	name: string;
	type: string;
	size: number;
	path: string;
}

export interface AttachmentProgress {
	received: number;
	file: AttachmentSaved | null;
}

export interface AttachmentPut {
	received: number;
	file: AttachmentSaved;
}

export interface FileHit {
	path: string;
	kind: "file" | "dir";
}

export interface FileSearch {
	agent: string;
	available: boolean;
	reason?: string;
	items: FileHit[];
	truncated?: boolean;
}

export interface FileEntry {
	name: string;
	path: string;
	kind: "file" | "dir";
}

export interface FileTree {
	agent: string;
	path: string;
	available: boolean;
	reason?: string;
	entries: FileEntry[];
	truncated?: boolean;
}

export interface FileContent {
	agent: string;
	path: string;
	available: boolean;
	reason?: string;
	kind?:
		| "text"
		| "image"
		| "video"
		| "audio"
		| "pdf"
		| "binary"
		| "too_large"
		| "sensitive";
	size?: number;
	text?: string;
	hash?: string;
	truncated?: boolean;
	mediaType?: string;
	repoPath?: string | null;
}

export interface FileWriteParams {
	path: string;
	content: string;
	expectedHash?: string;
	force?: boolean;
}

export interface FileWriteResult {
	path: string;
	size: number;
	hash: string;
	savedAt: number;
}

export type LaunchHarness =
	import("../../harness-catalog/catalog.ts").Launchable["id"];

export interface LaunchSettings {
	model?: string;
	effort?: string;
}

export interface LaunchParams extends LaunchSettings {
	shared?: boolean;
	nonce: string;
	cwd: string;
	harness: LaunchHarness;
	native?: true;
	workspace: "current" | "worktree";
	branch?: string;
	base?: string;
	resumeSessionId?: string;
	prompt?: string;
	name?: string;
	tags?: string[];
	profile?: string;
	copyEnv?: boolean;
	parentAgentId?: string;
	lineageKind?: "spawn" | "fork" | "handoff";
	/**
	 * Start with the whole conversation of `parentAgentId`, as a native session
	 * of this harness.
	 */
	convert?: true;
	checkpointRef?: string;
}

export type LaunchStep =
	| "worktree"
	| "starting"
	| "waiting"
	| "terminal"
	| "sending"
	| "done"
	| "failed";

export interface LaunchState {
	id: string;
	machineId: string;
	machine: string;
	harness: LaunchHarness;
	cwd: string;
	branch: string | null;
	step: LaunchStep;
	uncertain?: true;
	reconnecting?: true;
	nativeFallback?: true;
	detail: string | null;
	error: string | null;
	agentId: string | null;
	session: string | null;
	prompt: boolean;
	sent: boolean;
	startedAt: number;
	updatedAt: number;
}

export interface LaunchProject {
	path: string;
	name: string;
	agents: number;
	lastSeen: number;
}

export interface LaunchOptions {
	machineId: string;
	machine: string;
	home: string;
	projects: LaunchProject[];
	harnesses: {
		id: LaunchHarness;
		label: string;
		installed: boolean;
		mode?: "acp" | "native";
		/** This service can start the harness with a converted conversation. */
		converts?: boolean;
		settings?: Partial<
			Record<keyof LaunchSettings, { value: string; label: string }[]>
		>;
	}[];
	checked?: boolean;
	envFiles?: string[];
}

export interface LaunchRefs {
	root: string | null;
	current: string | null;
	branches: { name: string; remote: boolean }[];
}
