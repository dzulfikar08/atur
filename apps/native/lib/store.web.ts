// The web build (development, store screenshots) sells nothing.
import type { Offer } from "./store";

export type { Offer };
export const STORE: "apple" | "google" | null = null;
export const loadOffers = async (): Promise<Offer[]> => [];
export const buy = async (): Promise<"applied" | "pending" | "cancelled"> => "cancelled";
export const restore = async (): Promise<boolean> => false;
export const openStoreSubscriptions = async (): Promise<void> => {};
