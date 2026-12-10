/**
 * Which parents a child created from a family file is linked to.
 *
 * Pure: the page (to pre-tick the boxes) and the action (to check what was
 * sent) both run it on the same rows, read inside the school's tenant.
 */

export type FamilyParentRow = {
  guardianId: string;
  userId: string;
  relation: string | null;
  /** When the account was created: the family's first parent carries the code. */
  createdAt: Date;
  customAnswers: unknown;
  /** Children of this family for whom this parent is the parent principal. */
  principalOf: number;
};

/** "Père" and "pere" are the same relation (imported rows carry accents). */
export function relationKey(r: string | null | undefined): string {
  return (r ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .trim()
    .toLowerCase();
}

/** Dars "Actuel(le)" unticked: a former spouse still recorded under the code. */
function isFormerSpouse(row: FamilyParentRow): boolean {
  const ca = row.customAnswers;
  const v =
    ca && typeof ca === "object" && !Array.isArray(ca)
      ? String((ca as Record<string, unknown>).actuel ?? "").toLowerCase()
      : "";
  return v === "no" || v === "non" || v === "false";
}

export type NewChildParents = {
  /** The parent principal of the new child: the one who carries the code. */
  principalId: string | null;
  /** Parents ticked by default (the principal included). */
  preselected: string[];
};

/**
 * The parent principal is the one already principal for the family's other
 * children (the code carrier), a former spouse excepted; in a family with no
 * child yet, the parent created first — the one "Créer une famille" started
 * with.
 *
 * Ticked by default: the principal, plus one parent of each other relation —
 * the current spouse rather than a former one when the code holds both (a
 * second marriage, as Dars records it). The admin can change the ticks.
 */
export function planNewChildParents(rows: readonly FamilyParentRow[]): NewChildParents {
  if (rows.length === 0) return { principalId: null, preselected: [] };
  const byAge = [...rows].sort(
    (a, b) =>
      a.createdAt.getTime() - b.createdAt.getTime() ||
      a.guardianId.localeCompare(b.guardianId),
  );
  // A former spouse (Dars "Actuel(le)" unticked) never carries a new child's
  // code, even when she is principal of the older children.
  const current = byAge.filter((r) => !isFormerSpouse(r));
  const pool = current.length > 0 ? current : byAge;
  // Stable sort: among equals, the older account wins.
  const mostPrincipal = [...pool].sort((a, b) => b.principalOf - a.principalOf)[0]!;
  const principal = mostPrincipal.principalOf > 0 ? mostPrincipal : pool[0]!;
  const preselected = [principal.guardianId];
  const taken = new Set([relationKey(principal.relation)]);
  const ordered = [
    ...byAge.filter((r) => !isFormerSpouse(r)),
    ...byAge.filter((r) => isFormerSpouse(r)),
  ];
  for (const r of ordered) {
    if (r.guardianId === principal.guardianId) continue;
    const key = relationKey(r.relation);
    if (!key || taken.has(key)) continue;
    taken.add(key);
    preselected.push(r.guardianId);
  }
  return { principalId: principal.guardianId, preselected };
}
