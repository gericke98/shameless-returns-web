import "server-only";
// Whether a provider effect can run HERE (T7 §3): the ONE place each effect
// kind's configuration is read for the lifecycle. Every provider's `prepare`
// (and `dispatch`, where it needs the keys) calls `providerConfig(kind)` from
// this module, and lifecycle recovery asks `providerConfigured(kind)` before
// starting a run — the same reader, so recovery never starts a run that its
// first effect would refuse as not configured (a preview without Amphora, D3),
// and never churns generations waiting for a key.
import type { EffectKind } from "@/lib/lifecycle/effects";
import {
  amphoraEnv,
  correosLabelEnv,
  postmarkEnv,
  ServiceNotConfigured,
  shopifyEnv,
  type AmphoraEnv,
  type CorreosLabelEnv,
  type PostmarkEnv,
  type ShopifyEnv,
} from "@/lib/server/serviceEnv";

type ConfigOf = {
  shopify_return: ShopifyEnv;
  correos_label: CorreosLabelEnv;
  amphora_create: AmphoraEnv;
  amphora_approve: AmphoraEnv;
  notify: PostmarkEnv;
};

const READERS: { [K in EffectKind]: () => ConfigOf[K] } = {
  shopify_return: shopifyEnv,
  correos_label: correosLabelEnv,
  amphora_create: amphoraEnv,
  amphora_approve: amphoraEnv,
  notify: postmarkEnv,
};

/** The kind's configuration, or `ServiceNotConfigured` (nothing is sent). */
export function providerConfig<K extends EffectKind>(kind: K): ConfigOf[K] {
  return READERS[kind]();
}

/** Whether `providerConfig(kind)` would answer here. */
export function providerConfigured(kind: EffectKind): boolean {
  try {
    providerConfig(kind);
    return true;
  } catch (error) {
    if (error instanceof ServiceNotConfigured) return false;
    throw error;
  }
}
