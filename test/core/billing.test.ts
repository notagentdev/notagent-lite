import { expect, it } from "vitest";
import { RadiusBilling } from "../../src/core/billing.ts";

it("scopes Radius pool labels and plan-to-payg warnings to one session and model", () => {
	const billing = new RadiusBilling();
	const model = { provider: "radius", id: "balanced", api: "pi-messages" };
	const other = { ...model, id: "other" };
	const response = (pool: string, status = 200) => ({ status, headers: { "x-radius-credit-pool": pool } });
	expect(billing.observe(model, response("plan"))).toBe(false);
	expect(billing.pool(model)).toBe("plan");
	expect(billing.pool(other)).toBeUndefined();
	expect(billing.observe(model, response("payg", 429))).toBe(false);
	expect(billing.observe(model, response("payg"))).toBe(true);
	expect(billing.pool(model)).toBe("payg");
	expect(billing.observe(model, response("payg"))).toBe(false);
	billing.observe(model, response("plan"));
	expect(billing.observe(other, response("payg"))).toBe(false);
	expect(billing.pool(model)).toBeUndefined();
	billing.observe({ ...other, api: "openai-completions" }, response("plan"));
	expect(billing.pool(other)).toBeUndefined();
});
