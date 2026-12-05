import type { PlanLimitsAdapter } from "./types.ts";

export function adapterForProvider(adapters: readonly PlanLimitsAdapter[], piProvider: string | undefined) {
  if (!piProvider) return undefined;
  return adapters.find((a) => a.piProviders.includes(piProvider));
}

/**
 * Adapters whose pi providers are registered in this pi. An adapter for a
 * provider that comes from an optional package (e.g. `cursor` from
 * pi-cursor-sdk) switches on only when that package is installed.
 */
export function enabledAdapters(adapters: readonly PlanLimitsAdapter[], registeredProviders: Iterable<string>) {
  const known = new Set(registeredProviders);
  return adapters.filter((a) => a.piProviders.some((p) => known.has(p)));
}
