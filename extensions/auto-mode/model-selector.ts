import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { formatModelSpec } from "./model.ts";

// Local structural shim: the standalone pi-automode publish.yml compiles against
// @earendil-works/pi-coding-agent@0.99.1, which does not yet declare requestSemanticDialog.
// Used strictly for TypeScript compilation; runtime behaviour is checked below.
type SemanticListItemShim = {
  id: string;
  label: string;
  detail?: string;
  checked?: boolean;
  badge?: string;
};
type SemanticPickerNodeShim = {
  kind: "picker";
  title: string;
  placeholder?: string;
  items: SemanticListItemShim[];
};
type SemanticDialogOptionsShim = {
  title?: string;
  width?: number;
  maxHeight?: number;
  stayOpen?: boolean;
};
type SemanticUiShim = {
  requestSemanticDialog?<T>(
    key: string,
    node: SemanticPickerNodeShim,
    options?: SemanticDialogOptionsShim,
  ): Promise<T | undefined>;
};

const MODEL_PICKER_KEY = "automode-classifier-model";

/** Interactive model selector shown when `/automode model` is run without arguments. */
export function promptForClassifierModel(
  ctx: ExtensionContext,
  current?: string,
): Promise<string | undefined> {
  if (!ctx.hasUI) {
    return Promise.resolve(undefined);
  }
  const ui = ctx.ui as unknown as SemanticUiShim;
  if (typeof ui.requestSemanticDialog !== "function") {
    return Promise.reject(
      new Error(
        "pi-automode model selector requires ui.requestSemanticDialog; " +
          "use /automode model <provider/model> to set the classifier model directly",
      ),
    );
  }
  const available = ctx.modelRegistry.getAvailable();
  if (available.length === 0) {
    return Promise.resolve(undefined);
  }

  const items: SemanticListItemShim[] = available.map((model) => {
    const spec = formatModelSpec(model);
    const isCurrent = spec === current;
    return {
      id: spec,
      label: model.id,
      detail: `[${model.provider}]`,
      checked: isCurrent,
      badge: isCurrent ? "\u2713" : undefined,
    };
  });
  items.sort((a, b) => a.label.localeCompare(b.label));

  return ui.requestSemanticDialog<string>(
    MODEL_PICKER_KEY,
    {
      kind: "picker",
      title: "Select classifier model",
      placeholder: "Type to filter models...",
      items,
    },
    { title: "Select classifier model" },
  );
}
