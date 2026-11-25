import type { ModelRuntime } from "../models/index.ts";
import type { OutputWriter } from "../modes/output.ts";

function compactCount(value: number): string {
	return new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 }).format(value);
}

export async function listModels(
	models: ModelRuntime,
	search: string | true,
	output: OutputWriter,
	signal?: AbortSignal,
): Promise<void> {
	const terms = search === true ? [] : search.toLowerCase().split(/\s+/).filter(Boolean);
	const rows = (await models.getAvailable(undefined, { signal }))
		.filter(({ provider, id, name }) => terms.every((term) => `${provider}/${id} ${name}`.toLowerCase().includes(term)))
		.sort((a, b) => a.provider.localeCompare(b.provider) || a.id.localeCompare(b.id))
		.map((model) => [
			model.provider,
			model.id,
			compactCount(model.contextWindow),
			compactCount(model.maxTokens),
			model.reasoning ? "yes" : "no",
			model.input.includes("image") ? "yes" : "no",
		]);
	const table = [["provider", "model", "context", "max-out", "thinking", "images"], ...rows];
	const widths = table.reduce<number[]>(
		(max, row) => row.map((cell, index) => Math.max(cell.length, max[index] ?? 0)),
		[],
	);
	const lines = table.map((row) =>
		row
			.map((cell, index) => cell.padEnd(widths[index] ?? 0))
			.join("  ")
			.trimEnd(),
	);
	await Promise.all([output.write(`${lines.join("\n")}\n`), output.drain()]);
}
