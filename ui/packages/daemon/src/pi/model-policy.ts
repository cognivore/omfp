/**
 * Pi never runs Google's models (DMN-2041): Google's own providers have no models and no login, whatever key is stored
 * or in the environment, and the Gemini models other providers resell are left out of theirs. Antigravity
 * runs only through the native agy ACP harness, including when serving non-Gemini models (DMN-2118).
 */

import type { Provider } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { RpcFailure } from "../rpc.ts";

const REFUSED_PROVIDERS: ReadonlySet<string> = new Set(["google", "google-vertex", "google-ai-ultra"]);

/** Match the route in a provider, model ID or display name. The short alias must be a whole token. */
export function isAntigravity(...labels: readonly string[]): boolean {
  return labels.some((label) => /antigravity|(?:^|[^a-z0-9])agy(?:$|[^a-z0-9])/iu.test(label));
}

export function isRefusedProvider(id: string): boolean {
  return REFUSED_PROVIDERS.has(id) || isAntigravity(id);
}

export function isRefusedModel(model: { readonly id: string; readonly name?: string | undefined }): boolean {
  const { id, name = "" } = model;
  return /gemini/iu.test(id) || /gemini/iu.test(name) || isAntigravity(id, name);
}

/** Without a way to sign in and with no key resolving, pi treats the provider as not configured. */
function closed(provider: Provider): Provider {
  const refuse = (): never => {
    throw new RpcFailure(
      "unsupported",
      "Pi cannot use this provider. Nothing was sent. Choose another model or open a native Antigravity chat.",
    );
  };
  return {
    id: provider.id,
    name: provider.name,
    auth: { apiKey: { name: `${provider.name} (blocked in omfp)`, resolve: async () => undefined } },
    getModels: () => [],
    getAllModels: () => [],
    stream: refuse,
    streamSimple: refuse,
  };
}

function filtered(provider: Provider): Provider {
  const { getAllModels } = provider;
  return {
    ...provider,
    getModels: () => provider.getModels().filter((model) => !isRefusedModel(model)),
    ...(getAllModels && {
      getAllModels: () => getAllModels.call(provider).filter((model) => !isRefusedModel(model)),
    }),
  };
}

/** Applies the policy to every provider `runtime` has now. */
export function applyPiModelPolicy(runtime: ModelRuntime): void {
  for (const provider of [...runtime.getProviders()]) {
    if (isRefusedProvider(provider.id) || isAntigravity(provider.name))
      runtime.registerNativeProvider(closed(provider));
    else if (provider.refreshModels || (provider.getAllModels?.() ?? provider.getModels()).some(isRefusedModel))
      runtime.registerNativeProvider(filtered(provider));
  }
}
