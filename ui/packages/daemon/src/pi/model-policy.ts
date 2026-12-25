/**
 * Pi never runs Google's models (DMN-2041): Google's own providers have no models and no login, whatever key is stored
 * or in the environment, and the Gemini models other providers resell are left out of theirs. Antigravity, a harness
 * with its own CLI and sign-in, is not affected.
 */

import type { Provider } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

const REFUSED_PROVIDERS: ReadonlySet<string> = new Set(["google", "google-vertex", "google-ai-ultra"]);

/** Is this a Gemini model, by its id or its display name? */
export function isRefusedModel(model: { readonly id: string; readonly name?: string | undefined }): boolean {
  return /gemini/iu.test(model.id) || /gemini/iu.test(model.name ?? "");
}

/** Without a way to sign in and with no key resolving, pi treats the provider as not configured. */
function closed(provider: Provider): Provider {
  return {
    ...provider,
    auth: { apiKey: { name: `${provider.name} (blocked in omfp)`, resolve: async () => undefined } },
    getModels: () => [],
    getAllModels: () => [],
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
export function refuseGemini(runtime: ModelRuntime): void {
  for (const provider of [...runtime.getProviders()]) {
    if (REFUSED_PROVIDERS.has(provider.id)) runtime.registerNativeProvider(closed(provider));
    else if ((provider.getAllModels?.() ?? provider.getModels()).some(isRefusedModel))
      runtime.registerNativeProvider(filtered(provider));
  }
}
