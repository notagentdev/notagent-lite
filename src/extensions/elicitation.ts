/** A request of an MCP server for input from the user. */
export interface ElicitationRequest {
	readonly server: string;
	readonly message: string;
	readonly mode: "form" | "url";
	readonly url?: string;
	readonly id?: string;
	/** The JSON schema of the form: an object with flat properties. */
	readonly schema?: Readonly<Record<string, unknown>>;
}

export interface ElicitationAnswer {
	readonly action: "accept" | "decline" | "cancel";
	readonly content?: Readonly<Record<string, unknown>>;
}

/** Puts hooks around the dialog of an elicitation. */
export interface ElicitationPolicy {
	/** Whether a hook can answer without a user interface. */
	canAnswer(): boolean;
	/** Lets hooks answer, else asks the user with `ask` and lets hooks change that answer. */
	resolve(
		request: ElicitationRequest,
		ask: (() => Promise<ElicitationAnswer>) | undefined,
		signal: AbortSignal,
	): Promise<ElicitationAnswer>;
	/** The server reports the end of a URL request. */
	completed(server: string): void;
}
