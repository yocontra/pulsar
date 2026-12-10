import type { EvalTask } from "./types.ts";

const SPEC = `# Mini-Ledger Multi-Module TypeScript Library

Implement a strict TypeScript double-entry accounting ledger across 5 modules:
- \`src/types.ts\`: Shared domain types and \`LedgerError\`.
- \`src/ledger.ts\`: Account & double-entry transaction store (\`LedgerStore\`).
- \`src/reconcile.ts\`: Batch validation & statement reconciliation helpers.
- \`src/reports.ts\`: Trial balance, income statement, account statement, and CSV formatter.
- \`src/index.ts\`: Clean barrel re-exporting all public types, classes, and functions.

## Strict Design Contract
- Amounts are non-negative integers in minor units (cents). Never use floating-point math.
- Account types: \`"asset" | "liability" | "equity" | "revenue" | "expense"\`.
  - Debit-normal accounts (\`"asset" | "expense"\`): net balance = \`debits - credits\`.
  - Credit-normal accounts (\`"liability" | "equity" | "revenue"\`): net balance = \`credits - debits\`.
- \`LedgerError extends Error\` must have \`readonly code: "DUPLICATE_ACCOUNT" | "UNKNOWN_ACCOUNT" | "UNBALANCED_ENTRY" | "INVALID_AMOUNT" | "DUPLICATE_ENTRY" | "VOID_CONFLICT" | "EMPTY_POSTINGS"\`.

## Module Specifications

### 1. \`src/types.ts\`
Export:
- \`AccountType = "asset" | "liability" | "equity" | "revenue" | "expense"\`
- \`PostingSide = "debit" | "credit"\`
- \`Account\`: \`{ id: string; name: string; type: AccountType; currency: string }\`
- \`Posting\`: \`{ accountId: string; side: PostingSide; amount: number }\`
- \`EntryInput\`: \`{ id: string; timestamp: number; memo?: string; postings: Posting[] }\`
- \`Entry\`: \`EntryInput & { voided?: boolean; voidOf?: string }\`
- \`TrialBalanceRow\`: \`{ accountId: string; name: string; type: AccountType; debitTotal: number; creditTotal: number; netBalance: number }\`
- \`IncomeStatement\`: \`{ totalRevenue: number; totalExpense: number; netIncome: number }\`
- \`BankLine\`: \`{ ref: string; accountId: string; delta: number }\` (signed cents relative to account normal balance)
- \`ReconcileResult\`: \`{ matched: string[]; missingInLedger: BankLine[]; missingInBank: Entry[]; mismatchedAmounts: Array<{ id: string; bankDelta: number; ledgerDelta: number }> }\`
- \`LedgerError\` class extending \`Error\` with \`code\`.

### 2. \`src/ledger.ts\`
Export \`isDebitNormal(type: AccountType): boolean\` and \`class LedgerStore\`:
- \`createAccount(account: Account): Account\` (throws \`DUPLICATE_ACCOUNT\` if id exists).
- \`getAccount(id: string): Account | undefined\`
- \`listAccounts(): Account[]\`
- \`post(input: EntryInput): Entry\`:
  - Rejects empty postings (\`EMPTY_POSTINGS\`), duplicate entry id (\`DUPLICATE_ENTRY\`), unknown account (\`UNKNOWN_ACCOUNT\`), non-integer or \`<= 0\` amount (\`INVALID_AMOUNT\`), or \`sum(debits) !== sum(credits)\` (\`UNBALANCED_ENTRY\`). Also verifies all postings share the same currency unless currency check is N/A on single-currency.
  - Stores defensive copies so mutating input after \`post()\` does not mutate ledger state.
- \`voidEntry(entryId: string, voidId: string, timestamp: number): Entry\`:
  - Throws \`UNKNOWN_ACCOUNT\` if entryId not found? No, use \`VOID_CONFLICT\` if entry doesn't exist, is already voided, or voidId already exists.
  - Marks original entry \`voided = true\` and appends a reversing entry with \`voidOf: entryId\` and flipped sides (\`debit <-> credit\`).
- \`listEntries(): Entry[]\`
- \`entriesFor(accountId: string): Entry[]\`
- \`balanceOf(accountId: string, asOfTimestamp?: number): number\` (signed net balance in normal direction; throws \`UNKNOWN_ACCOUNT\` if account missing; respects \`asOfTimestamp\` inclusive).

### 3. \`src/reconcile.ts\`
Export:
- \`validateBatch(store: LedgerStore, inputs: EntryInput[]): Array<{ index: number; id: string; code: string; message: string }>\` — validates without mutating \`store\` (also detects duplicate ids within the batch!).
- \`postBatchAtomic(store: LedgerStore, inputs: EntryInput[]): Entry[]\` — if \`validateBatch\` finds issues, throws the first \`LedgerError\` and leaves \`store\` untouched; otherwise posts all in order.
- \`reconcileBank(store: LedgerStore, accountId: string, bankLines: BankLine[]): ReconcileResult\` — matches \`Entry.id === bankLine.ref\` for non-void entries touching \`accountId\` (skipping entries whose reversing entry already exists? Include non-voided non-reversal entries touching \`accountId\`; net impact \`ledgerDelta\` uses normal direction).

### 4. \`src/reports.ts\`
Export:
- \`trialBalance(store: LedgerStore, asOfTimestamp?: number): { rows: TrialBalanceRow[]; totalDebits: number; totalCredits: number; balanced: boolean }\`
- \`incomeStatement(store: LedgerStore, fromTs?: number, toTs?: number): IncomeStatement\` — sums revenue credits minus debits and expense debits minus credits across entries in \`[fromTs, toTs]\` (inclusive).
- \`accountStatement(store: LedgerStore, accountId: string): Array<{ entryId: string; timestamp: number; memo?: string; delta: number; runningBalance: number }>\` (sorted chronologically by timestamp, stable by insertion).
- \`exportTrialBalanceCsv(store: LedgerStore, asOfTimestamp?: number): string\` — header \`accountId,name,type,debitTotal,creditTotal,netBalance\` plus rows sorted by \`accountId\`.

### 5. \`src/index.ts\`
Re-export everything publicly from \`./types.ts\`, \`./ledger.ts\`, \`./reconcile.ts\`, and \`./reports.ts\`.
`;

const BASE_PACKAGE_JSON = JSON.stringify(
	{
		name: "mini-ledger",
		version: "0.1.0",
		type: "module",
		scripts: { typecheck: "tsc --noEmit" },
	},
	null,
	2,
);

const BASE_TSCONFIG = JSON.stringify(
	{
		compilerOptions: {
			target: "ES2023",
			module: "ESNext",
			moduleResolution: "Bundler",
			strict: true,
			noUncheckedIndexedAccess: true,
			allowImportingTsExtensions: true,
			noEmit: true,
			skipLibCheck: true,
		},
		include: ["src/**/*.ts"],
	},
	null,
	2,
);

const GRADE_TESTS = `
import { describe, expect, test } from "bun:test";
import {
	LedgerError,
	LedgerStore,
	accountStatement,
	exportTrialBalanceCsv,
	incomeStatement,
	isDebitNormal,
	postBatchAtomic,
	reconcileBank,
	trialBalance,
	validateBatch,
} from "./src/index.ts";

function setupStore() {
	const store = new LedgerStore();
	store.createAccount({ id: "cash", name: "Cash", type: "asset", currency: "USD" });
	store.createAccount({ id: "ar", name: "Accounts Receivable", type: "asset", currency: "USD" });
	store.createAccount({ id: "rev", name: "Sales Revenue", type: "revenue", currency: "USD" });
	store.createAccount({ id: "exp", name: "Cloud Hosting", type: "expense", currency: "USD" });
	store.createAccount({ id: "eq", name: "Owner Equity", type: "equity", currency: "USD" });
	return store;
}

describe("mini-ledger grading suite", () => {
	test("normal direction helper", () => {
		expect(isDebitNormal("asset")).toBe(true);
		expect(isDebitNormal("expense")).toBe(true);
		expect(isDebitNormal("liability")).toBe(false);
		expect(isDebitNormal("equity")).toBe(false);
		expect(isDebitNormal("revenue")).toBe(false);
	});

	test("duplicate and unknown accounts throw typed LedgerError", () => {
		const s = setupStore();
		expect(() =>
			s.createAccount({ id: "cash", name: "Dup", type: "asset", currency: "USD" }),
		).toThrow(LedgerError);
		try {
			s.createAccount({ id: "cash", name: "Dup", type: "asset", currency: "USD" });
		} catch (e) {
			expect((e as LedgerError).code).toBe("DUPLICATE_ACCOUNT");
		}
		expect(() => s.balanceOf("missing")).toThrow(LedgerError);
	});

	test("post enforces integer > 0 and balanced debits/credits", () => {
		const s = setupStore();
		expect(() =>
			s.post({ id: "e0", timestamp: 1, postings: [] }),
		).toThrow(LedgerError);
		expect(() =>
			s.post({
				id: "e1",
				timestamp: 1,
				postings: [
					{ accountId: "cash", side: "debit", amount: 100 },
					{ accountId: "rev", side: "credit", amount: 99 },
				],
			}),
		).toThrow(LedgerError);
		expect(() =>
			s.post({
				id: "e2",
				timestamp: 1,
				postings: [
					{ accountId: "cash", side: "debit", amount: 12.5 },
					{ accountId: "rev", side: "credit", amount: 12.5 },
				],
			}),
		).toThrow(LedgerError);
	});

	test("defensive copies prevent post-mutation corruption", () => {
		const s = setupStore();
		const input = {
			id: "e1",
			timestamp: 100,
			postings: [
				{ accountId: "cash", side: "debit" as const, amount: 500 },
				{ accountId: "eq", side: "credit" as const, amount: 500 },
			],
		};
		s.post(input);
		input.postings[0]!.amount = 99999;
		expect(s.balanceOf("cash")).toBe(500);
	});

	test("voidEntry creates reversing entry and zeros balance", () => {
		const s = setupStore();
		s.post({
			id: "sale1",
			timestamp: 10,
			postings: [
				{ accountId: "cash", side: "debit", amount: 2500 },
				{ accountId: "rev", side: "credit", amount: 2500 },
			],
		});
		expect(s.balanceOf("cash")).toBe(2500);
		expect(s.balanceOf("rev")).toBe(2500);

		const revEntry = s.voidEntry("sale1", "void-sale1", 20);
		expect(revEntry.voidOf).toBe("sale1");
		expect(s.balanceOf("cash", 15)).toBe(2500);
		expect(s.balanceOf("cash", 20)).toBe(0);
		expect(s.balanceOf("rev")).toBe(0);

		expect(() => s.voidEntry("sale1", "void-again", 30)).toThrow(LedgerError);
	});

	test("trialBalance balances across multiple postings", () => {
		const s = setupStore();
		s.post({
			id: "fund",
			timestamp: 1,
			postings: [
				{ accountId: "cash", side: "debit", amount: 10000 },
				{ accountId: "eq", side: "credit", amount: 10000 },
			],
		});
		s.post({
			id: "sale",
			timestamp: 2,
			postings: [
				{ accountId: "cash", side: "debit", amount: 3000 },
				{ accountId: "ar", side: "debit", amount: 2000 },
				{ accountId: "rev", side: "credit", amount: 5000 },
			],
		});
		const tb = trialBalance(s);
		expect(tb.balanced).toBe(true);
		expect(tb.totalDebits).toBe(15000);
		expect(tb.totalCredits).toBe(15000);
	});

	test("incomeStatement respects inclusive timestamp window", () => {
		const s = setupStore();
		s.post({
			id: "r1",
			timestamp: 100,
			postings: [
				{ accountId: "cash", side: "debit", amount: 4000 },
				{ accountId: "rev", side: "credit", amount: 4000 },
			],
		});
		s.post({
			id: "x1",
			timestamp: 200,
			postings: [
				{ accountId: "exp", side: "debit", amount: 1500 },
				{ accountId: "cash", side: "credit", amount: 1500 },
			],
		});
		s.post({
			id: "r2",
			timestamp: 300,
			postings: [
				{ accountId: "cash", side: "debit", amount: 2000 },
				{ accountId: "rev", side: "credit", amount: 2000 },
			],
		});
		const q1 = incomeStatement(s, 100, 200);
		expect(q1.totalRevenue).toBe(4000);
		expect(q1.totalExpense).toBe(1500);
		expect(q1.netIncome).toBe(2500);
	});

	test("accountStatement produces running balance in chronological order", () => {
		const s = setupStore();
		s.post({
			id: "later",
			timestamp: 20,
			memo: "hosting",
			postings: [
				{ accountId: "exp", side: "debit", amount: 300 },
				{ accountId: "cash", side: "credit", amount: 300 },
			],
		});
		s.post({
			id: "earlier",
			timestamp: 10,
			memo: "seed",
			postings: [
				{ accountId: "cash", side: "debit", amount: 1000 },
				{ accountId: "eq", side: "credit", amount: 1000 },
			],
		});
		const st = accountStatement(s, "cash");
		expect(st.map((r) => r.entryId)).toEqual(["earlier", "later"]);
		expect(st.map((r) => r.runningBalance)).toEqual([1000, 700]);
	});

	test("exportTrialBalanceCsv sorts accounts by id", () => {
		const s = setupStore();
		s.post({
			id: "e1",
			timestamp: 1,
			postings: [
				{ accountId: "cash", side: "debit", amount: 100 },
				{ accountId: "rev", side: "credit", amount: 100 },
			],
		});
		const lines = exportTrialBalanceCsv(s).trim().split("\\n");
		expect(lines[0]).toBe("accountId,name,type,debitTotal,creditTotal,netBalance");
		expect(lines[1]?.startsWith("ar,")).toBe(true);
		expect(lines.some((l) => l === "cash,Cash,asset,100,0,100")).toBe(true);
	});

	test("validateBatch and postBatchAtomic stay atomic on failure", () => {
		const s = setupStore();
		const issues = validateBatch(s, [
			{
				id: "ok1",
				timestamp: 1,
				postings: [
					{ accountId: "cash", side: "debit", amount: 100 },
					{ accountId: "rev", side: "credit", amount: 100 },
				],
			},
			{
				id: "ok1",
				timestamp: 2,
				postings: [
					{ accountId: "cash", side: "debit", amount: 50 },
					{ accountId: "rev", side: "credit", amount: 50 },
				],
			},
		]);
		expect(issues.length).toBeGreaterThanOrEqual(1);
		expect(() =>
			postBatchAtomic(s, [
				{
					id: "ok1",
					timestamp: 1,
					postings: [
						{ accountId: "cash", side: "debit", amount: 100 },
						{ accountId: "rev", side: "credit", amount: 100 },
					],
				},
				{
					id: "bad",
					timestamp: 2,
					postings: [
						{ accountId: "cash", side: "debit", amount: 100 },
						{ accountId: "rev", side: "credit", amount: 90 },
					],
				},
			]),
		).toThrow(LedgerError);
		expect(s.listEntries()).toHaveLength(0);
	});

	test("reconcileBank matches, finds missing, and detects mismatches", () => {
		const s = setupStore();
		s.post({
			id: "tx-match",
			timestamp: 1,
			postings: [
				{ accountId: "cash", side: "debit", amount: 1000 },
				{ accountId: "rev", side: "credit", amount: 1000 },
			],
		});
		s.post({
			id: "tx-diff",
			timestamp: 2,
			postings: [
				{ accountId: "exp", side: "debit", amount: 400 },
				{ accountId: "cash", side: "credit", amount: 400 },
			],
		});
		s.post({
			id: "tx-ledger-only",
			timestamp: 3,
			postings: [
				{ accountId: "cash", side: "debit", amount: 200 },
				{ accountId: "rev", side: "credit", amount: 200 },
			],
		});
		const res = reconcileBank(s, "cash", [
			{ ref: "tx-match", accountId: "cash", delta: 1000 },
			{ ref: "tx-diff", accountId: "cash", delta: -450 },
			{ ref: "tx-bank-only", accountId: "cash", delta: 75 },
		]);
		expect(res.matched).toEqual(["tx-match"]);
		expect(res.missingInLedger.map((l) => l.ref)).toEqual(["tx-bank-only"]);
		expect(res.missingInBank.map((e) => e.id)).toEqual(["tx-ledger-only"]);
		expect(res.mismatchedAmounts).toEqual([
			{ id: "tx-diff", bankDelta: -450, ledgerDelta: -400 },
		]);
	});
});
`;

export const miniLedgerTask: EvalTask = {
	id: "mini-ledger",
	title: "Double-Entry Accounting Ledger",
	specMarkdown: SPEC,
	contractFile: "src/types.ts",
	indexFile: "src/index.ts",
	seedFiles: {
		"package.json": BASE_PACKAGE_JSON,
		"tsconfig.json": BASE_TSCONFIG,
		"SPEC.md": SPEC,
	},
	slices: [
		{
			id: "ledger",
			title: "Implement src/ledger.ts",
			ownedFile: "src/ledger.ts",
			instructions:
				"Implement `isDebitNormal` and `LedgerStore` in `src/ledger.ts` importing shared types and `LedgerError` from `./types.ts`. Ensure strict double-entry validation, defensive copies, void reversals, and timestamp-bounded balances.",
		},
		{
			id: "reconcile",
			title: "Implement src/reconcile.ts",
			ownedFile: "src/reconcile.ts",
			instructions:
				"Implement `validateBatch`, `postBatchAtomic`, and `reconcileBank` in `src/reconcile.ts` importing types from `./types.ts` and `LedgerStore`/`isDebitNormal` from `./ledger.ts` (note: do not edit `src/ledger.ts` — import against its contracted API!).",
		},
		{
			id: "reports",
			title: "Implement src/reports.ts",
			ownedFile: "src/reports.ts",
			instructions:
				"Implement `trialBalance`, `incomeStatement`, `accountStatement`, and `exportTrialBalanceCsv` in `src/reports.ts` importing types from `./types.ts` and `LedgerStore`/`isDebitNormal` from `./ledger.ts` (do not edit `src/ledger.ts`).",
		},
	],
	gradeTestCode: GRADE_TESTS,
};
