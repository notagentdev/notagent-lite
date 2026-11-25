import { allocateStackSizes, Stack, type StackChild, type StackOptions, visibleStackEntries } from "./stack.ts";

export class VStack extends Stack {
	protected readonly layoutType = "vstack" as const;

	constructor(children: StackChild[] = [], options: StackOptions = {}) {
		super(children, options);
	}

	private isNaturalStack(): boolean {
		return this.gap === 0 && this.children.length === this.entries.length && this.entries.every((entry, index) =>
			entry.component === this.children[index] &&
			(entry.basis === undefined || entry.basis === "auto") &&
			entry.minSize === undefined && entry.maxSize === undefined && entry.visible === undefined,
		);
	}

	override renderIncremental(width: number): { settledRows: number; tail: readonly string[] } {
		if (this.isNaturalStack()) return this.renderChildrenIncrementally(Math.max(1, width));
		return { settledRows: 0, tail: this.render(width) };
	}

	override render(width: number): string[] {
		if (this.isNaturalStack()) return this.renderChildren(Math.max(1, width));

		this.forgetIncrementalLayout();
		const viewport = { width: Math.max(1, width), height: Number.MAX_SAFE_INTEGER };
		const entries = visibleStackEntries(this.entries, viewport);
		const rendered = entries.map((entry) => entry.component.render(viewport.width));
		const sizes = allocateStackSizes(
			entries,
			rendered.map((lines) => lines.length),
			undefined,
			this.gap,
		);
		const lines: string[] = [];
		for (let index = 0; index < entries.length; index++) {
			if (index > 0) {
				for (let gap = 0; gap < this.gap; gap++) lines.push("");
			}
			const childLines = rendered[index]!.slice(0, sizes[index]);
			lines.push(...childLines);
			for (let padding = childLines.length; padding < sizes[index]!; padding++) lines.push("");
		}
		return lines;
	}
}

export type { StackChild, StackEntry, StackEntryOptions, StackOptions } from "./stack.ts";
