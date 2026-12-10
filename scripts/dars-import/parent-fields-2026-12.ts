/**
 * Field-config + data tweaks asked by Raed on 2026-12-04. Each step is opt-in
 * with its own flag, idempotent, and DRY-RUN unless --confirm is given.
 * Prints counts and config identifiers only — never names or answer values.
 *
 *   --nationality3        Add "Nationalité 3" (id = key = nationalite3, same
 *                         options as Nationalité 2, right after it) to the
 *                         PARENT and STUDENT field configs.
 *   --grey-second-mariage On parent field second_mariage, set
 *                         disableIf = situation_famille is "Parents réunis".
 *                         Run only AFTER the code that knows disableIf is
 *                         deployed (older code drops unknown rule keys).
 *   --arabic-sections     (2026-12-10) Move numero/lieu/caza_registre from
 *                         Info générale into Info Arabe and split Info Arabe
 *                         into two sub-titles: "معلومات خاصة" (names + registre)
 *                         and "عنوان" (Arabic address). Run only AFTER the
 *                         code that knows `subheading` is deployed.
 *   --hide-decede         Deactivate the parent field "decede" (active=false;
 *                         the stored answers are kept, reversible in Settings).
 *   --backfill-situation  For families where a parent has decede=yes and no
 *                         guardian has a situation yet: write "Père décédé" /
 *                         "Mère décédée" as situation_famille on every guardian
 *                         of the family whose situation is empty.
 *   --move-nationality3   Students imported with the old English keys
 *                         (customAnswers.nationality2 / nationality3): copy to
 *                         nationalite2 / nationalite3 when those are empty.
 *
 *   npx tsx scripts/dars-import/parent-fields-2026-12.ts --tenant-name="Lycée Montaigne" --nationality3 [--confirm]
 */
import { PrismaClient, Prisma } from "@prisma/client";
import { parseFlags, resolveTenant } from "./lib/tenant.js";

const prisma = new PrismaClient();
const has = (f: string) => process.argv.includes(f);
const CONFIRM = has("--confirm");

type Cat = { id: string; name: string };
type Field = {
  id?: string;
  key?: string;
  label?: string;
  type?: string;
  categoryId?: string;
  order?: number;
  active?: boolean;
  options?: string[];
} & Record<string, unknown>;
type Config = { categories: Cat[]; fields: Field[] } & Record<string, unknown>;
const keyOf = (f: Field) => f.key ?? f.id ?? "";
const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? { ...(v as Record<string, unknown>) } : {};

function addNationality3(cfg: Config, entity: string, after: string, log: string[]) {
  if (cfg.fields.some((f) => keyOf(f) === "nationalite3")) {
    log.push(`${entity}: nationalite3 déjà présent`);
    return false;
  }
  const anchor = cfg.fields.find((f) => keyOf(f) === after);
  if (!anchor) throw new Error(`${entity}: champ ${after} introuvable`);
  // Whole-number positions only (Settings refuses fractions): make room right
  // after the anchor by moving the later fields of its category down by one.
  const at = Math.round(anchor.order ?? 0) + 1;
  let shifted = 0;
  for (const f of cfg.fields) {
    if (f.categoryId === anchor.categoryId && f !== anchor && (f.order ?? 0) >= at) {
      f.order = Math.round(f.order ?? 0) + 1;
      shifted++;
    }
  }
  cfg.fields.push({
    id: "nationalite3",
    key: "nationalite3",
    label: "Nationalité 3",
    type: anchor.type ?? "select",
    options: Array.isArray(anchor.options) ? [...anchor.options] : undefined,
    required: false,
    active: true,
    categoryId: anchor.categoryId,
    order: at,
  });
  log.push(`${entity}: nationalite3 ajouté après ${after} (order ${at}, ${shifted} champ(s) décalé(s), ${anchor.options?.length ?? 0} options)`);
  return true;
}

async function main() {
  const { tenantName } = parseFlags();
  const tenant = await resolveTenant(prisma, tenantName);
  const t = await prisma.tenant.findUnique({
    where: { id: tenant.id },
    select: { parentFieldsConfig: true, studentFieldsConfig: true },
  });
  const parentCfg = t?.parentFieldsConfig as unknown as Config;
  const studentCfg = t?.studentFieldsConfig as unknown as Config;
  if (!parentCfg?.fields || !studentCfg?.fields) throw new Error("configs illisibles");
  const log: string[] = [];
  let parentDirty = false;
  let studentDirty = false;

  if (has("--nationality3")) {
    parentDirty = addNationality3(parentCfg, "parent", "nationalite2", log) || parentDirty;
    studentDirty = addNationality3(studentCfg, "student", "nationalite2", log) || studentDirty;
  }

  if (has("--grey-second-mariage")) {
    const f = parentCfg.fields.find((x) => keyOf(x) === "second_mariage");
    const src = parentCfg.fields.find((x) => keyOf(x) === "situation_famille");
    if (!f || !src) throw new Error("second_mariage ou situation_famille introuvable");
    if (!(src.options ?? []).includes("Parents réunis")) throw new Error('option "Parents réunis" introuvable');
    const rule = { fieldId: src.id ?? "situation_famille", equalsAny: ["Parents réunis"] };
    if (JSON.stringify(f.disableIf) === JSON.stringify(rule)) log.push("second_mariage: déjà grisé si Parents réunis");
    else {
      f.disableIf = rule;
      parentDirty = true;
      log.push(`second_mariage: disableIf = ${JSON.stringify(rule)}`);
    }
  }

  if (has("--arabic-sections")) {
    // Info Arabe in two sub-titled groups; the registre trio moves in from
    // Info générale. Never into "Adresse" (that one is copied to every parent).
    const arabe = parentCfg.categories.find((c) => c.id === "cat_info_arabe");
    if (!arabe) throw new Error("catégorie cat_info_arabe introuvable");
    const PERSO = "معلومات خاصة";
    const ADRESSE = "عنوان";
    const layout: Array<[string, string | undefined]> = [
      ["prenom_ar", PERSO],
      ["nom_ar", PERSO],
      ["nom_pere_ar", PERSO],
      ["caza_registre", PERSO],
      ["numero_registre", PERSO],
      ["lieu_registre", PERSO],
      ["adresse_rue_ar", ADRESSE],
      ["adresse_immeuble_ar", ADRESSE],
      ["adresse_village_ar", ADRESSE],
      ["adresse_qaza_ar", ADRESSE],
      ["adresse_place_ar", ADRESSE], // inactive today; stays inactive
    ];
    let moved = 0;
    let touched = 0;
    layout.forEach(([key, sub], i) => {
      const f = parentCfg.fields.find((x) => keyOf(x) === key);
      if (!f) {
        if (key !== "adresse_place_ar") throw new Error(`champ ${key} introuvable`);
        return;
      }
      if (f.categoryId !== arabe.id) moved++;
      if (f.categoryId !== arabe.id || f.order !== i || f.subheading !== sub) touched++;
      f.categoryId = arabe.id;
      f.order = i;
      if (sub) f.subheading = sub;
      else delete f.subheading;
    });
    // Anything else already in Info Arabe goes after, keeping its order.
    const listed = new Set(layout.map(([k]) => k));
    const rest = parentCfg.fields
      .filter((f) => f.categoryId === arabe.id && !listed.has(keyOf(f)))
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    rest.forEach((f, j) => {
      if (f.order !== layout.length + j) touched++;
      f.order = layout.length + j;
    });
    if (touched === 0) log.push("info arabe: déjà en deux sous-titres");
    else {
      parentDirty = true;
      log.push(`info arabe: ${moved} champ(s) registre déplacé(s) depuis Info générale, ${touched} champ(s) mis à jour, ${rest.length} autre(s) placé(s) après`);
    }
  }

  if (has("--hide-decede")) {
    const f = parentCfg.fields.find((x) => keyOf(x) === "decede");
    if (!f) log.push("decede: absent");
    else if (f.active === false) log.push("decede: déjà désactivé");
    else {
      f.active = false;
      parentDirty = true;
      log.push("decede: active=false (valeurs conservées)");
    }
  }

  // ---- data steps -------------------------------------------------------
  const userWrites: Array<{ id: string; customAnswers: Record<string, unknown> }> = [];
  if (has("--backfill-situation")) {
    const guardians = await prisma.guardian.findMany({
      where: { tenantId: tenant.id, familyId: { not: null } },
      select: { familyId: true, relation: true, user: { select: { id: true, customAnswers: true } } },
    });
    const byFamily = new Map<string, typeof guardians>();
    for (const g of guardians) {
      const list = byFamily.get(g.familyId!) ?? [];
      list.push(g);
      byFamily.set(g.familyId!, list);
    }
    let families = 0;
    let ambiguous = 0;
    for (const members of byFamily.values()) {
      const dead = members.filter((g) => str(obj(g.user.customAnswers).decede) === "yes");
      if (dead.length === 0) continue;
      if (members.some((g) => str(obj(g.user.customAnswers).situation_famille))) continue;
      const relations = new Set(dead.map((g) => g.relation));
      const value =
        relations.size === 1 && relations.has("pere")
          ? "Père décédé"
          : relations.size === 1 && relations.has("mere")
            ? "Mère décédée"
            : null;
      if (!value) {
        ambiguous++;
        continue;
      }
      families++;
      for (const g of members) {
        const ca = obj(g.user.customAnswers);
        ca.situation_famille = value;
        userWrites.push({ id: g.user.id, customAnswers: ca });
      }
    }
    log.push(`situation: ${families} famille(s), ${userWrites.length} parent(s) à compléter; ${ambiguous} famille(s) ambiguës laissées telles quelles`);
  }

  const studentWrites: Array<{ id: string; customAnswers: Record<string, unknown> }> = [];
  if (has("--move-nationality3")) {
    const students = await prisma.student.findMany({
      where: { tenantId: tenant.id },
      select: { id: true, customAnswers: true },
    });
    let n2 = 0;
    let n3 = 0;
    for (const s of students) {
      const ca = obj(s.customAnswers);
      let dirty = false;
      if (str(ca.nationality2) && !str(ca.nationalite2)) { ca.nationalite2 = str(ca.nationality2); n2++; dirty = true; }
      if (str(ca.nationality3) && !str(ca.nationalite3)) { ca.nationalite3 = str(ca.nationality3); n3++; dirty = true; }
      if (dirty) studentWrites.push({ id: s.id, customAnswers: ca });
    }
    log.push(`élèves: ${n2} nationalité 2 et ${n3} nationalité 3 recopiées vers les clés du fiche (${studentWrites.length} élève(s))`);
  }

  console.log(log.map((l) => "  " + l).join("\n") || "  (aucune étape choisie)");
  if (!CONFIRM) {
    console.log("\nDry-run. --confirm pour écrire.");
    return;
  }
  await prisma.$transaction(async (tx) => {
    if (parentDirty || studentDirty) {
      await tx.tenant.update({
        where: { id: tenant.id },
        data: {
          ...(parentDirty ? { parentFieldsConfig: parentCfg as unknown as Prisma.InputJsonValue } : {}),
          ...(studentDirty ? { studentFieldsConfig: studentCfg as unknown as Prisma.InputJsonValue } : {}),
        },
      });
    }
    for (const w of userWrites) {
      await tx.user.update({ where: { id: w.id }, data: { customAnswers: w.customAnswers as Prisma.InputJsonValue } });
    }
    for (const w of studentWrites) {
      await tx.student.update({ where: { id: w.id }, data: { customAnswers: w.customAnswers as Prisma.InputJsonValue } });
    }
  }, { timeout: 300_000, maxWait: 20_000 });
  console.log("✓ Écrit.");
}
main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
