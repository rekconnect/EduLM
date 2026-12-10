/**
 * Placeholder e-mail addresses for parents who have none.
 *
 * `User.email` is required (and unique per school), so a parent created
 * without an address still needs one. Two kinds exist:
 *  - the Dars import's `dars-parent-<id>@import.lyceemontaigne.local`;
 *  - the Parents console's "Créer une famille" flow, when the school leaves
 *    the e-mail empty: `sans-email.<random>@sans-email.invalid`.
 *
 * Both sit on reserved top-level domains, so `isEmailable` (messaging) never
 * sends to them. Screens and reports show them as "no e-mail".
 */

const PLACEHOLDER_SUFFIXES = ["@import.lyceemontaigne.local", "@sans-email.invalid"] as const;

/** True for an address that stands in for "this parent has no e-mail". */
export function isPlaceholderEmail(email: string | null | undefined): boolean {
  if (!email) return false;
  const e = email.trim().toLowerCase();
  return PLACEHOLDER_SUFFIXES.some((s) => e.endsWith(s));
}

/** The real address, or "" when it is a placeholder. */
export function realEmailOrEmpty(email: string | null | undefined): string {
  return email && !isPlaceholderEmail(email) ? email : "";
}

/** Prisma filter matching placeholder addresses (for counts). */
export const PLACEHOLDER_EMAIL_FILTERS = PLACEHOLDER_SUFFIXES.map((s) => ({
  email: { endsWith: s },
}));

/** A fresh placeholder address for a parent created without an e-mail. */
export function makePlaceholderEmail(): string {
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
  let rand = "";
  for (let i = 0; i < 12; i++) {
    rand += alphabet[Math.floor(Math.random() * alphabet.length)]!;
  }
  return `sans-email.${rand}@sans-email.invalid`;
}
