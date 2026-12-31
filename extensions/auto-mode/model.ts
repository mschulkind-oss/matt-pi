import type { Model } from "@earendil-works/pi-ai";
import type { EffectiveConfig } from "./types.ts";

export function parseModelSpec(
  spec: string,
): { provider: string; id: string } | undefined {
  const slash = spec.indexOf("/");
  if (slash <= 0 || slash >= spec.length - 1) return undefined;
  return { provider: spec.slice(0, slash), id: spec.slice(slash + 1) };
}

export function formatModelSpec(model: Model<any>): string {
  return `${model.provider}/${model.id}`;
}

export function resolveConfiguredClassifierSpec(
  config: Pick<EffectiveConfig, "classifierModel" | "classifierModelsByProvider">,
  sessionModel: Pick<Model<any>, "provider"> | undefined,
): string | undefined {
  if (config.classifierModel) return config.classifierModel;
  const provider = sessionModel?.provider;
  if (provider && config.classifierModelsByProvider) {
    return config.classifierModelsByProvider[provider];
  }
  return undefined;
}

export function describeConfiguredClassifier(
  config: Pick<EffectiveConfig, "classifierModel" | "classifierModelsByProvider">,
  sessionModel?: Pick<Model<any>, "provider">,
): string {
  if (config.classifierModel) return config.classifierModel;
  const provider = sessionModel?.provider;
  if (provider && config.classifierModelsByProvider?.[provider]) {
    return `${config.classifierModelsByProvider[provider]} (by provider: ${provider})`;
  }
  const mapCount = config.classifierModelsByProvider
    ? Object.keys(config.classifierModelsByProvider).length
    : 0;
  if (mapCount > 0) {
    return `current session model (${mapCount} provider override${mapCount === 1 ? "" : "s"} configured)`;
  }
  return "current session model";
}
