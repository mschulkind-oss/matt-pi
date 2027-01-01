import { describe, expect, it } from "vitest";
import type { Credential } from "../src/auth/types.ts";
import { githubCopilotProvider } from "../src/providers/github-copilot.ts";
import type { Model } from "../src/types.ts";

const provider = githubCopilotProvider();
const catalog = provider.getModels() as Model<any>[];
const sol = catalog.find((model) => model.id === "gpt-6.1-sol") ?? catalog[0];
const other = catalog.find((model) => model.id !== sol.id)!;

const oauth = (availableModelIds: string[]): Credential =>
	({ type: "oauth", access: "a", refresh: "r", expires: Date.now() + 3_600_000, availableModelIds }) as Credential;

describe("github-copilot filterModels", () => {
	it("keeps only the account's models for an OAuth login", () => {
		const kept = provider.filterModels!([sol, other], oauth([sol.id]));
		expect(kept.map((model) => model.id)).toEqual([sol.id]);
	});

	it("keeps a client-only row whose wire id is one of the account's models", () => {
		// An extension's long-context twin: its own picker id, sending the real model's id.
		const twin = { ...sol, id: `${sol.id}[1m]`, wireId: sol.id };
		const kept = provider.filterModels!([sol, twin], oauth([sol.id]));
		expect(kept.map((model) => model.id)).toEqual([sol.id, twin.id]);
	});

	it("drops a client-only row whose wire id the account does not have", () => {
		const twin = { ...other, id: `${other.id}[1m]`, wireId: other.id };
		expect(provider.filterModels!([twin], oauth([sol.id]))).toEqual([]);
	});

	it("filters nothing for a token login, which carries no account model list", () => {
		const twin = { ...sol, id: `${sol.id}[1m]`, wireId: sol.id };
		const token = { type: "api_key", key: "k" } as unknown as Credential;
		expect(provider.filterModels!([sol, twin], token)).toHaveLength(2);
	});
});
