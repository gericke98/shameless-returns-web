import "server-only";
// Whether a provider effect can run HERE (T7 §3): the ONE place each effect's
// configuration is declared for the lifecycle. Every provider's `prepare`
// (and `dispatch`, where it needs the keys) reads its configuration from this
// module, and lifecycle recovery asks `effectConfigured(effect)` before
// starting a run — the same declaration, so recovery never starts a run that
// its next effect would refuse as not configured (a preview without Amphora,
// D3), and never churns generations waiting for a key.
//
// Declared per effect, not per provider: a notify template that links to the
// portal (instructions, reminder) needs the app's public URL as well as
// Postmark (Codex #3), so readiness is asked of the effect — kind and command
// key — that will run next.
import type { EffectKind } from "@/lib/lifecycle/effects";
import { notifyKey, type NotifyTemplate } from "./notify";
import {
  amphoraEnv,
  appEnv,
  correosLabelEnv,
  postmarkEnv,
  ServiceNotConfigured,
  shopifyEnv,
  type AmphoraEnv,
  type CorreosLabelEnv,
  type ShopifyEnv,
} from "@/lib/server/serviceEnv";

type ProviderKind = Exclude<EffectKind, "notify">;

type ConfigOf = {
  shopify_return: ShopifyEnv;
  correos_label: CorreosLabelEnv;
  amphora_create: AmphoraEnv;
  amphora_approve: AmphoraEnv;
  amphora_pickup: AmphoraEnv;
  amphora_reserve: AmphoraEnv;
  amphora_reserve_release: AmphoraEnv;
};

const READERS: { [K in ProviderKind]: () => ConfigOf[K] } = {
  shopify_return: shopifyEnv,
  correos_label: correosLabelEnv,
  amphora_create: amphoraEnv,
  amphora_approve: amphoraEnv,
  // Change-method C4: the pickup ticket goes through the same Company API key.
  amphora_pickup: amphoraEnv,
  // Exchange reservation plan: the hold and its release are Company API orders.
  amphora_reserve: amphoraEnv,
  amphora_reserve_release: amphoraEnv,
};

/** What each notify template reads: Postmark always, the app's URL for a portal link. */
const NOTIFY_READERS = {
  label: () => ({ postmark: postmarkEnv() }),
  collection: () => ({ postmark: postmarkEnv() }),
  instructions: () => ({ postmark: postmarkEnv(), app: appEnv() }),
  reminder: () => ({ postmark: postmarkEnv(), app: appEnv() }),
  "tracking-rejected": () => ({ postmark: postmarkEnv(), app: appEnv() }),
  "tracking-confirmed": () => ({ postmark: postmarkEnv() }),
  // F7: the customer's cancellation notice.
  cancelled: () => ({ postmark: postmarkEnv() }),
  // A parcel's milestone and incident emails (F4-3 Q4): Postmark only.
  "milestone:collection": () => ({ postmark: postmarkEnv() }),
  "milestone:in_transit": () => ({ postmark: postmarkEnv() }),
  "milestone:received": () => ({ postmark: postmarkEnv() }),
  incident: () => ({ postmark: postmarkEnv() }),
  // Change-method B2 §5: the pay link is Stripe's URL; none links to the portal.
  "pay-link": () => ({ postmark: postmarkEnv() }),
  "collection-arranging": () => ({ postmark: postmarkEnv() }),
} satisfies { [T in NotifyTemplate]: () => { postmark: unknown } };

/** The kind's configuration, or `ServiceNotConfigured` (nothing is sent). */
export function providerConfig<K extends ProviderKind>(kind: K): ConfigOf[K] {
  return READERS[kind]();
}

/** The notify template's configuration, or `ServiceNotConfigured` (nothing is sent). */
export function notifyConfig<T extends NotifyTemplate>(template: T): ReturnType<(typeof NOTIFY_READERS)[T]> {
  const read = NOTIFY_READERS[template];
  if (!read) throw new Error(`no notify template "${template}"`);
  return read() as ReturnType<(typeof NOTIFY_READERS)[T]>;
}

/** Whether the effect's own configuration reader would answer here. */
export function effectConfigured(effect: { kind: EffectKind; commandKey: string }): boolean {
  try {
    if (effect.kind === "notify") notifyConfig(notifyKey(effect.commandKey).template);
    else providerConfig(effect.kind);
    return true;
  } catch (error) {
    if (error instanceof ServiceNotConfigured) return false;
    throw error;
  }
}
