/**
 * Options for "Relation avec l'enfant" — stable English-ish keys so admin
 * queries don't break when locale labels change. Labels come from i18n
 * (`dossierForms.responsable.relations.*`).
 *
 * Plain module (no "use client"): server pages can read it too. A server
 * component that imports a value from a client module gets a reference it
 * cannot use, and the page fails to render.
 */
export const RESPONSABLE_RELATIONS = [
  "pere",
  "mere",
  "beau_pere",
  "belle_mere",
  "grand_pere",
  "grand_mere",
  "frere",
  "soeur",
  "oncle",
  "tante",
  "cousin",
  "tuteur",
  "non_defini",
] as const;
export type ResponsableRelation = (typeof RESPONSABLE_RELATIONS)[number];

export function isResponsableRelation(v: string): v is ResponsableRelation {
  return (RESPONSABLE_RELATIONS as readonly string[]).includes(v);
}
