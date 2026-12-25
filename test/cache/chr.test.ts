/**
 * Prompt-cache hit rate of context folding, measured against a SIMULATED Anthropic endpoint
 * (`anthropic-simulator.ts`): the real session runtime, pi-ai's real Anthropic adapter, real HTTP and SSE,
 * billed by Anthropic's documented cache rules. See docs/cache-hit-rate.md for the method and its limits.
 */
import { rm } from "node:fs/promises";
import { afterAll, describe, expect, it } from "vitest";
import { FOLD_ENTRY_TYPE, foldableSteps, planFold } from "../../src/fold/index.ts";
import type { SessionManager } from "../../src/session/index.ts";
import {
	type FoldCall,
	foldCall,
	foldedId,
	investigationFiles,
	investigator,
	type Policy,
	parseStatus,
	readCall,
	reportedRewrite,
	type Status,
	statusCall,
	summaryOf,
	unfoldCall,
} from "./agent.ts";
import type { BilledRequest } from "./anthropic-simulator.ts";
import {
	billedRewriteThrough,
	blocksThrough,
	costOf,
	formatRow,
	frameTokens,
	promptTokens,
	summaryIndex,
	type Totals,
	tokensThrough,
	totals,
} from "./metrics.ts";
import { simulatedSession } from "./session.ts";

const TASK = "Read every module file, one per step, and report whether all records are ok.";
const TTL_MS = 5 * 60_000;
const TIMEOUT = 120_000;

/**
 * Tolerance between what the fold tool reports as re-sent without the cache and what the simulation bills:
 * one token per re-sent block (the tool rounds per message, the simulation per block) plus 40 tokens, which
 * covers the first user prompt in front of a first fold (its cache entry expired long before; see the report).
 */
function tolerance(blocks: number): number {
	return blocks + 40;
}

interface Run {
	requests: BilledRequest[];
	foldCalls: FoldCall[];
	readRequests: number[];
	session: SessionManager;
	totals: Totals;
}

interface RunOptions {
	files: number;
	folding: boolean;
	automaticFolding?: boolean;
	packOutputs?: boolean;
	policy?: Policy;
	turnEnds?: readonly number[];
	/** Runs between two turns, before the user's "continue"; gets the simulated clock and the journal. */
	between?: (context: {
		advance: (ms: number) => void;
		session: SessionManager;
		foldCalls: FoldCall[];
	}) => Promise<void>;
}

async function investigate(options: RunOptions): Promise<Run> {
	const agent = investigator({ files: options.files, turnEnds: options.turnEnds, policy: options.policy });
	const { runtime, session, simulator } = await simulatedSession({
		script: (request) => agent.script(request, session),
		folding: options.folding,
		automaticFolding: options.automaticFolding,
		experimental: { packOutputs: options.packOutputs ?? false },
		files: investigationFiles(options.files),
	});
	await runtime.prompt(TASK);
	for (let turn = 0; turn < 40; turn++) {
		const last = runtime.messages.findLast((message) => message.role === "assistant");
		if (last?.role === "assistant" && last.stopReason === "error") throw new Error(last.errorMessage);
		if (
			last?.role === "assistant" &&
			last.content.some((block) => block.type === "text" && block.text.startsWith("All "))
		)
			break;
		await options.between?.({ advance: simulator.advance, session, foldCalls: agent.state.foldCalls });
		await runtime.prompt("continue");
	}
	expect(simulator.errors).toEqual([]);
	expect(agent.state.reads).toBe(options.files);
	return {
		requests: simulator.requests,
		foldCalls: agent.state.foldCalls,
		readRequests: agent.state.readRequests,
		session,
		totals: totals(simulator.requests),
	};
}

function request(run: Run, index: number): BilledRequest {
	const found = run.requests[index];
	if (!found) throw new Error(`no request ${index}`);
	return found;
}

/** Accepted plain or extending folds, in order, with the request right after each. */
function acceptedFolds(run: Run) {
	return run.foldCalls
		.filter((call) => call.input.action === "fold" && call.result && !call.result.isError)
		.map((call) => {
			const text = call.result?.text ?? "";
			return { call, foldId: foldedId(text), text, post: request(run, call.request + 1) };
		});
}

/** Requests whose cache read covers less than the whole previous request: the expected misses. */
function rewrites(run: Run): number[] {
	return run.requests
		.slice(1)
		.filter((current) => current.usage.cache_read_input_tokens !== promptTokens(request(run, current.index - 1)))
		.map((current) => current.index);
}

/** Cumulative cost of a run up to and including the request that issued read `n`, per read. */
function costByRead(run: Run): number[] {
	return run.readRequests.map((last) =>
		run.requests.slice(0, last + 1).reduce((sum, billed) => sum + costOf(billed), 0),
	);
}

/**
 * Reads after a fold call until the folding run's cumulative cost is back at or below the baseline's at the same
 * read: the fold's payback, counting the fold call's own request. Undefined when it never pays back.
 */
function paybackReads(run: Run, plain: Run, foldRequest: number): number | undefined {
	const folding = costByRead(run);
	const baseline = costByRead(plain);
	const firstAfter = run.readRequests.findIndex((index) => index > foldRequest);
	if (firstAfter < 0) return undefined;
	const paid = folding.findIndex((cost, read) => read >= firstAfter && cost <= (baseline[read] ?? 0));
	return paid < 0 ? undefined : paid - firstAfter + 1;
}

const rows: string[] = [];
afterAll(() => {
	if (rows.length === 0) return;
	const header =
		"scenario | requests | cache read | cache write | uncached | hit rate | cost (input-token eq.) | cost change";
	console.log(
		["SIMULATED prompt-cache bill", header, "--- | ---: | ---: | ---: | ---: | ---: | ---: | ---:", ...rows].join("\n"),
	);
});

/** Replays the old explicit reminder policy for B, C and E. */
const legacyFoldOnReminder: Policy = (turn, state, session) => {
	if (!turn.reminder || !turn.foldTool) return undefined;
	const end = foldableSteps(session.getBranch()).at(-1);
	return end ? foldCall(turn.reminder.from, end.id) : undefined;
};

/** A command (the simulated shell runs JavaScript) that prints the lines of module 5 from a saved transcript. */
function excerpt(path: string): string {
	return `console.log(require("fs").readFileSync(${JSON.stringify(path)},"utf8").split("\\n").filter((l) => l.startsWith("module 5 ")).join("\\n"))`;
}

function defaultFold(summary: string) {
	return { name: "context_fold", input: { action: "fold", summary } };
}

function expectFrameReadOnEveryRequest(run: Run) {
	// The system prompt and the tool declarations are read from cache on every request after the first.
	for (const current of run.requests.slice(1)) {
		expect({
			request: current.index,
			frameRead: current.usage.cache_read_input_tokens >= frameTokens(current),
		}).toEqual({
			request: current.index,
			frameRead: true,
		});
	}
}

/**
 * On the request right after a legal fold: the cache read reaches the fold's start (the pinned summary of the
 * previous fold) or, for the first fold, at least the tools and system prompt, the only part of the session
 * start still cached; only the replacement and the tail are written.
 */
function expectPrefixReadAfterFold(post: BilledRequest, foldId: string, first: boolean) {
	const start = summaryIndex(post, foldId);
	const before = tokensThrough(post, start - 1);
	const read = post.usage.cache_read_input_tokens;
	if (first) {
		expect(read).toBeGreaterThanOrEqual(frameTokens(post));
		expect(read).toBeLessThanOrEqual(before);
		const uncachedStart = post.blocks.slice(0, start).filter((block) => block.cumulative > read);
		expect(uncachedStart.every((block) => block.source === "user" && block.block.type === "text")).toBe(true);
	} else {
		expect(read).toBe(before);
	}
	expect(post.usage.cache_creation_input_tokens + post.usage.input_tokens).toBe(promptTokens(post) - read);
}

describe("SIMULATED Anthropic prompt cache: context folding", () => {
	const baselines = new Map<string, Promise<Run>>();
	/** Scenario A, the pi behaviour without folding, for the same script. */
	const baseline = (key: string, options: Omit<RunOptions, "folding" | "policy">) => {
		let run = baselines.get(key);
		if (!run) {
			run = investigate({ ...options, folding: false });
			baselines.set(key, run);
		}
		return run;
	};

	it(
		"A: without folding every request after the first reads the whole previous request from cache",
		async () => {
			const run = await baseline("34", { files: 34 });
			expectFrameReadOnEveryRequest(run);
			expect(rewrites(run)).toEqual([]);
			expect(run.foldCalls).toEqual([]);
			rows.push(formatRow("A (34 reads, no folding)", run.totals));
		},
		TIMEOUT,
	);

	it(
		"B: one fold at the reminder reads the session start from cache, recovers at once and costs less than A",
		async () => {
			const [run, plain] = await Promise.all([
				investigate({ files: 34, folding: true, policy: legacyFoldOnReminder }),
				baseline("34", { files: 34 }),
			]);
			const folds = acceptedFolds(run);
			expect(folds).toHaveLength(1);
			const [fold] = folds;
			if (!fold) throw new Error("no fold");
			expectFrameReadOnEveryRequest(run);
			expectPrefixReadAfterFold(fold.post, fold.foldId, true);
			const [readId] = request(run, fold.call.request - 1).toolUseIds;
			const rewritten = fold.post.blocks.slice(summaryIndex(fold.post, fold.foldId));
			expect(rewritten.some(({ block }) => block.type === "tool_result" && block.tool_use_id === readId)).toBe(true);
			// Steady state again on the very next request: only the post-fold request misses.
			expect(rewrites(run)).toEqual([fold.post.index]);
			expect(run.totals.cost).toBeLessThan(plain.totals.cost);
			// A fold up to the newest finished step pays back within three reads, as the tool's guidance says.
			const payback = paybackReads(run, plain, fold.call.request);
			expect(payback).toBeLessThanOrEqual(3);
			const around = run.requests.slice(fold.call.request - 1, fold.post.index + 3).map(({ index, usage }) => ({
				index,
				read: usage.cache_read_input_tokens,
				write: usage.cache_creation_input_tokens,
				input: usage.input_tokens,
			}));
			console.log(`SIMULATED B: fold call in request ${fold.call.request}; around it: ${JSON.stringify(around)}`);
			console.log(
				`SIMULATED B: fold after read ${run.readRequests.findIndex((index) => index > fold.call.request)}, payback after ${payback} read(s)`,
			);
			rows.push(formatRow("B (34 reads, 1 fold)", run.totals, plain.totals));
		},
		TIMEOUT,
	);

	it(
		"C: consecutive folds each read everything up to the previous summary and together cost less than A",
		async () => {
			const [run, plain] = await Promise.all([
				investigate({ files: 80, folding: true, policy: legacyFoldOnReminder }),
				baseline("80", { files: 80 }),
			]);
			const folds = acceptedFolds(run);
			expect(folds.length).toBeGreaterThanOrEqual(3);
			expectFrameReadOnEveryRequest(run);
			for (const [index, fold] of folds.entries()) expectPrefixReadAfterFold(fold.post, fold.foldId, index === 0);
			expect(rewrites(run)).toEqual(folds.map((fold) => fold.post.index));
			expect(run.totals.cost).toBeLessThan(plain.totals.cost);
			rows.push(formatRow("A (80 reads, no folding)", plain.totals));
			rows.push(formatRow(`C (80 reads, ${folds.length} folds)`, run.totals, plain.totals));
		},
		TIMEOUT,
	);

	it(
		"D: after a pause longer than the TTL everything is written again with or without folding, and a fold then still pays",
		async () => {
			const pause = {
				files: 34,
				turnEnds: [22],
				between: async ({ advance }: { advance: (ms: number) => void }) => advance(TTL_MS + 60_000),
			};
			let status: Status | undefined;
			const foldOnReturn: Policy = (turn, state) => {
				if (turn.prompt === "continue" && turn.foldTool) return statusCall();
				if (state.lastCall?.action === "status" && turn.result) {
					status = parseStatus(turn.result.text);
					const last = status.steps.at(-1);
					if (last) return foldCall(status.nextStart, last.id);
				}
				return undefined;
			};
			const [run, plain] = await Promise.all([
				investigate({ ...pause, folding: true, policy: foldOnReturn }),
				baseline("34-pause", pause),
			]);
			for (const current of [run, plain]) {
				const cold = current.requests.find(
					(billed, index) => index > 0 && billed.at - request(current, index - 1).at > TTL_MS,
				);
				if (!cold) throw new Error("no request after the pause");
				// Every entry expired: nothing is read, not even the tools and the system prompt.
				expect(cold.usage.cache_read_input_tokens).toBe(0);
				expect(cold.usage.cache_creation_input_tokens).toBe(promptTokens(cold));
			}
			const folds = acceptedFolds(run);
			expect(folds).toHaveLength(1);
			const [fold] = folds;
			if (!fold) throw new Error("no fold");
			expectPrefixReadAfterFold(fold.post, fold.foldId, true);
			expect(run.totals.cost).toBeLessThan(plain.totals.cost);
			rows.push(formatRow("A (34 reads, 6 min pause)", plain.totals));
			rows.push(formatRow("D (34 reads, pause, fold on return)", run.totals, plain.totals));
		},
		TIMEOUT,
	);

	/**
	 * Folds at the first reminder, extends that fold six reads later (status, then a fold from the fold to the
	 * newest finished step), and unfolds the extension `unfoldAfter` reads after that.
	 */
	async function extendThenUnfold(files: number, unfoldAfter: number) {
		let first: string | undefined;
		let extended: string | undefined;
		let foldedAt = 0;
		const policy: Policy = (turn, state, session) => {
			if (state.lastCall?.action === "fold" && turn.result && !turn.result.isError) {
				const id = foldedId(turn.result.text);
				if (first === undefined) first = id;
				else extended ??= id;
				foldedAt = state.reads;
			}
			const afterRead = state.lastCall?.name === "read";
			if (state.lastCall?.action === "status" && turn.result && first) {
				const status = parseStatus(turn.result.text);
				const last = status.steps.at(-1);
				if (status.extendFold === first && last) return foldCall(first, last.id);
			}
			if (first && !extended && afterRead && state.reads === foldedAt + 6) return statusCall();
			if (extended && afterRead && state.reads === foldedAt + unfoldAfter) return unfoldCall(extended);
			return first ? undefined : legacyFoldOnReminder(turn, state, session);
		};
		const run = await investigate({ files, folding: true, policy });
		const extension = acceptedFolds(run).find((fold) => fold.foldId === extended);
		const unfold = run.foldCalls.find((call) => call.input.action === "unfold");
		if (!extension || !unfold?.result || !first) throw new Error("the scenario did not extend and unfold");
		expect(extension.text).toContain(`This extends fold ${first}`);
		expect(unfold.result.isError).toBe(false);
		expectFrameReadOnEveryRequest(run);

		const extensionId = request(run, extension.call.request).toolUseIds[0] ?? "";
		const unfoldPost = request(run, unfold.request + 1);
		const unfoldId = request(run, unfold.request).toolUseIds[0] ?? "";
		// The unfold restores the covered first fold, whose summary is in the context again.
		summaryIndex(unfoldPost, first);
		return {
			run,
			extension: {
				reported: reportedRewrite(extension.text),
				billed: billedRewriteThrough(extension.post, extensionId, summaryIndex(extension.post, extension.foldId)),
				blocks: blocksThrough(extension.post, extensionId),
			},
			unfold: {
				reported: reportedRewrite(unfold.result.text),
				billed: billedRewriteThrough(unfoldPost, unfoldId),
				blocks: blocksThrough(unfoldPost, unfoldId),
				minutesAfterExtension: (unfoldPost.at - extension.post.at) / 60_000,
			},
		};
	}

	it(
		"E: an extension, and an unfold after the cache lifetime, re-send what their tool messages say",
		async () => {
			const [{ run, extension, unfold }, plain] = await Promise.all([
				extendThenUnfold(48, 16),
				baseline("48", { files: 48 }),
			]);
			expect(unfold.minutesAfterExtension).toBeGreaterThan(TTL_MS / 60_000);
			expect(Math.abs(extension.billed - extension.reported)).toBeLessThanOrEqual(tolerance(extension.blocks));
			expect(Math.abs(unfold.billed - unfold.reported)).toBeLessThanOrEqual(tolerance(unfold.blocks));
			console.log(`SIMULATED E: extension ${JSON.stringify(extension)}; unfold ${JSON.stringify(unfold)}`);
			rows.push(formatRow("A (48 reads, no folding)", plain.totals));
			rows.push(formatRow("E (48 reads, fold, extend, unfold 6 min later)", run.totals, plain.totals));
		},
		TIMEOUT,
	);

	it(
		"E: an unfold minutes after the fold re-sends less than its message's upper bound, because the old prefix is still cached",
		async () => {
			const [{ run, unfold }, plain] = await Promise.all([extendThenUnfold(40, 3), baseline("40", { files: 40 })]);
			expect(unfold.minutesAfterExtension).toBeLessThan(TTL_MS / 60_000);
			expect(unfold.billed).toBeLessThan(unfold.reported / 2);
			console.log(`SIMULATED E warm: unfold ${JSON.stringify(unfold)}`);
			rows.push(formatRow("A (40 reads, no folding)", plain.totals));
			rows.push(formatRow("E (40 reads, fold, extend, unfold 1 min later)", run.totals, plain.totals));
		},
		TIMEOUT,
	);

	it(
		"H: recovering a fold to a file preserves the whole previous prompt prefix while unfolding rewrites it",
		async () => {
			async function recover(action: "restore_to_file" | "unfold") {
				let id: string | undefined;
				let foldedAt = 0;
				const run = await investigate({
					files: 42,
					folding: true,
					policy: (turn, state) => {
						if (state.lastCall?.action === "fold" && turn.result && !turn.result.isError) {
							id = foldedId(turn.result.text);
							foldedAt = state.reads;
						}
						if (!id && turn.reminder)
							return { toolCalls: [defaultFold(summaryOf(turn.reminder.from, turn.reminder.to))] };
						if (id && state.lastCall?.name === "read" && state.reads === foldedAt + 16)
							return { toolCalls: [{ name: "context_fold", input: { action, fold_id: id } }] };
						return undefined;
					},
				});
				const call = run.foldCalls.find((call) => call.input.action === action);
				if (!id || !call?.result) throw new Error("Missing recovery exchange");
				expect(call.result.isError).toBe(false);
				const before = request(run, call.request);
				const after = request(run, call.request + 1);
				return { run, before, after, id, result: call.result.text };
			}

			const saved = await recover("restore_to_file");
			const path = saved.result.match(/^Saved the transcript of fold \S+ to (.+)\. Use read or grep/)?.[1];
			if (!path) throw new Error(saved.result);
			try {
				const live = await recover("unfold");
				const normalized = ({ blocks }: BilledRequest) =>
					blocks.map(({ block, source, messageIndex }) => {
						const { cache_control, ...content } = block;
						return { source, messageIndex, content };
					});
				const prefix = normalized(saved.before);
				const withExchange = normalized(saved.after);
				expect(JSON.stringify(withExchange.slice(0, prefix.length))).toBe(JSON.stringify(prefix));
				expect(withExchange.slice(prefix.length).map(({ content }) => content.type)).toEqual([
					"tool_use",
					"tool_result",
				]);
				expect(saved.after.usage.cache_read_input_tokens).toBe(promptTokens(saved.before));
				expect(saved.after.readEnd).toBe(prefix.length - 1);
				expect(summaryIndex(saved.after, saved.id)).toBe(summaryIndex(saved.before, saved.id));
				const summary = summaryIndex(live.before, live.id);
				expect(normalized(live.after).slice(0, summary)).toEqual(normalized(live.before).slice(0, summary));
				expect(live.after.usage.cache_read_input_tokens).toBeLessThan(promptTokens(live.before));
				expect(
					live.after.blocks.some(({ block }) => String(block.text).startsWith(`[Folded context ${live.id}:`)),
				).toBe(false);
				expect(live.run.totals.requests).toBe(saved.run.totals.requests);
				expect(saved.run.totals.cost).toBeLessThan(live.run.totals.cost);
				console.log(
					`SIMULATED H: file ${JSON.stringify(saved.after.usage)}; unfold ${JSON.stringify(live.after.usage)}`,
				);
				rows.push(formatRow("H (42 reads, fold, unfold after 16 reads)", live.run.totals));
				rows.push(formatRow("H (42 reads, fold, restore to file after 16 reads)", saved.run.totals, live.run.totals));
			} finally {
				await rm(path, { force: true });
			}
		},
		TIMEOUT,
	);

	it(
		"I: a model that ignores every reminder costs less with automatic folds",
		async () => {
			const [automatic, ignored, plain] = await Promise.all([
				investigate({ files: 80, folding: true }),
				investigate({ files: 80, folding: true, automaticFolding: false }),
				baseline("80", { files: 80 }),
			]);
			const folds = automatic.session
				.getEntries()
				.filter((entry) => entry.type === "custom" && entry.customType === FOLD_ENTRY_TYPE);
			expect(folds.length).toBeGreaterThan(0);
			expect(automatic.foldCalls).toEqual([]);
			expect(automatic.totals.requests).toBe(plain.totals.requests);
			expect(rewrites(automatic)).toHaveLength(folds.length);
			expect(automatic.totals.cost).toBeLessThan(ignored.totals.cost);
			const largest = (run: Run) => Math.max(...run.requests.map(promptTokens));
			console.log(
				`SIMULATED I: ${folds.length} automatic fold(s); largest request ${largest(automatic)}, without ${largest(ignored)}`,
			);
			rows.push(formatRow("I (80 reads, reminders ignored, automatic folding off)", ignored.totals, plain.totals));
			rows.push(formatRow("I (80 reads, reminders ignored, automatic folding on)", automatic.totals, plain.totals));
		},
		TIMEOUT,
	);

	it(
		"K: packing large results costs less than no folding and keeps the context small",
		async () => {
			const [packed, plain] = await Promise.all([
				investigate({ files: 80, folding: true, packOutputs: true }),
				baseline("80", { files: 80 }),
			]);
			const edits = packed.session.getEntries().filter((entry) => entry.type === "context_edit");
			expect(edits.length).toBeGreaterThan(70);
			expect(packed.totals.requests).toBe(plain.totals.requests);
			expect(packed.totals.cost).toBeLessThan(plain.totals.cost / 2);
			const largest = (run: Run) => Math.max(...run.requests.map(promptTokens));
			console.log(
				`SIMULATED K: ${edits.length} packed; ${rewrites(packed).length} rewrites; largest request ${largest(packed)}, without ${largest(plain)}`,
			);
			rows.push(formatRow("K (80 reads, large results packed)", packed.totals, plain.totals));
		},
		TIMEOUT,
	);

	it(
		"J: reading one folded result by its id takes one request less than going through the saved transcript",
		async () => {
			const paths: string[] = [];
			const lookUp = (direct: boolean) => {
				let foldedAt = 0;
				let looked = false;
				return investigate({
					files: 42,
					folding: true,
					policy: (turn, state, session) => {
						if (!foldedAt && turn.reminder) {
							foldedAt = state.reads;
							return { toolCalls: [defaultFold(summaryOf(turn.reminder.from, turn.reminder.to))] };
						}
						const path = turn.result?.text.match(/^Saved the transcript of fold \S+ to (.+)\. Use read or grep/)?.[1];
						if (path) {
							paths.push(path);
							return { toolCalls: [{ name: "bash", input: { command: excerpt(path) } }] };
						}
						if (looked || !foldedAt || state.reads !== foldedAt + 16) return undefined;
						looked = true;
						const fold = session.getEntries().find((e) => e.type === "custom" && e.customType === FOLD_ENTRY_TYPE);
						const listed = JSON.stringify(fold).match(/- (\S+) read module-05\.txt/)?.[1];
						const input = direct
							? { action: "read", entry_id: listed }
							: { action: "restore_to_file", fold_id: fold?.id };
						return { toolCalls: [{ name: "context_fold", input }] };
					},
				});
			};
			try {
				const [direct, saved] = await Promise.all([lookUp(true), lookUp(false)]);
				expect(direct.foldCalls.at(-1)?.result).toMatchObject({
					isError: false,
					text: expect.stringContaining("module 5 record 0000"),
				});
				expect(JSON.stringify(saved.requests.at(-1)?.body)).toContain("module 5 record 0000");
				expect(direct.totals.requests).toBe(saved.totals.requests - 1);
				expect(direct.totals.cost).toBeLessThan(saved.totals.cost);
				rows.push(formatRow("J (42 reads, one result through the transcript)", saved.totals));
				rows.push(formatRow("J (42 reads, the same result by its id)", direct.totals, saved.totals));
			} finally {
				for (const path of paths) await rm(path, { force: true });
			}
		},
		TIMEOUT,
	);

	let reminderRun: Promise<Run> | undefined;
	function foldAtReminder(combined: boolean): Promise<Run> {
		return investigate({
			files: 34,
			folding: true,
			policy: (turn, state) => {
				if (!turn.reminder || !turn.foldTool) return undefined;
				const fold = defaultFold(summaryOf(turn.reminder.from, turn.reminder.to));
				if (!combined) return { toolCalls: [fold] };
				const read = readCall(state.reads);
				return { ...read, toolCalls: [fold, ...(read.toolCalls ?? [])] };
			},
		});
	}

	it(
		"G1: a summary-only fold at the reminder succeeds and rewrites only the summary and fold step",
		async () => {
			reminderRun ??= foldAtReminder(false);
			const [run, plain] = await Promise.all([reminderRun, baseline("34", { files: 34 })]);
			expect(run.foldCalls).toHaveLength(1);
			const [fold] = acceptedFolds(run);
			if (!fold) throw new Error("no accepted fold");
			expect(fold.call.input).toEqual({ action: "fold", summary: expect.any(String) });
			expectPrefixReadAfterFold(fold.post, fold.foldId, true);
			const rewritten = fold.post.blocks.slice(summaryIndex(fold.post, fold.foldId));
			const [callId] = request(run, fold.call.request).toolUseIds;
			expect(rewritten.map(({ block }) => block.type)).toEqual(["text", "tool_use", "tool_result"]);
			expect(rewritten[1]?.block).toMatchObject({ id: callId, name: "context_fold" });
			expect(rewritten[2]?.block).toMatchObject({ tool_use_id: callId });
			expect(run.totals.requests).toBe(plain.totals.requests + 1);
			expect(run.totals.cost).toBeLessThan(plain.totals.cost);
			console.log(`SIMULATED G1: post-fold write ${fold.post.usage.cache_creation_input_tokens} tokens`);
			rows.push(formatRow("G1 (34 reads, 1 default fold at reminder)", run.totals, plain.totals));
		},
		TIMEOUT,
	);

	it(
		"G2: five early summary-only folds pass or fail the unchanged guard and each costs a request",
		async () => {
			const attemptAt = [0, 0, 1, 2, 3];
			const [run, plain] = await Promise.all([
				investigate({
					files: 12,
					folding: true,
					policy: (turn, state) => {
						if (state.reads !== attemptAt[0]) return undefined;
						attemptAt.shift();
						return { toolCalls: [defaultFold("Read the modules in order. Each record checked so far is ok.")] };
					},
				}),
				baseline("12", { files: 12 }),
			]);
			expect(run.foldCalls.map((call) => call.result?.isError)).toEqual([true, true, false, false, false]);
			expect(run.foldCalls[0]?.result?.text).toMatch(/no finished steps to fold yet.*until a context reminder arrives/);
			expect(run.foldCalls[1]?.result?.text).toMatch(/would not shrink the context.*until a context reminder arrives/);
			expect(acceptedFolds(run)).toHaveLength(3);
			expect(run.totals.requests).toBe(plain.totals.requests + 5);
			rows.push(formatRow("G2 (12 reads, 5 early default fold attempts)", run.totals, plain.totals));
		},
		TIMEOUT,
	);

	it(
		"G3: a fold sent with the next read takes effect and adds no request",
		async () => {
			reminderRun ??= foldAtReminder(false);
			const [run, separate, plain] = await Promise.all([
				foldAtReminder(true),
				reminderRun,
				baseline("34", { files: 34 }),
			]);
			expect(run.foldCalls).toHaveLength(1);
			const [fold] = acceptedFolds(run);
			if (!fold) throw new Error("no accepted fold");
			expect(run.readRequests).toContain(fold.call.request);
			expect(run.totals.requests).toBe(plain.totals.requests);
			expect(run.totals.requests).toBe(separate.totals.requests - 1);
			const [foldId, readId] = request(run, fold.call.request).toolUseIds;
			expect(fold.post.blocks.slice(summaryIndex(fold.post, fold.foldId) + 1).map(({ block }) => block)).toEqual([
				expect.objectContaining({ type: "text" }),
				expect.objectContaining({ type: "tool_use", id: foldId, name: "context_fold" }),
				expect.objectContaining({ type: "tool_use", id: readId, name: "read" }),
				expect.objectContaining({ type: "tool_result", tool_use_id: foldId }),
				expect.objectContaining({ type: "tool_result", tool_use_id: readId }),
			]);
			expect(run.totals.cost).toBeLessThan(separate.totals.cost);
			rows.push(formatRow("G3 (34 reads, default fold batched with read; vs G1)", run.totals, separate.totals));
		},
		TIMEOUT,
	);

	describe("F: the folds the guard refuses", () => {
		/** A fold call the guard refused because of the tail it would leave behind. */
		function isRefusedOverTail(call: FoldCall): boolean {
			return call.input.action === "fold" && call.result?.isError === true && call.result.text.includes("leaves about");
		}

		/** Appends a fold record the tool refused, as if there were no guard: the counterfactual. */
		async function forceFold(session: SessionManager, from: string, to: string, status: Status) {
			const branch = session.getBranch();
			let end = branch.findIndex((entry) => entry.id === to);
			const isResult = (index: number) => {
				const entry = branch[index];
				return entry?.type === "message" && entry.message.role === "toolResult";
			};
			while (isResult(end + 1)) end++;
			const lastEntry = branch[end];
			if (!lastEntry) throw new Error(`no step ${to}`);
			const ids = status.steps.map((step) => step.id);
			const included = status.steps.slice(ids.indexOf(from), ids.indexOf(to) + 1);
			await session.appendCustomEntry(FOLD_ENTRY_TYPE, {
				firstEntryId: from,
				lastEntryId: lastEntry.id,
				summary: summaryOf(from, to),
				steps: included.length,
				foldedTokens: included.reduce((sum, step) => sum + step.tokens, 0),
			});
		}

		/** Per refused fold: the request after the forced record, the tool's reported tail and the billed rewrite. */
		function counterfactualBills(run: Run, refused: FoldCall[]) {
			return refused.map((call) => {
				const text = call.result?.text ?? "";
				const callId = request(run, call.request).toolUseIds[0] ?? "";
				const post = run.requests.find((billed) => billed.index > call.request + 1);
				if (!post) throw new Error("no request after the forced fold");
				const foldIndex = post.blocks.findIndex(
					({ block }) =>
						typeof block.text === "string" &&
						block.text.includes(summaryOf(String(call.input.from), String(call.input.to))),
				);
				return {
					reported: reportedRewrite(text),
					billed: billedRewriteThrough(post, callId, foldIndex),
					blocks: blocksThrough(post, callId),
				};
			});
		}

		it(
			"refuses many small folds early on, and forcing them costs what the guard says and more than not folding",
			async () => {
				const attemptAt = [4, 5, 6, 7, 8];
				const smallFolds = (forced: boolean): RunOptions => {
					const attempted = new Set<number>();
					const statuses = new Map<number, Status>();
					const policy: Policy = (turn, state) => {
						if (state.lastCall?.action === "fold" && turn.result) return { text: "The fold was refused; continuing." };
						if (state.lastCall?.action === "status" && turn.result) {
							const status = parseStatus(turn.result.text);
							const oldest = status.steps[0];
							if (!oldest) return undefined;
							statuses.set(state.foldCalls.length, status);
							return foldCall(oldest.id, oldest.id);
						}
						if (attemptAt.includes(state.reads) && !attempted.has(state.reads) && turn.foldTool) {
							attempted.add(state.reads);
							return statusCall();
						}
						return undefined;
					};
					return {
						files: 12,
						folding: true,
						policy,
						between: async ({ session, foldCalls }) => {
							const call = foldCalls.at(-1);
							const status = statuses.get(foldCalls.length - 1);
							if (!forced || call?.input.action !== "fold" || !status) return;
							await forceFold(session, String(call.input.from), String(call.input.to), status);
						},
					};
				};
				const [guarded, forced, plain] = await Promise.all([
					investigate(smallFolds(false)),
					investigate(smallFolds(true)),
					baseline("12", { files: 12 }),
				]);
				const refused = guarded.foldCalls.filter((call) => call.input.action === "fold");
				expect(refused).toHaveLength(attemptAt.length);
				expect(guarded.totals.requests - plain.totals.requests).toBe(3 * refused.length);
				const refusalRequests = refused.map((call) => costOf(request(guarded, call.request + 1)));
				console.log(
					`SIMULATED F1: ${refused.length} attempts, ${guarded.totals.requests - plain.totals.requests} additional requests; ` +
						`mean extra input cost per attempt ${((guarded.totals.cost - plain.totals.cost) / refused.length).toFixed(1)}; ` +
						`post-refusal request costs ${JSON.stringify(refusalRequests.map((cost) => Math.round(cost)))}`,
				);
				for (const call of refused) {
					expect(call.result?.isError).toBe(true);
					expect(call.result?.text).toMatch(/is re-sent without the prompt cache/);
				}
				expect(
					guarded.session.getEntries().some((entry) => entry.type === "custom" && entry.customType === FOLD_ENTRY_TYPE),
				).toBe(false);

				// Forcing reaches the small status steps too, which the guard refuses as not shrinking the context
				// at all; only the refusals over a large tail report a re-sent count to compare.
				const bills = counterfactualBills(forced, forced.foldCalls.filter(isRefusedOverTail));
				expect(bills.length).toBeGreaterThanOrEqual(3);
				for (const bill of bills)
					expect(Math.abs(bill.billed - bill.reported)).toBeLessThanOrEqual(tolerance(bill.blocks));
				expect(forced.totals.cost).toBeGreaterThan(guarded.totals.cost);
				console.log(`SIMULATED F1 forced small folds, reported vs billed: ${JSON.stringify(bills)}`);
				rows.push(formatRow("A (12 reads, no folding)", plain.totals));
				rows.push(formatRow("F1 guarded (5 refused small folds)", guarded.totals, plain.totals));
				rows.push(formatRow("F1 forced (5 small folds, no guard)", forced.totals, plain.totals));
			},
			TIMEOUT,
		);

		it(
			"refuses a fold out of order and a short fold with a large tail; the default the refusal recommends pays, the old minimum barely",
			async () => {
				/** What the model does after the refusal: fold where the refusal says, at its minimum, or force the refused fold. */
				type Reaction = "newest" | "minimum" | "forced";
				const farBack = (reaction: Reaction): RunOptions => {
					let status: Status | undefined;
					let target: string | undefined;
					let done = false;
					const policy: Policy = (turn, state, session) => {
						if (done) return undefined;
						const [oldest, second, third] = status?.steps ?? [];
						if (turn.reminder && turn.foldTool && !status) return statusCall();
						if (state.lastCall?.action === "status" && turn.result) {
							status = parseStatus(turn.result.text);
							const [, start, , end] = status.steps;
							if (start && end) return foldCall(start.id, end.id);
						}
						if (
							state.lastCall?.action === "fold" &&
							turn.result?.text.startsWith("folds go in order") &&
							oldest &&
							third
						) {
							return foldCall(oldest.id, third.id);
						}
						if (state.lastCall?.action === "fold" && turn.result?.isError) {
							const branch = session.getBranch();
							const candidates = foldableSteps(branch);
							const call = state.foldCalls.at(-1);
							const summary = String(call?.input.summary);
							// Reproduce the old minimum as a counterfactual, without taking it from current guidance.
							target =
								reaction === "newest"
									? candidates.at(-1)?.id
									: candidates.find(({ id }) => planFold(branch, { from: oldest?.id, to: id, summary }).ok)?.id;
							return { text: "The fold was refused; continuing." };
						}
						if (turn.prompt === "continue" && oldest && second) {
							done = true;
							if (reaction !== "forced" && target) return foldCall(oldest.id, target);
						}
						return undefined;
					};
					return {
						files: 34,
						folding: true,
						policy,
						between: async ({ session, foldCalls }) => {
							const call = foldCalls.at(-1);
							if (reaction !== "forced" || !status || call?.input.action !== "fold") return;
							await forceFold(session, String(call.input.from), String(call.input.to), status);
						},
					};
				};
				const [newest, minimum, forced, plain] = await Promise.all([
					investigate(farBack("newest")),
					investigate(farBack("minimum")),
					investigate(farBack("forced")),
					baseline("34", { files: 34 }),
				]);
				const [outOfOrder, short] = newest.foldCalls.filter((call) => call.input.action === "fold");
				expect(outOfOrder?.result?.text).toMatch(/^folds go in order: start at /);
				expect(short?.result?.text).toMatch(/leaves about \d+ tokens after .* omitting "from" and "to"/);
				const paybacks: Record<string, number | undefined> = {};
				for (const [name, run] of Object.entries({ newest, minimum })) {
					const folds = acceptedFolds(run);
					expect(folds).toHaveLength(1);
					const [fold] = folds;
					if (!fold) throw new Error("no fold");
					expectPrefixReadAfterFold(fold.post, fold.foldId, true);
					paybacks[name] = paybackReads(run, plain, fold.call.request);
				}

				const bills = counterfactualBills(forced, forced.foldCalls.filter(isRefusedOverTail));
				expect(bills).toHaveLength(1);
				for (const bill of bills)
					expect(Math.abs(bill.billed - bill.reported)).toBeLessThanOrEqual(tolerance(bill.blocks));
				expect(newest.totals.cost).toBeLessThan(plain.totals.cost);
				expect(newest.totals.cost).toBeLessThan(minimum.totals.cost);
				expect(minimum.totals.cost).toBeLessThan(forced.totals.cost);
				// Both paybacks include the requests the two refused attempts took.
				expect(paybacks.newest).toBeDefined();
				expect(paybacks.newest ?? 0).toBeLessThan(paybacks.minimum ?? Number.POSITIVE_INFINITY);
				console.log(
					`SIMULATED F2 forced short fold, reported vs billed: ${JSON.stringify(bills)}; payback in reads: ${JSON.stringify(paybacks)}`,
				);
				rows.push(formatRow("F2 refused twice, then fold to newest step", newest.totals, plain.totals));
				rows.push(formatRow("F2 refused twice, then fold to minimum", minimum.totals, plain.totals));
				rows.push(formatRow("F2 forced short fold (no guard)", forced.totals, plain.totals));
			},
			TIMEOUT,
		);
	});
});
