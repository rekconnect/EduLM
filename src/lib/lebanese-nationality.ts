/**
 * "Nationalité libanaise : oui" means the responsable's Nationalité 1 is
 * Lebanese. The admin Identité form shows it locked, and the server stores it
 * so whatever the browser sends.
 */

/** The Lebanese entry of the nationality list (`NATIONALITIES_FR`). */
export const LEBANESE_NATIONALITY = "Libanaise";

/** Any spelling of the Lebanese nationality ("Libanaise", "libanais"…). */
export function isLebaneseNationality(value: string | null | undefined): boolean {
  return /liban/i.test(value ?? "");
}

/**
 * Nationalities 1 and 2 of a Lebanese responsable: Lebanese first, and the
 * other nationality kept rather than lost — the one that was in Nationalité 1
 * moves to Nationalité 2 when that slot is free or held the Lebanese one.
 *
 * `null` when both slots hold another nationality: Lebanese plus two others
 * do not fit in two slots, and dropping one is a person's decision.
 */
export function lebaneseFirst(
  nationality1: string,
  nationality2: string,
): { nationality1: string; nationality2: string } | null {
  const n1 = nationality1.trim();
  const n2 = nationality2.trim();
  if (isLebaneseNationality(n1)) return { nationality1: n1, nationality2: n2 };
  if (n1 && (!n2 || isLebaneseNationality(n2))) {
    return { nationality1: LEBANESE_NATIONALITY, nationality2: n1 };
  }
  if (n1 && n2) return null;
  // Nationalité 1 empty: the Lebanese one moves up rather than appear twice.
  return {
    nationality1: LEBANESE_NATIONALITY,
    nationality2: isLebaneseNationality(n2) ? "" : n2,
  };
}
