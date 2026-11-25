import type { Component } from "@notagent-lite/tui";

/** A horizontal rule of `─` across the full width, in the given colour. */
export class DynamicBorder implements Component {
	private readonly color: (text: string) => string;

	constructor(color: (text: string) => string) {
		this.color = color;
	}

	render(width: number): string[] {
		return [this.color("─".repeat(Math.max(0, width)))];
	}

	invalidate(): void {
		// Nothing is cached: the rule is drawn from the width on every render.
	}
}
