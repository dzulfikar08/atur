import "@/unistyles";
import { useMutation, useQuery } from "@tanstack/react-query";
import { router } from "expo-router";
import * as WebBrowser from "expo-web-browser";
import { useEffect } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";

import { Button, ErrorNote, Screen, Text } from "@/components/ui";
import { api, type Billing } from "@/lib/api";
import {
  hasPaidPlan,
  onTrial,
  PLAN_BLURB,
  PLAN_NAME,
  planSummary,
  plansToOffer,
} from "@/lib/plan-products";
import { disableAgentAlerts } from "@/lib/push";
import { endSession, queryClient } from "@/lib/session";
import { buy, loadOffers, openStoreSubscriptions, restore, STORE, type Offer } from "@/lib/store";

// App Store 3.1.1 / Google Play payments policy: plans are sold here through the store only. Never
// add a price from elsewhere or a link to the web checkout.

// Apple's standard licence, which the App Store listing uses. Play has no counterpart.
const TERMS_URL = "https://www.apple.com/legal/internet-services/itunes/dev/stdeula/";
const PRIVACY_URL = "https://diatur.com/privacy";

const refreshMe = () => queryClient.invalidateQueries({ queryKey: ["me"] });

/**
 * True when the signed-in account has neither a plan nor a running trial. Only the account's own
 * screens are held back (the root layout swaps them for the plan screen); the Direct area never asks.
 */
export function usePlanBlocked(authed: boolean): boolean {
  const me = useQuery({ queryKey: ["me"], queryFn: api.me, enabled: authed });
  return authed && me.data?.billing?.entitled === false;
}

/** Once per launch: a purchase whose confirmation got lost still reaches the server. */
export function useStoreReplay(authed: boolean): void {
  useEffect(() => {
    if (!authed || !STORE) return;
    void restore(false)
      .then((applied) => (applied ? refreshMe() : undefined))
      .catch(() => {});
  }, [authed]);
}

function statusText(billing: Billing): string {
  if (hasPaidPlan(billing)) {
    if (billing.source === "web") return "Bought on the web. You can change it there.";
    if (billing.source === STORE) return "Renews every month until you cancel.";
    return `Bought in ${billing.source === "apple" ? "the App Store" : "Google Play"}. You can change it there.`;
  }
  if (onTrial(billing) && billing.trial_ends_at) {
    const end = new Date(billing.trial_ends_at).toLocaleDateString();
    return `Everything works until ${end}. Nothing is charged when the trial ends. Pick a plan to keep using the app after that.`;
  }
  if (billing.entitled) return "Your account can use the app without a plan of its own.";
  return billing.trial_ends_at
    ? "Your free trial has ended. Pick a plan to keep using the app."
    : "Pick a plan to use the app.";
}

/** Where the account stands, the plans on offer, and restore: shared by both plan screens. */
function PlanPicker({ userId, billing }: { userId: string; billing: Billing }) {
  const wanted = STORE ? plansToOffer(billing, STORE) : [];
  const offers = useQuery({
    queryKey: ["store-offers"],
    queryFn: loadOffers,
    enabled: wanted.length > 0,
    staleTime: 5 * 60_000,
  });
  const purchase = useMutation({
    mutationFn: (offer: Offer) => buy(offer, userId),
    onSuccess: (result) => (result === "applied" ? refreshMe() : undefined),
  });
  const restoring = useMutation({
    mutationFn: async () => {
      if (!(await restore(true))) throw new Error("No Atur plan was found on this store account.");
      await refreshMe();
    },
  });
  const manage = useMutation({ mutationFn: openStoreSubscriptions });
  const shown = (offers.data ?? []).filter((offer) => wanted.includes(offer.plan));
  const storePlan = hasPaidPlan(billing) && billing.source === STORE ? billing.plan : null;

  return (
    <View style={styles.picker}>
      <Text style={styles.text}>{statusText(billing)}</Text>

      {shown.map((offer) => (
        <View key={offer.plan} style={styles.plan}>
          <Text style={styles.planName}>{PLAN_NAME[offer.plan]}</Text>
          <Text style={styles.price}>{offer.price} per month</Text>
          <Text style={styles.text}>{PLAN_BLURB[offer.plan]}</Text>
          <Button
            label={`Choose ${PLAN_NAME[offer.plan]}`}
            onPress={() => purchase.mutate(offer)}
            loading={purchase.isPending && purchase.variables?.plan === offer.plan}
            disabled={purchase.isPending}
          />
        </View>
      ))}
      {wanted.length > 0 && !shown.length ? (
        offers.isPending ? (
          <Text style={styles.text}>Loading plans…</Text>
        ) : (
          <>
            <Text style={styles.text}>The store did not send the plans.</Text>
            <Button
              label="Try again"
              variant="secondary"
              onPress={() => void offers.refetch()}
              loading={offers.isFetching}
            />
          </>
        )
      ) : null}

      {purchase.data === "pending" ? (
        <Text style={styles.text}>
          Your payment is still being processed. The plan starts once it is paid.
        </Text>
      ) : null}
      <ErrorNote error={purchase.error ?? restoring.error ?? manage.error} />

      {storePlan ? (
        <Button
          label="Manage subscription"
          variant="secondary"
          onPress={() => manage.mutate(storePlan)}
          loading={manage.isPending}
        />
      ) : null}
      {wanted.length > 0 ? (
        <>
          <Button
            label="Restore purchases"
            variant="secondary"
            onPress={() => restoring.mutate()}
            loading={restoring.isPending}
          />
          <Text style={styles.small}>
            Plans renew every month at the price shown until you cancel. Cancel at any time in your{" "}
            {STORE === "apple" ? "App Store" : "Google Play"} subscriptions, at least a day before
            the next renewal.
          </Text>
          <View style={styles.links}>
            {STORE === "apple" ? (
              <Text
                style={styles.link}
                accessibilityRole="link"
                onPress={() => void WebBrowser.openBrowserAsync(TERMS_URL)}
              >
                Terms of use
              </Text>
            ) : null}
            <Text
              style={styles.link}
              accessibilityRole="link"
              onPress={() => void WebBrowser.openBrowserAsync(PRIVACY_URL)}
            >
              Privacy policy
            </Text>
          </View>
        </>
      ) : null}
    </View>
  );
}

/** Profile > Plan. */
export function PlanScreen() {
  const me = useQuery({ queryKey: ["me"], queryFn: api.me });
  const billing = me.data?.billing;
  return (
    <Screen edges={["bottom"]}>
      <View style={styles.body}>
        <ErrorNote error={me.error} />
        {me.data && billing ? (
          <>
            <Text style={styles.title} accessibilityRole="header">
              {planSummary(billing) ?? "No plan needed"}
            </Text>
            <PlanPicker userId={me.data.id} billing={billing} />
          </>
        ) : null}
      </View>
    </Screen>
  );
}

/** Shown instead of the account's screens once the trial is over: the plans, plus Direct. */
export function PlanRequired() {
  const me = useQuery({ queryKey: ["me"], queryFn: api.me });
  const signOut = useMutation({
    mutationFn: async () => {
      await disableAgentAlerts().catch(() => undefined);
      await api.signOut().catch(() => undefined);
    },
    onSettled: () => endSession(),
  });
  return (
    <Screen>
      <View style={styles.body}>
        <Text style={styles.title} accessibilityRole="header">
          Choose a plan
        </Text>
        {me.data?.billing ? <PlanPicker userId={me.data.id} billing={me.data.billing} /> : null}
        <View style={styles.actions}>
          <Button label="Check again" onPress={() => void me.refetch()} loading={me.isFetching} />
          <Button
            label="Use Direct without a plan"
            variant="secondary"
            onPress={() => router.push("/direct-home")}
          />
          <Button
            label="Sign out"
            variant="secondary"
            onPress={() => signOut.mutate()}
            loading={signOut.isPending}
          />
          <Text style={styles.small}>Signed in as {me.data?.email ?? ""}.</Text>
        </View>
      </View>
    </Screen>
  );
}

const styles = StyleSheet.create((theme) => ({
  body: { paddingVertical: 16, gap: 14 },
  title: { fontSize: 24, fontFamily: theme.fonts.bold, color: theme.colors.foreground },
  text: { fontSize: 15, lineHeight: 22, color: theme.colors.mutedForeground },
  small: { fontSize: 13, lineHeight: 19, color: theme.colors.mutedForeground },
  picker: { gap: 14 },
  plan: {
    gap: 8,
    padding: 16,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: theme.colors.hairline,
    backgroundColor: theme.colors.card,
  },
  planName: { fontSize: 17, fontFamily: theme.fonts.bold, color: theme.colors.foreground },
  price: { fontSize: 15, fontFamily: theme.fonts.bold, color: theme.colors.foreground },
  links: { flexDirection: "row", gap: 20 },
  link: {
    fontSize: 13,
    paddingVertical: 8,
    color: theme.colors.foreground,
    textDecorationLine: "underline",
  },
  actions: { marginTop: 10, gap: 10 },
}));
