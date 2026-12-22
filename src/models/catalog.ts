import type { Model, Provider } from "@earendil-works/pi-ai";

/**
 * notagent-lite's changes to the built-in model catalog of pi-ai:
 * - GPT models before GPT-6 are left out of every provider.
 * - GPT-6.3 Astra (released 2026-12-11) is added to OpenAI and OpenAI Codex until pi-ai ships it. OpenAI documents
 *   the same pricing, maximum output and reasoning efforts (`low` to `max`) as GPT-6.2 Astra, so the entry derives
 *   from that provider's GPT-6.2 Astra entry. Both keep its 272,000-token context: the OpenAI provider stays in the
 *   short-context price tier, as pi does for every long-context GPT model, and Codex documents 272,000 tokens as the
 *   default context of GPT-6.3 Astra.
 *   https://developers.openai.com/api/docs/models/gpt-6.3-astra, https://developers.openai.com/codex/models
 * - Claude Opus 5.6 and Claude Sonnet 5.6 (released 2026-12-21) are added to the providers that list them until pi-ai
 *   ships them. Prices, limits and effort levels are those of Claude 5.5, so the entries derive from it. They ask for
 *   no strict tool schemas: with those, Claude 5.6 can end a reply with the stop reason `schema_enforcement_failed`,
 *   which pi-ai 1.9.1 does not know and reports as an error that is not retried.
 *   https://platform.claude.com/docs/en/models/opus-5-6/overview,
 *   https://platform.claude.com/docs/en/models/sonnet-5-6/overview
 */

/** The major version of a GPT model id (`gpt-5.4-mini`: 5, `openai/gpt-4o`: 4); undefined without one (`gpt-oss-120b`). */
export function gptMajorVersion(id: string): number | undefined {
	const match = /(?:^|[/.])gpt-(\d+)(?=[.o:-]|$)/.exec(id);
	return match ? Number(match[1]) : undefined;
}

function isRetiredGpt(model: { id: string }): boolean {
	const version = gptMajorVersion(model.id);
	return version !== undefined && version < 6;
}

interface DerivedModel {
	id: string;
	from: string;
	/** Replaces this text in the name of the source model. */
	rename: readonly [from: string, to: string];
	strictTools?: false;
}

const gpt63Astra: DerivedModel = { id: "gpt-6.3-astra", from: "gpt-6.2-astra", rename: ["6.2", "6.3"] };

/** Claude Opus 5.6 and Claude Sonnet 5.6 under a provider's id prefix and version spelling. */
function claude56(prefix = "", dot = "-"): DerivedModel[] {
	return ["opus", "sonnet"].map((family) => ({
		id: `${prefix}claude-${family}-5${dot}6`,
		from: `${prefix}claude-${family}-5${dot}5`,
		rename: ["5.5", "5.6"],
		strictTools: false,
	}));
}

const DERIVED_MODELS: Readonly<Record<string, readonly DerivedModel[]>> = {
	"amazon-bedrock": [...claude56("global.anthropic."), ...claude56("us.anthropic.")],
	anthropic: claude56(),
	"cloudflare-ai-gateway": claude56(),
	"github-copilot": claude56("", "."),
	openai: [gpt63Astra],
	"openai-codex": [gpt63Astra],
	opencode: claude56(),
	openrouter: claude56("anthropic/", "."),
	"vercel-ai-gateway": claude56("anthropic/", "."),
};

function changeChatModels<T extends Model<string>>(providerId: string, models: readonly T[]): T[] {
	const kept = models.filter((model) => !isRetiredGpt(model));
	for (const derived of DERIVED_MODELS[providerId] ?? []) {
		if (kept.some(({ id }) => id === derived.id)) continue;
		const source = kept.find(({ id }) => id === derived.from);
		if (!source) continue;
		const model = { ...source, id: derived.id, name: source.name.replace(...derived.rename) };
		if (derived.strictTools === false) {
			const flag = model.api === "anthropic-messages" ? "supportsStrictTools" : "supportsStrictMode";
			model.compat = Object.assign({}, model.compat, { [flag]: false });
		}
		kept.push(model);
	}
	return kept;
}

/** The provider with notagent-lite's catalog changes applied to its chat models and to its models of every type. */
export function withCatalogChanges(provider: Provider): Provider {
	return new Proxy(provider, {
		get(target, key) {
			if (key === "getModels") return () => changeChatModels(target.id, target.getModels());
			if (key === "getAllModels" && target.getAllModels) {
				const getAllModels = target.getAllModels.bind(target);
				return () => {
					const all = getAllModels();
					const chat = changeChatModels(
						target.id,
						all.filter((model): model is Model<string> => model.type === "chat"),
					);
					return [...chat, ...all.filter((model) => model.type !== "chat" && !isRetiredGpt(model))];
				};
			}
			const value: unknown = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}
