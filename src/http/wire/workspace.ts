import type { AgentRow } from "./agents.ts";

/**
 * What an agent's worktree has dirty: `worktree` compares the working tree
 * (staged, unstaged and untracked) with HEAD; `base` compares it with the
 * merge base of the default branch (what the branch committed, plus dirty).
 */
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

/** One changed file in `GET /agents/:id/changes`. Paths are relative to the repo root. */
export interface ChangedFile {
	path: string;
	/** A rename's or copy's source. */
	oldPath?: string;
	status: ChangeStatus;
	/** Worktree mode: the index has changes for it (`git add`ed). */
	staged: boolean;
	/** Worktree mode: the working tree has changes the index does not. */
	unstaged: boolean;
	binary: boolean;
	/** A symbolic link (its diff shows the link target, never what it points at). */
	symlink?: boolean;
	/** Lines added and removed; null when unknown (binary, too large). */
	added: number | null;
	removed: number | null;
	/** Changes whenever the file's diff may have: a cache key for its diff. */
	key: string;
}

/** A branch compared with another ref: commits on each side. */
export interface BranchCompare {
	ref: string;
	ahead: number;
	behind: number;
}

/** `GET /agents/:id/changes?mode=` (also the `changes` SSE payload). */
export interface ChangesSummary {
	/** Local child ID when showing recorded edits, including reverted edits. */
	recordedChild?: string;
	/** Window of recorded child edits, when reading older history. */
	cursor?: string;
	/** This session has had an observed worktree or branch diff. Older peers omit it. */
	hasChanges?: boolean;
	/** Next older window of recorded edits. Opaque and scoped to this child. */
	nextCursor?: string;
	/** A bounded check could not establish the session's earlier changes. */
	changesHistoryIncomplete?: true;
	agent: string;
	mode: ChangesMode;
	/**
	 * False when there is nothing to diff: `no_cwd` (the agent has no
	 * folder), `not_a_repo`, `git_failed` (git is missing or timed out),
	 * `unsupported` (the agent's machine runs an older pulsar), `no_base`
	 * (base mode, and no default branch was found).
	 */
	available: boolean;
	reason?: "no_cwd" | "not_a_repo" | "git_failed" | "unsupported" | "no_base";
	/** The repo's folder name. */
	repo: string | null;
	/** The worktree's root folder. */
	root: string | null;
	/** Checked-out branch; null when HEAD is detached. */
	branch: string | null;
	/** Short commit id of HEAD; null in a repo with no commits yet. */
	head: string | null;
	upstream: BranchCompare | null;
	/** The default branch the base mode compares with, when known. */
	base: (BranchCompare & { mergeBase: string | null }) | null;
	files: ChangedFile[];
	/** Changed files in all; `files` holds at most 500. */
	total: number;
	truncated: boolean;
	added: number;
	removed: number;
	/** Changes whenever anything above may have. */
	stamp: string;
}

/**
 * `GET /agents/:id/changes/file?mode=&path=`: one file's unified diff (git's
 * own, or one built for an untracked file). `patch` is null for a binary
 * file, one over 512 KB (`tooLarge`), or one that is gone.
 */
export interface FileDiff {
	/** Every recorded child hunk has actual old/new file coordinates. */
	recordedFileLines?: true;
	/** Local child ID when showing recorded edits, including reverted edits. */
	recordedChild?: string;
	/** Window of recorded child edits, when reading older history. */
	cursor?: string;
	path: string;
	oldPath?: string;
	status: ChangeStatus;
	binary: boolean;
	tooLarge: boolean;
	patch: string | null;
	/** The `key` of the summary entry this diff belongs to. */
	key: string;
}

// ------------------------------------------------------------ git actions

/** A pull request of the agent's branch, as `gh` reports it. */
export interface GitPr {
	number: number;
	url: string;
	title: string;
	state: "open" | "draft" | "merged" | "closed";
	base: string;
	head: string;
}

/**
 * `GET /agents/:id/git/status`: what commit, push and PR need, read from
 * the agent's worktree (and `gh` for the PR, cached). `available: false`
 * says why there is nothing to act on.
 */
export interface GitStatus {
	agent: string;
	available: boolean;
	reason?: "no_cwd" | "not_a_repo" | "git_failed" | "unsupported";
	root: string | null;
	/** Checked-out branch; null when HEAD is detached. */
	branch: string | null;
	/** Short commit id of HEAD; null in a repo with no commits. */
	head: string | null;
	/** The repo's default branch (the remote's HEAD, else main / master). */
	defaultBranch: string | null;
	onDefault: boolean;
	/** The remote a push goes to; null when the repo has none. */
	remote: string | null;
	/** The branch's upstream (`origin/feat`); null before the first push. */
	upstream: string | null;
	/**
	 * Where a push goes: the same-named branch on the push remote
	 * (`origin/feat`), whatever the upstream is. Null without a branch or
	 * a remote.
	 */
	pushTo: string | null;
	/** The upstream is set but its branch is gone (deleted after a merge). */
	upstreamGone: boolean;
	/**
	 * Commits on the branch / on `pushTo` only, when the upstream is
	 * `pushTo`; 0 otherwise (no upstream, another branch, gone).
	 */
	ahead: number;
	behind: number;
	/** Changed files (staged, unstaged, untracked). */
	dirty: number;
	/** Files with merge conflicts. */
	conflicted: number;
	/** A merge, rebase, cherry-pick or revert in progress. */
	operation: "merge" | "rebase" | "cherry-pick" | "revert" | null;
	/** The push remote is on GitHub (PRs through `gh`). */
	github: boolean;
	/** `gh` on the agent's machine; null when not asked (no GitHub remote). */
	gh: "ok" | "missing" | "logged_out" | "error" | null;
	/** The branch's PR, open or not; null when none (or `gh` can't tell). */
	pr: GitPr | null;
}

/** One CI check of a PR. */
export interface GitCheck {
	name: string;
	state: "pass" | "fail" | "pending" | "skipped";
	url: string | null;
	workflow: string | null;
}

/** A review or a review comment on a PR (text from GitHub: untrusted). */
export interface GitReviewComment {
	author: string;
	body: string;
	/** An inline comment's file and line; null for a review's summary. */
	path: string | null;
	line: number | null;
	/** A review's verdict, for a review's summary. */
	verdict?: "approved" | "changes_requested" | "commented";
	url: string | null;
	at: string | null;
}

/** `GET /agents/:id/git/pr`: the branch's PR with checks and review comments. */
export interface GitPrDetails {
	agent: string;
	pr: GitPr | null;
	/** Why there is no PR to show: no GitHub remote, gh missing or logged out. */
	reason?: "no_github" | "gh_missing" | "gh_logged_out" | "gh_error";
	message?: string;
	checks: GitCheck[];
	review: "approved" | "changes_requested" | "review_required" | null;
	comments: GitReviewComment[];
}

/** Supported issue tracker / forge backends. */
export type ForgeProvider = "github" | "gitlab" | "linear" | "jira";

/** Where pulsar found the issue an agent works on. */
export type IssueSource = "tag" | "branch" | "pr" | "message";

/** One GitHub, GitLab, Linear, or Jira issue, as the issue card shows it (bounded; body is Markdown). */
export interface IssueInfo {
	provider?: ForgeProvider;
	/** Native key (`#1378`, `!42`, or `ENG-123`). */
	key?: string;
	number: number;
	title: string;
	state: "open" | "closed";
	stateReason: "completed" | "not_planned" | null;
	/** The issue's page (https only). */
	url: string | null;
	/** Label names with their hex color (no `#`), when provided. */
	labels: { name: string; color: string | null }[];
	assignees: string[];
	author: string | null;
	/** The body's first part (Markdown); `truncated` when cut. */
	body: string;
	truncated: boolean;
	updatedAt: string | null;
}

/**
 * `GET /agents/:id/issue`: the issue the agent works on (its `issue:` tag),
 * read on the agent's machine. Always 200: `reason` says why there
 * is no card.
 */
export interface IssueDetails {
	agent: string;
	provider?: ForgeProvider;
	/** Alphanumeric key when tracking Linear or Jira (`ENG-123`). */
	key?: string;
	/** The issue number the agent's tags name; null when none or non-numeric. */
	number: number | null;
	/** How it was found (absent for an older home node). */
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

/**
 * `POST /agents/:id/git/commit`. Every field but `assertion` is the acting
 * op's params (a remote proof covers exactly them). `confirmBusy` and
 * `confirmDefault` say the operator confirmed a commit while the agent
 * works, or on the default branch.
 */
export interface GitCommitParams {
	/** Paths from the changes summary (a rename: both paths). */
	files: string[];
	message: string;
	/** Commit on this new branch (switched to first). */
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

/** `POST /agents/:id/git/push`. */
export interface GitPushParams {
	confirmBusy?: boolean;
	confirmDefault?: boolean;
}
export interface GitPushResult {
	branch: string;
	remote: string;
	upstream: string;
	/** False: the upstream already had every commit. */
	pushed: boolean;
}

/** `POST /agents/:id/git/pr`: title and body default to the commits'. */
export interface GitPrParams {
	title?: string;
	body?: string;
	draft?: boolean;
}
export interface GitPrResult {
	pr: GitPr;
	/** False: the branch already had this PR. */
	created: boolean;
}

/** `POST /agents/:id/git/merge`: merge a PR/MR or local branch and optionally clean up linked worktree. */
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
	message: string;
}

/** `POST /agents/:id/git/suggest`: suggest commit or PR title/body from changes. */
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
	baseUrl: string;
	model: string;
	source: "env" | "file" | "none";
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

/** One file of a PR's diff, as GitHub has it at the PR's head. */
export interface GitReviewFile {
	path: string;
	/** A rename's old path. */
	oldPath: string | null;
	status: "added" | "removed" | "modified" | "renamed";
	added: number;
	removed: number;
	/** GitHub sent no patch: a binary file, or one too large to show. */
	binary: boolean;
	tooLarge: boolean;
}

/** One comment of a review thread (text from GitHub: untrusted). */
export interface GitThreadComment {
	id: number;
	author: string;
	body: string;
	at: string | null;
	url: string | null;
}

/** A review thread on a line of the PR's diff. */
export interface GitReviewThread {
	/** GitHub's node id (resolve, reply). */
	id: string;
	path: string;
	/** The line on its side at the PR's head; null when outdated. */
	line: number | null;
	startLine: number | null;
	originalLine: number | null;
	/** LEFT: the old side (a removed line); RIGHT: the new side. */
	side: "LEFT" | "RIGHT";
	outdated: boolean;
	resolved: boolean;
	canResolve: boolean;
	canReply: boolean;
	comments: GitThreadComment[];
	/** Comments past the first 100, not read (see them on GitHub). */
	moreComments?: number;
}

/**
 * `GET /agents/:id/git/review`: the branch's PR for review: its
 * description, files, threads, checks and reviews. Patches come per file
 * (`GET /agents/:id/git/review/file`).
 */
export interface GitPrReview {
	agent: string;
	pr: GitPr | null;
	reason?: GitPrDetails["reason"];
	message?: string;
	/** The PR's head commit (a line comment names it). */
	head: string | null;
	body: string;
	author: string | null;
	/** The gh account on the agent's machine wrote the PR (no approve). */
	ownPr: boolean;
	checks: GitCheck[];
	review: GitPrDetails["review"];
	/** Submitted reviews with a summary or a verdict. */
	reviews: GitReviewComment[];
	files: GitReviewFile[];
	/** More files changed than are listed. */
	truncated: boolean;
	threads: GitReviewThread[];
	/**
	 * Some threads or comments were not read (or reading them failed): the
	 * open count is a lower bound. The app says so and links to GitHub.
	 */
	threadsTruncated: boolean;
}

/** `GET /agents/:id/git/review/file?path=`: one file's patch (hunks only). */
export interface GitReviewPatch {
	agent: string;
	path: string;
	patch: string | null;
	binary: boolean;
	tooLarge: boolean;
}

/** `POST /agents/:id/git/comment`: a new comment on a line of the PR. */
export interface GitCommentParams {
	/** The PR and head commit the operator saw; refused if they moved. */
	number: number;
	head: string;
	path: string;
	line: number;
	side: "LEFT" | "RIGHT";
	body: string;
}

/** `POST /agents/:id/git/reply`: a reply in a review thread. */
export interface GitReplyParams {
	number: number;
	thread: string;
	body: string;
}

/** `POST /agents/:id/git/resolve`: resolve or reopen a review thread. */
export interface GitResolveParams {
	number: number;
	thread: string;
	resolved: boolean;
}

/** `POST /agents/:id/git/review`: submit a review. */
export interface GitReviewParams {
	number: number;
	/** The commit shown when the operator opened the review form. */
	head: string;
	event: "comment" | "approve" | "request_changes";
	body: string;
}

/** What a question is about (socket `lookup`), as the parser read it. */
export interface AskIntent {
	paths: string[];
	/** PR / issue numbers. */
	numbers: string[];
	branches: string[];
	projects: string[];
	machines: string[];
	/** Agent names (lowercase). */
	agents: string[];
	state: "idle" | "busy" | null;
	/** Other words, matched against branches, activity, tags and paths. */
	words: string[];
}

/** One agent that fits a question, and why. */
export interface AskMatch {
	agent: AgentRow;
	score: number;
	/** "Edited src/auth/session.ts 4m ago", "PR #1402", "branch fix-1378". */
	evidence: string[];
}

/** Socket `lookup {question, selector?}` (`pulsar ask`, MCP `list_agents question`): answered from what pulsar knows; nobody is woken. */
export interface AskRequest {
	question: string;
	selector?: string;
}

export interface AskResponse {
	question: string;
	intent: AskIntent;
	matches: AskMatch[];
	/** Matches before the cut. */
	total: number;
	/** Agents considered. */
	scanned: number;
	/** Some pool machines did not answer in time (`missing` names them). */
	partial?: boolean;
	missing?: string[];
}

// ------------------------------------------------------------ attachments

/** One file the operator attaches, as the browser describes it before upload. */
export interface AttachmentFileSpec {
	name: string;
	/** The browser's media type ("" when unknown). */
	type: string;
	size: number;
	/** Hex SHA-256 of the file's bytes. */
	sha256: string;
}

/**
 * `POST /agents/:id/attachments` params, signed as one `attachments.upload`
 * act: every file of one message, so one proof covers the whole upload.
 */
export interface AttachmentManifest {
	/** Bind this parent upload to one exact local child for explicit forwarding. */
	forwardTo?: string;
	/** Random per upload: two uploads of the same files are two acts. */
	nonce: string;
	files: AttachmentFileSpec[];
}

/** The upload the home node opened: then `PUT …/attachments/:upload/:index` per file. */
export interface AttachmentUpload {
	upload: string;
	/** The home can report saved offsets and accept the remaining bytes. */
	resumable?: true;
	/** Until then the upload takes bytes (ms since epoch). */
	expiresAt: number;
	files: { index: number; name: string }[];
}

/** A file saved on the agent's machine. */
export interface AttachmentSaved {
	/** Opaque receipt for a path-only upload bound to a specific child. */
	forwardRef?: string;
	/** Available image delivery method when this upload completed. Older peers omit it. */
	imageDelivery?: "inline" | "path";
	/** Opaque reference for a verified uploaded image. */
	imageRef?: string;
	name: string;
	/** Sniffed for images; else the browser's type. */
	type: string;
	size: number;
	/** Absolute path on the agent's machine. */
	path: string;
}

/** The home machine's confirmation of bytes written for this file. */
export interface AttachmentProgress {
	received: number;
	file: AttachmentSaved | null;
}

/** The answer to one `PUT …/attachments/:upload/:index`. */
export interface AttachmentPut {
	received: number;
	file: AttachmentSaved;
}

/** One `@` menu row: a tracked or untracked file, or a folder, relative to the agent's folder. */
export interface FileHit {
	path: string;
	kind: "file" | "dir";
}

/** `GET /agents/:id/files?q=`. */
export interface FileSearch {
	agent: string;
	available: boolean;
	/** Why there is no list (`no_cwd`, `workspace_missing`, `not_git`, `unavailable`, `unsupported`). */
	reason?: string;
	items: FileHit[];
	/** The folder holds more files than are searched. */
	truncated?: boolean;
}

/** One row of the file viewer's folder listing. */
export interface FileEntry {
	/** The file or folder name. */
	name: string;
	/** Relative to the agent's folder. */
	path: string;
	kind: "file" | "dir";
}

/**
 * `GET /agents/:id/files/tree?path=`: one folder of the agent's folder
 * (`path` empty: its top). Files git ignores are left out, unless the
 * folder itself is ignored or not in a repo (then it is read as it is).
 */
export interface FileTree {
	agent: string;
	path: string;
	available: boolean;
	/** `no_cwd`, `workspace_missing`, `not_found` (no such folder in it), `unavailable`, `unsupported`. */
	reason?: string;
	entries: FileEntry[];
	/** More entries than are listed. */
	truncated?: boolean;
}

/**
 * `GET /agents/:id/files/content?path=`: one file of the agent's folder.
 * `text` up to 1 MB (`truncated` past it); an image's bytes come from the
 * same route with `raw=1`. A secret-looking file (`.env`, keys) is
 * `sensitive` until asked with `reveal=1`.
 */
export interface FileContent {
	agent: string;
	path: string;
	available: boolean;
	/** `no_cwd`, `workspace_missing`, `not_found`, `not_file`, `refused` (in `.git`), `unavailable`, `unsupported`. */
	reason?: string;
	/** `sensitive`: the name looks like a secret; ask again with `reveal=1` to show it. */
	kind?: "text" | "image" | "pdf" | "binary" | "too_large" | "sensitive";
	/** Bytes on disk. */
	size?: number;
	text?: string;
	/** SHA-256 hex digest of the file's UTF-8 bytes when read untruncated. */
	hash?: string;
	truncated?: boolean;
	/** An image's type: png, jpeg, gif or webp. */
	mediaType?: string;
	/** The path from the git worktree's top (what Changes lists); null outside a repo. */
	repoPath?: string | null;
}

/** `POST /agents/:id/files/write` body (besides `assertion`). */
export interface FileWriteParams {
	path: string;
	content: string;
	/** SHA-256 hex digest from `GET /files/content` to detect concurrent edits. */
	expectedHash?: string;
	/** Overwrite even if `expectedHash` no longer matches disk. */
	force?: boolean;
}

export interface FileWriteResult {
	path: string;
	size: number;
	hash: string;
	savedAt: number;
}

// ------------------------------------------------------------------ launch

/** Harnesses the app can start (src/service/launch.ts has their fixed commands). */
export type LaunchHarness =
	import("../../harnesses/catalog.ts").Launchable["id"];

/**
 * `POST /agents/launch` params, signed as they are (the acting challenge
 * covers a digest of exactly this object). `nonce`: the client's id for one
 * press of Send, so a repeat starts nothing new.
 */
export interface LaunchSettings {
	model?: string;
	effort?: string;
}

export interface LaunchParams extends LaunchSettings {
	shared?: boolean;
	nonce: string;
	/** An absolute folder on that machine (`~/` is its home). */
	cwd: string;
	harness: LaunchHarness;
	/** Explicitly use this harness's native local terminal. */
	native?: true;
	/** `worktree`: a new git worktree next to the repo, on a new branch. */
	workspace: "current" | "worktree";
	/** The new branch (worktree only); Pulsar names one when absent. */
	branch?: string;
	/** What the new branch starts from (worktree only); HEAD when absent. */
	base?: string;
	/** Reopen this exact archived session in its original workspace. */
	resumeSessionId?: string;
	/** The first message, sent once the agent is ready. */
	prompt?: string;
	/** The agent's name in Pulsar. */
	name?: string;
	/** Initial tags applied to the launched agent. */
	tags?: string[];
	/** Saved AgentProfile id or name whose defaults populate unset launch fields. */
	profile?: string;
	/** Copy detected `.env*` files into new worktrees (default true). */
	copyEnv?: boolean;
	/** Agent id that launched, forked, or handed off to this session. */
	parentAgentId?: string;
	/** Relationship between `parentAgentId` and the new agent. */
	lineageKind?: "spawn" | "fork" | "handoff";
	/** Optional checkpoint id or ref whose workspace tree seeds a forked worktree. */
	checkpointRef?: string;
}

/** `POST /agents/launch` body. */
export interface LaunchRequest {
	/** Another machine (id or name); absent: this one. */
	machine?: string;
	params: LaunchParams;
	/** On another machine: the passkey assertion over its challenge. */
	assertion?: unknown;
}

export type LaunchStep =
	| "worktree"
	| "starting"
	| "waiting"
	/** A dialog in the agent's own terminal (folder trust): answer it there. */
	| "terminal"
	| "sending"
	| "done"
	| "failed";

/** One launch, as `POST /agents/launch`, `GET /launches/:id` and the `launch` event show it. */
export interface LaunchState {
	/** On another machine: `<machineId>/<id>`. */
	id: string;
	machineId: string;
	machine: string;
	harness: LaunchHarness;
	/** The folder the agent runs in (the new worktree's, when one was made). */
	cwd: string;
	branch: string | null;
	step: LaunchStep;
	/** A previously running launch interrupted by its home daemon restarting. */
	uncertain?: true;
	/** The relay has lost contact with the home daemon. */
	reconnecting?: true;
	/** The managed integration requires sign-in and the native executable was verified. */
	nativeFallback?: true;
	/** The terminal's dialog, or how far a step got. */
	detail: string | null;
	/** Why it failed (`step: "failed"`). */
	error: string | null;
	/** The agent once it showed up (a pool address on another machine). */
	agentId: string | null;
	/** It runs in this tmux session (`tmux attach -t <session>` on that machine). */
	session: string | null;
	/** A first message was given, and whether it went out. */
	prompt: boolean;
	sent: boolean;
	startedAt: number;
	updatedAt: number;
}

/** One folder agents ran in on a machine (`GET /machines/:m/projects`). */
export interface LaunchProject {
	path: string;
	name: string;
	/** Live agents there now. */
	agents: number;
	lastSeen: number;
}

/** `GET /machines/:m/projects`: where and what that machine can start. */
export interface LaunchOptions {
	machineId: string;
	machine: string;
	/** Its home folder (`~`). */
	home: string;
	projects: LaunchProject[];
	harnesses: {
		id: LaunchHarness;
		label: string;
		installed: boolean;
		/** Preferred launch path found on this machine; older peers omit it. */
		mode?: "acp" | "native";
		/** This node can verify explicit settings before a managed agent starts its first turn. */
		settings?: Partial<
			Record<keyof LaunchSettings, { value: string; label: string }[]>
		>;
	}[];
	/**
	 * False while the login shell is still looking (a slow rc file): then
	 * `installed` means nothing yet. Absent from older daemons.
	 */
	checked?: boolean;
	/** Auto-detected `.env*` filenames for the requested folder, when probed. */
	envFiles?: string[];
}

/** `GET /machines/:m/refs?cwd=`: branches to start a worktree from. */
export interface LaunchRefs {
	/** The repo's top folder; null when `cwd` is not in a git repo. */
	root: string | null;
	/** The checked-out branch (null: detached or no repo). */
	current: string | null;
	branches: { name: string; remote: boolean }[];
}
