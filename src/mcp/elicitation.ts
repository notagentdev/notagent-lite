import { McpError } from "@earendil-works/pi-mcp";
import { isRecord } from "../config/index.ts";
import type { ElicitationAnswer, ElicitationRequest, ExtensionUIContext } from "../extensions/index.ts";

type Schema = Readonly<Record<string, unknown>>;
type Dialogs = Pick<ExtensionUIContext, "select" | "input" | "notify">;
interface Choice {
	value: string;
	label: string;
}

const INVALID_PARAMS = -32602;
const SKIP = "(no answer)";
const ACCEPT = "Answer";
const OPEN = "Open in the browser";
const DECLINE = "Decline";

/** Server text without control characters, which could change the screen around a dialog. */
function plain(value: unknown): string {
	return typeof value === "string" ? value.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, " ").trim() : "";
}

/** Reads the parameters of `elicitation/create`. */
export function readElicitation(server: string, params: unknown): ElicitationRequest {
	const invalid = (detail: string) => new McpError(INVALID_PARAMS, `Invalid elicitation request: ${detail}`);
	if (!isRecord(params) || typeof params.message !== "string") throw invalid("no message");
	const { message, mode = "form", url, elicitationId, requestedSchema } = params;
	const common = { server, message, ...(typeof elicitationId === "string" ? { id: elicitationId } : {}) };
	if (mode === "url") {
		const parsed = typeof url === "string" ? URL.parse(url) : null;
		if (parsed?.protocol !== "https:" && parsed?.protocol !== "http:")
			throw invalid("url must be an HTTP or HTTPS URL");
		return { ...common, mode, url: parsed.href };
	}
	if (mode !== "form") throw invalid(`unsupported mode ${JSON.stringify(mode)}`);
	if (!isRecord(requestedSchema)) throw invalid("no requestedSchema");
	return { ...common, mode, schema: requestedSchema };
}

function choices(schema: Schema): Choice[] | undefined {
	const titled = schema.oneOf ?? schema.anyOf;
	if (Array.isArray(titled))
		return titled.flatMap((option) =>
			isRecord(option) && typeof option.const === "string"
				? [{ value: option.const, label: plain(option.title) || plain(option.const) }]
				: [],
		);
	if (!Array.isArray(schema.enum)) return undefined;
	const names = Array.isArray(schema.enumNames) ? schema.enumNames : [];
	return schema.enum.flatMap((value, index) =>
		typeof value === "string" ? [{ value, label: plain(names[index]) || plain(value) }] : [],
	);
}

const outside = (size: number, min: unknown, max: unknown) =>
	(typeof min === "number" && size < min) || (typeof max === "number" && size > max);

const range = (min: unknown, max: unknown) =>
	[typeof min === "number" ? `at least ${min}` : "", typeof max === "number" ? `at most ${max}` : ""]
		.filter(Boolean)
		.join(" and ");

/** `Date.parse` moves a day such as February 30 into the next month. */
function isCalendarDay(text: string): boolean {
	const time = Date.parse(text);
	return !Number.isNaN(time) && new Date(time).toISOString().startsWith(text);
}

const FORMATS: Record<string, (text: string) => boolean> = {
	email: (text) => /^[^\s@]+@[^\s@]+$/.test(text),
	uri: (text) => URL.canParse(text),
	date: (text) => /^\d{4}-\d{2}-\d{2}$/.test(text) && isCalendarDay(text),
	"date-time": (text) =>
		/^\d{4}-\d{2}-\d{2}T/i.test(text) && isCalendarDay(text.slice(0, 10)) && !Number.isNaN(Date.parse(text)),
};

/** The names of the choices, apart from each other even when a name contains commas. */
function nameChoices(options: readonly Choice[]): string {
	const labels = options.map(({ label }) => label);
	return labels.join(labels.some((label) => label.includes(",")) ? " | " : ", ");
}

/** Splits typed text at the commas between choices. A name can contain commas, so longer names go first. */
function pickChoices(text: string, options: readonly Choice[]): string[] | undefined {
	const typed = text.trim();
	const names = options
		.flatMap(({ value, label }) => [
			{ name: value, value },
			{ name: label, value },
		])
		.sort((a, b) => b.name.length - a.name.length);
	for (const { name, value } of names) {
		if (!name || !typed.startsWith(name)) continue;
		const rest = typed.slice(name.length).trimStart();
		if (!rest) return [value];
		const others = rest.startsWith(",") ? pickChoices(rest.slice(1), options) : undefined;
		if (others) return [value, ...others];
	}
}

/** Turns typed text into the value of a field, or explains what is wrong with it. */
function readText(schema: Schema, text: string): { value: unknown } | { problem: string } {
	const { type, items, format } = schema;
	if (type === "number" || type === "integer") {
		const value = Number(text);
		if (!Number.isFinite(value) || (type === "integer" && !Number.isInteger(value)))
			return { problem: type === "integer" ? "Enter a whole number" : "Enter a number" };
		if (outside(value, schema.minimum, schema.maximum))
			return { problem: `The number must be ${range(schema.minimum, schema.maximum)}` };
		return { value };
	}
	if (type === "array") {
		const options = isRecord(items) ? (choices(items) ?? []) : [];
		const values = pickChoices(text, options);
		if (!values) return { problem: `Choose from: ${nameChoices(options)}` };
		if (outside(values.length, schema.minItems, schema.maxItems))
			return { problem: `The number of choices must be ${range(schema.minItems, schema.maxItems)}` };
		return { value: values };
	}
	if (outside([...text].length, schema.minLength, schema.maxLength))
		return { problem: `The number of characters must be ${range(schema.minLength, schema.maxLength)}` };
	if (typeof format === "string" && FORMATS[format]?.(text) === false)
		return { problem: `This is not a valid ${format}` };
	return { value: text };
}

/** Asks for one field. Returns undefined when the user closes the dialog. */
async function askField(
	ui: Dialogs,
	name: string,
	schema: Schema,
	required: boolean,
	signal: AbortSignal,
): Promise<{ value?: unknown } | undefined> {
	const heading = [plain(schema.title) || plain(name), plain(schema.description)].filter(Boolean).join(": ");
	const listed = schema.type === "boolean" ? undefined : choices(schema);
	if (schema.type === "boolean" || listed) {
		const options: { value: unknown; label: string }[] = listed ?? [
			{ value: true, label: "Yes" },
			{ value: false, label: "No" },
		];
		const preset = options.findIndex(({ value }) => value === schema.default);
		if (preset > 0) options.unshift(...options.splice(preset, 1));
		// Two choices can have the same name.
		const labels = options.map(({ label }, index) =>
			options.some((other, position) => position < index && other.label === label) ? `${label} (${index + 1})` : label,
		);
		const picked = await ui.select(heading, [...labels, ...(required ? [] : [SKIP])], { signal });
		if (picked === undefined) return undefined;
		const option = options[labels.indexOf(picked)];
		return option ? { value: option.value } : {};
	}
	const fallback = schema.default === undefined ? undefined : String(schema.default);
	const known = schema.type === "array" && isRecord(schema.items) ? choices(schema.items) : undefined;
	const hint = known ? `Separate with commas: ${nameChoices(known)}` : undefined;
	for (let problem = ""; ; ) {
		const title = [heading, problem].filter(Boolean).join("\n");
		const typed = await ui.input(title, fallback === undefined ? hint : plain(fallback), { signal });
		if (typed === undefined) return undefined;
		const text = typed.trim() ? typed : (fallback ?? "");
		if (!text && !required) return {};
		const result = text ? readText(schema, text) : { problem: "This field needs an answer" };
		if ("value" in result) return result;
		problem = result.problem;
	}
}

/** Shows the request of a server and returns what the user decided. */
export async function askUser(
	request: ElicitationRequest,
	ui: Dialogs,
	open: (url: string) => Promise<boolean>,
	signal: AbortSignal,
): Promise<ElicitationAnswer> {
	const { server, message, url, schema } = request;
	const title = `MCP server "${server}" asks:\n${plain(message)}`;
	if (url !== undefined) {
		const picked = await ui.select(`${title}\n${url}`, [OPEN, DECLINE], { signal });
		if (picked !== OPEN) return { action: picked === DECLINE ? "decline" : "cancel" };
		if (!(await open(url))) ui.notify(`Open this address in a browser: ${url}`, "warning");
		return { action: "accept" };
	}
	const picked = await ui.select(title, [ACCEPT, DECLINE], { signal });
	if (picked !== ACCEPT) return { action: picked === DECLINE ? "decline" : "cancel" };
	const required = Array.isArray(schema?.required) ? schema.required : [];
	const fields: [string, unknown][] = [];
	for (const [name, field] of Object.entries(isRecord(schema?.properties) ? schema.properties : {})) {
		if (!isRecord(field)) continue;
		const answer = await askField(ui, name, field, required.includes(name), signal);
		if (!answer) return { action: "cancel" };
		if (answer.value !== undefined) fields.push([name, answer.value]);
	}
	return { action: "accept", content: Object.fromEntries(fields) };
}
