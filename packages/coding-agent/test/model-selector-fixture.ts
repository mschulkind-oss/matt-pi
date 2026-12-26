import { afterEach, beforeEach, vi } from "vitest";

/** Keep selector fixtures independent of the runner's configured providers. */
export function isolateModelSelectorAuth(): void {
	beforeEach(() => {
		const keys = new Set(Object.keys(process.env).filter((key) => /(?:_API_KEY|_TOKEN)$/.test(key)));
		// Ambient AWS and Vertex auth sources are not necessarily API keys.
		for (const key of [
			"AWS_PROFILE",
			"AWS_ACCESS_KEY_ID",
			"AWS_SECRET_ACCESS_KEY",
			"AWS_BEARER_TOKEN_BEDROCK",
			"AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
			"AWS_CONTAINER_CREDENTIALS_FULL_URI",
			"AWS_WEB_IDENTITY_TOKEN_FILE",
			"GOOGLE_APPLICATION_CREDENTIALS",
			"GOOGLE_CLOUD_PROJECT",
			"GCLOUD_PROJECT",
			"GOOGLE_CLOUD_LOCATION",
		]) {
			keys.add(key);
		}
		for (const key of keys) vi.stubEnv(key, undefined);
	});
	// Vitest restores both present values and originally absent variables.
	afterEach(() => vi.unstubAllEnvs());
}
