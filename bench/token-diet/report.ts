import { readFile } from "node:fs/promises";

interface Row {
	label: string;
	task: string;
	replica: string;
	fixture: string;
	thinking: string[];
	measured: boolean;
	passed: boolean;
	tokens: number;
	cost: number;
	requests: number;
}
const [path, base, fork] = process.argv.slice(2);
if (!path || !base || !fork || base === fork) throw new Error("Expected RESULTS.jsonl BASE_LABEL FORK_LABEL");
const runs: Row[] = (await readFile(path, "utf8"))
	.trim()
	.split("\n")
	.filter(Boolean)
	.map((line) => JSON.parse(line));
const groups = new Map<string, Row[]>();
for (const row of runs.filter((r) => r.label === base || r.label === fork)) {
	const key = JSON.stringify([row.task, row.replica]);
	const group = groups.get(key) ?? [];
	group.push(row);
	groups.set(key, group);
}
if (!groups.size) throw new Error("No runs to compare");
const perTask = new Map<string, [Row[], Row[]]>();
for (const [key, rows] of groups) {
	const left = rows.find((r) => r.label === base),
		right = rows.find((r) => r.label === fork);
	if (
		rows.length !== 2 ||
		!left ||
		!right ||
		!left.measured ||
		!right.measured ||
		left.fixture !== right.fixture ||
		JSON.stringify(left.thinking) !== JSON.stringify(right.thinking)
	)
		throw new Error(`Unmatched, invalid or duplicate pair ${key}`);
	const pair = perTask.get(left.task) ?? [[], []];
	pair[0].push(left);
	pair[1].push(right);
	perTask.set(left.task, pair);
}
const all: [Row[], Row[]] = [[], []];
for (const pair of perTask.values()) {
	all[0].push(...pair[0]);
	all[1].push(...pair[1]);
}
function sum(rows: Row[], key: "tokens" | "cost" | "requests") {
	return rows.reduce((n, r) => n + r[key], 0);
}
function passes(rows: Row[]) {
	return rows.filter((r) => r.passed).length;
}
console.log(`Task | Build | Tokens | Input cost | Requests | Passed/runs\n--- | --- | ---: | ---: | ---: | ---:`);
for (const [task, pair] of [...perTask, ["Total", all] as const]) {
	for (const rows of pair)
		console.log(
			[
				task,
				rows[0]?.label,
				sum(rows, "tokens"),
				sum(rows, "cost").toFixed(1),
				sum(rows, "requests"),
				`${passes(rows)}/${rows.length}`,
			].join(" | "),
		);
}
const costRegressions = [...perTask].filter(([, p]) => sum(p[1], "cost") > sum(p[0], "cost")).map(([name]) => name);
const lost = [...perTask].filter(([, p]) => passes(p[0]) === p[0].length && passes(p[1]) === 0).map(([name]) => name);
console.log(
	JSON.stringify({
		savingPercent: 100 * (1 - sum(all[1], "tokens") / sum(all[0], "tokens")),
		costRegressions,
		lostTasks: lost,
		equalResults: passes(all[1]) >= passes(all[0]) && !lost.length,
	}),
);
