import type { Api, Model, ProviderResponse } from "@earendil-works/pi-ai";

type Pool = "plan" | "payg";
type Target = Pick<Model<Api>, "api" | "provider" | "id">;

/** Credit pool of the last successful response in this session, scoped to the physical model. */
export class RadiusBilling {
	private last?: { provider: string; id: string; pool: Pool };
	pool(model: Target | undefined): Pool | undefined {
		const last = this.last;
		return last && model?.api === "pi-messages" && last.provider === model.provider && last.id === model.id
			? last.pool
			: undefined;
	}
	observe(model: Target, response: Pick<ProviderResponse, "status" | "headers">): boolean {
		if (response.status < 200 || response.status >= 300) return false;
		const pool = model.api === "pi-messages" ? response.headers["x-radius-credit-pool"] : undefined;
		const previous = this.pool(model);
		this.last = pool === "plan" || pool === "payg" ? { provider: model.provider, id: model.id, pool } : undefined;
		return previous === "plan" && pool === "payg";
	}
}
