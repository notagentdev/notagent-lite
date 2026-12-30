import type { AnyModel, Api, Model, Provider } from "@earendil-works/pi-ai";
import legacy from "./legacy-catalog.ts";

/** The major version of a GPT model id (`gpt-5.4-mini`: 5, `openai/gpt-4o`: 4); undefined without one (`gpt-oss-120b`). */
export function gptMajorVersion(id: string): number | undefined {
	const match = /(?:^|[/.])gpt-(\d+)(?=[.o:-]|$)/.exec(id);
	return match ? Number(match[1]) : undefined;
}

function isRetiredGpt(model: { id: string }): boolean {
	const version = gptMajorVersion(model.id);
	return version !== undefined && version < 6;
}

// The live provider always wins if it starts listing an entry again.
function retainedModels(id: string, models: readonly AnyModel[], chatOnly: boolean): AnyModel[] {
	const kept = models.filter((model) => !isRetiredGpt(model));
	if (!Object.hasOwn(legacy, id)) return kept;
	for (const entry of legacy[id] ?? []) {
		if (chatOnly && entry.type !== "chat") continue;
		if (!kept.some((model) => model.id === entry.id && (model.type ?? "chat") === entry.type)) {
			kept.push(structuredClone(entry));
		}
	}
	return kept;
}

/** The provider with notagent-lite's catalog changes applied to its chat models and to its models of every type. */
export function withCatalogChanges(provider: Provider): Provider {
	return new Proxy(provider, {
		get(target, key) {
			if (key === "getModels") return () => retainedModels(target.id, target.getModels(), true) as Model<Api>[];
			if (key === "getAllModels" && target.getAllModels) {
				const getAllModels = target.getAllModels.bind(target);
				return () => retainedModels(target.id, getAllModels(), false);
			}
			const value: unknown = Reflect.get(target, key, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}
