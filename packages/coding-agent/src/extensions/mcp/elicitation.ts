import type {
	ElicitationCreateParams,
	ElicitationCreateResult,
	ElicitationFormSchemaProperty,
} from "@earendil-works/pi-mcp";
import type { ExtensionUIContext } from "../../core/extensions/types.ts";

function formatFieldTitle(name: string, prop: ElicitationFormSchemaProperty, required: boolean): string {
	const label = prop.title?.trim() || name;
	return required ? `${label} *` : label;
}

function resolveEnumChoices(prop: ElicitationFormSchemaProperty): Array<{ value: string; label: string }> | undefined {
	if (Array.isArray(prop.oneOf) && prop.oneOf.length > 0) {
		return prop.oneOf.map((item) => ({
			value: item.const,
			label: item.title ? `${item.title} (${item.const})` : item.const,
		}));
	}
	if (Array.isArray(prop.enum) && prop.enum.length > 0) {
		const names = Array.isArray(prop.enumNames) ? prop.enumNames : [];
		return prop.enum.map((value, idx) => ({
			value,
			label: names[idx] ? `${names[idx]} (${value})` : value,
		}));
	}
	return undefined;
}

/**
 * Interactive TUI handler for MCP `elicitation/create` form requests.
 *
 * - Without a UI (headless/print mode), declines immediately rather than hanging.
 * - For confirmation-only prompts (empty `requestedSchema.properties`), shows one `ui.confirm`
 *   dialog with the server's message.
 * - For schemas with primitive fields (`boolean`, `enum`/`oneOf`, `string`, `number`/`integer`),
 *   asks for confirmation first (showing the server's message) and then collects each field via
 *   Pi's native `ui.confirm` / `ui.select` / `ui.input` dialogs.
 */
export async function handleMcpFormElicitation(
	serverName: string,
	params: ElicitationCreateParams,
	ui: ExtensionUIContext | undefined,
	signal: AbortSignal,
): Promise<ElicitationCreateResult> {
	if (!ui || signal.aborted) return { action: "decline" };
	if (params.mode === "url") return { action: "decline" };

	const title = `MCP (${serverName})`;
	const message = params.message?.trim() || `Server "${serverName}" requested confirmation.`;
	const properties = params.requestedSchema?.properties ?? {};
	const entries = Object.entries(properties);
	const requiredSet = new Set(params.requestedSchema?.required ?? []);

	// Zero-field confirmation (common for Google Drive/Docs write confirmations).
	if (entries.length === 0) {
		const accepted = await ui.confirm(title, message, { signal });
		if (signal.aborted) return { action: "cancel" };
		return accepted ? { action: "accept", content: {} } : { action: "decline" };
	}

	// Confirm the overall action first so the user can decline without stepping through fields.
	const proceed = await ui.confirm(title, message, { signal });
	if (signal.aborted) return { action: "cancel" };
	if (!proceed) return { action: "decline" };

	const content: Record<string, string | number | boolean | string[]> = {};
	for (const [key, prop] of entries) {
		if (signal.aborted) return { action: "cancel" };
		const required = requiredSet.has(key);
		const fieldTitle = `${title} — ${formatFieldTitle(key, prop, required)}`;
		const description = prop.description?.trim() || "";

		if (prop.type === "boolean") {
			const promptMsg = description || `Enable "${prop.title?.trim() || key}"?`;
			const val = await ui.confirm(fieldTitle, promptMsg, { signal });
			if (signal.aborted) return { action: "cancel" };
			content[key] = val;
			continue;
		}

		const enumChoices = resolveEnumChoices(prop);
		if (enumChoices) {
			const labels = enumChoices.map((c) => c.label);
			const picked = await ui.select(description ? `${fieldTitle}: ${description}` : fieldTitle, labels, { signal });
			if (signal.aborted || picked === undefined) return { action: "cancel" };
			const match = enumChoices.find((c) => c.label === picked);
			content[key] = match ? match.value : picked;
			continue;
		}

		const defaultText = prop.default !== undefined && prop.default !== null ? String(prop.default) : undefined;
		const placeholder = [description, defaultText !== undefined ? `default: ${defaultText}` : ""]
			.filter(Boolean)
			.join(" · ");
		const raw = await ui.input(fieldTitle, placeholder || undefined, { signal });
		if (signal.aborted || raw === undefined) return { action: "cancel" };

		const trimmed = raw.trim();
		if (trimmed === "") {
			if (defaultText !== undefined) {
				if (prop.type === "number" || prop.type === "integer") {
					const num = Number(defaultText);
					if (Number.isFinite(num)) content[key] = prop.type === "integer" ? Math.trunc(num) : num;
				} else {
					content[key] = defaultText;
				}
			} else if (required) {
				return { action: "cancel" };
			}
			continue;
		}

		if (prop.type === "number" || prop.type === "integer") {
			const num = Number(trimmed);
			if (!Number.isFinite(num)) return { action: "cancel" };
			content[key] = prop.type === "integer" ? Math.trunc(num) : num;
		} else {
			content[key] = raw;
		}
	}

	return { action: "accept", content };
}
