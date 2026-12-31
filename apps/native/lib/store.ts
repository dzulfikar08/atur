// App Store (StoreKit 2) and Google Play Billing for the Atur Cloud plans, both over expo-iap.
// Nothing is granted here: the store's proof goes to the server (/api/me/store), which checks it
// with Apple or Google. An App Store transaction stays unfinished until the server confirmed it,
// so an interrupted purchase is replayed; Play purchases are acknowledged by the server.
import {
  deepLinkToSubscriptions,
  ErrorCode,
  fetchProducts,
  finishTransaction,
  getAvailablePurchases,
  initConnection,
  purchaseErrorListener,
  purchaseUpdatedListener,
  requestPurchase,
  restorePurchases,
} from "expo-iap";
import type { ProductSubscription, Purchase } from "expo-iap";
import { Platform } from "react-native";

import { request } from "@/lib/api";
import {
  APPLE_PRODUCT,
  PLANS,
  PLAY_BASE_PLAN,
  PLAY_PACKAGE,
  PLAY_PRODUCT,
  type Plan,
} from "@/lib/plan-products";

export const STORE: "apple" | "google" | null =
  Platform.OS === "ios" ? "apple" : Platform.OS === "android" ? "google" : null;

const PRODUCT = STORE === "apple" ? APPLE_PRODUCT : PLAY_PRODUCT;
const ours = (productId: string) => PLANS.some((plan) => PRODUCT[plan] === productId);

export interface Offer {
  plan: Plan;
  /** Localized by the store, e.g. "$9.00". Never hardcoded. */
  price: string;
  offerToken?: string;
}

let connection: Promise<unknown> | null = null;

/** One shared connection; a failed attempt is retried on the next call. */
function connect(): Promise<unknown> {
  connection ??= initConnection().catch((error: unknown) => {
    connection = null;
    throw error;
  });
  return connection;
}

export async function loadOffers(): Promise<Offer[]> {
  await connect();
  const products = ((await fetchProducts({
    skus: PLANS.map((plan) => PRODUCT[plan]),
    type: "subs",
  })) ?? []) as ProductSubscription[];
  return PLANS.flatMap((plan): Offer[] => {
    const product = products.find((p) => p.id === PRODUCT[plan]);
    if (!product) return [];
    if (product.platform === "ios") return [{ plan, price: product.displayPrice }];
    const offer = product.subscriptionOffers?.find(
      (o) => o.basePlanIdAndroid === PLAY_BASE_PLAN && o.offerTokenAndroid,
    );
    if (!offer?.offerTokenAndroid) return [];
    const phases = offer.pricingPhasesAndroid?.pricingPhaseList ?? [];
    return [
      {
        plan,
        price: phases[phases.length - 1]?.formattedPrice ?? offer.displayPrice,
        offerToken: offer.offerTokenAndroid,
      },
    ];
  });
}

/** Hands the store's proof to the server; a confirmed App Store transaction is then finished. */
async function redeem(purchase: Purchase): Promise<"applied" | "pending"> {
  const token = purchase.purchaseToken;
  if (!token) throw new Error("The store sent no proof of the purchase. Try Restore purchases.");
  const { status } = await request<{ status: "applied" | "pending" }>(`/api/me/store/${STORE}`, {
    method: "POST",
    body: STORE === "apple" ? { signed_transaction: token } : { purchase_token: token },
  });
  if (STORE === "apple") await finishTransaction({ purchase, isConsumable: false });
  return status;
}

async function owned(): Promise<Purchase[]> {
  await connect();
  return (await getAvailablePurchases()).filter(
    (p) => ours(p.productId) && p.purchaseToken && p.purchaseState !== "pending",
  );
}

/** Opens the store's purchase sheet and waits for the server to confirm. */
export async function buy(
  offer: Offer,
  userId: string,
): Promise<"applied" | "pending" | "cancelled"> {
  await connect();
  // On Play a plan change must name the subscription it replaces, or both would be charged.
  const replaces =
    STORE === "google"
      ? (await owned()).find((p) => p.productId !== PRODUCT[offer.plan])
      : undefined;

  const purchase = await new Promise<Purchase | "pending" | "cancelled">((resolve, reject) => {
    const listeners: { remove: () => void }[] = [];
    const settle = (finish: () => void) => {
      for (const listener of listeners) listener.remove();
      finish();
    };
    listeners.push(
      purchaseUpdatedListener((p) => {
        // A renewal of the current plan can arrive while the sheet is open.
        if (p.productId !== PRODUCT[offer.plan]) return;
        settle(() => resolve(p.purchaseState === "pending" ? "pending" : p));
      }),
      purchaseErrorListener((error) => {
        settle(() =>
          error.code === ErrorCode.UserCancelled
            ? resolve("cancelled")
            : reject(
                new Error(
                  error.code === ErrorCode.AlreadyOwned
                    ? "You already have this plan. Tap Restore purchases."
                    : error.message,
                ),
              ),
        );
      }),
    );
    requestPurchase({
      type: "subs",
      request:
        STORE === "apple"
          ? { apple: { sku: APPLE_PRODUCT[offer.plan] } }
          : {
              google: {
                skus: [PLAY_PRODUCT[offer.plan]],
                subscriptionOffers: [
                  { sku: PLAY_PRODUCT[offer.plan], offerToken: offer.offerToken ?? "" },
                ],
                obfuscatedAccountId: userId,
                ...(replaces
                  ? {
                      purchaseToken: replaces.purchaseToken,
                      subscriptionProductReplacementParams: {
                        oldProductId: replaces.productId,
                        replacementMode: "charge-prorated-price" as const,
                      },
                    }
                  : {}),
              },
            },
    }).catch((error: unknown) => {
      settle(() => reject(error instanceof Error ? error : new Error(String(error))));
    });
  });
  return purchase === "pending" || purchase === "cancelled" ? purchase : redeem(purchase);
}

/**
 * Sends every plan this store account owns to the server; true when one was confirmed. `sync` makes
 * the store refresh first (the Restore button; iOS may ask for the Apple Account password).
 */
export async function restore(sync: boolean): Promise<boolean> {
  await connect();
  if (sync && STORE === "apple") await restorePurchases();
  let applied = false;
  let problem: unknown;
  for (const purchase of await owned()) {
    try {
      if ((await redeem(purchase)) === "applied") applied = true;
    } catch (error) {
      problem = error;
    }
  }
  if (!applied && problem) throw problem;
  return applied;
}

/** The store's own page to change or cancel the plan. */
export async function openStoreSubscriptions(plan: Plan): Promise<void> {
  await connect();
  await deepLinkToSubscriptions({
    skuAndroid: PLAY_PRODUCT[plan],
    packageNameAndroid: PLAY_PACKAGE,
  });
}
