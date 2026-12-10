import Link from "next/link";
import { Users, Home, Baby, History, Plus } from "lucide-react";
import { LinkButton } from "@/components/ui/button";
import {
  applyInheritedValues,
  HOUSEHOLD_CATEGORY_NAME,
  type EntityFieldsConfig,
  type FieldDef,
} from "@/lib/entity-fields";
import { EditableGroup } from "@/components/fiche/editable-group";
import { CLASS_FIELD_KEY } from "@/lib/class-field";
import { StudentYearView } from "@/components/fiche/student-year-view";
import { SectionTitle } from "@/components/fiche/section-title";
import { saveGuardianFiche, saveStudentFiche } from "./_fiche-actions";

/**
 * "Fiche famille" mirroring the Dars parent detail: père | mère parallel
 * columns + enfants + historique. Each category is its own EditableGroup —
 * a pencil edits just that block in place (no window change), routing each
 * value to its canonical column or customAnswers.
 */

// ── shaped inputs ──
export type FicheGuardian = {
  guardianId: string;
  userId: string;
  /** Raw relation key (e.g. "pere" / "mere") — drives mother-only fields. */
  relation: string;
  relationLabel: string;
  firstName: string;
  lastName: string;
  email: string;
  phone: string | null;
  nationality1: string | null;
  nationality2: string | null;
  answers: Record<string, string>;
};
export type FicheStudent = {
  id: string;
  firstName: string;
  lastName: string;
  className: string | null;
  yearLabel: string | null;
  status: string;
  answers: Record<string, string>;
  parcours: Array<{
    year: string;
    className: string;
    level: string;
    services: string;
    isActive: boolean;
  }>;
  /** Per-year registration snapshot (Isc_ModifStudents by SYear). */
  registrationByYear: Record<string, Record<string, string>>;
  /**
   * This child's OWN linked parents, père first. A family code can hold two
   * mothers (a remarriage); only these links say which one is the child's.
   */
  parents: Array<{
    guardianId: string;
    relationLabel: string;
    name: string;
    isPrimary: boolean;
    /** Family code of that parent when it is not this family's. */
    otherCode: string | null;
  }>;
};
/** A child linked to the opened parent but recorded under another family code. */
export type OtherCodeChild = {
  id: string;
  firstName: string;
  lastName: string;
  className: string | null;
  code: string | null;
};
export type FicheFamily = {
  code: string;
  addressStreet: string | null;
  addressHood: string | null;
  addressCity: string | null;
  addressCountry: string | null;
  imageRights: { site: boolean | null; book: boolean | null; social: boolean | null; radio: boolean | null };
};

function fieldsIn(config: EntityFieldsConfig, categoryName: string): FieldDef[] {
  const cat = config.categories.find((c) => c.name === categoryName);
  if (!cat) return [];
  return config.fields
    .filter((f) => f.categoryId === cat.id && f.active !== false)
    .sort((a, b) => a.order - b.order);
}

function Panel({ children, className = "" }: { children: React.ReactNode; className?: string }) {
  return (
    <div
      className={
        "rounded-card border border-[color:var(--color-border-subtle)] bg-[color:var(--color-surface-raised)] p-5 shadow-card transition-shadow duration-200 ease-out hover:shadow-[var(--shadow-card-hover)] " +
        className
      }
    >
      {children}
    </div>
  );
}

function Initials({ first, last }: { first: string; last: string }) {
  const i = `${first.charAt(0)}${last.charAt(0)}`.toUpperCase().trim();
  return (
    <div className="flex size-9 shrink-0 items-center justify-center rounded-md bg-[color:var(--color-brand-50)] text-xs font-semibold text-[color:var(--color-brand-700)]">
      {i || "·"}
    </div>
  );
}

// ── main ──
export function FamilyFiche({
  parentConfig,
  studentConfig,
  guardians,
  family,
  currentStudents,
  pastStudents,
  otherCodeChildren = [],
  actions,
}: {
  /**
   * Completing the family from its file (users who may write only): add a
   * parent under this code, add a child under it.
   */
  actions?: {
    addParentHref: string;
    addParentLabel: string;
    addChildHref: string;
    addChildLabel: string;
    /** Shown in an empty slot next to a lone parent. */
    emptyParentHint: string | null;
  };
  parentConfig: EntityFieldsConfig;
  studentConfig: EntityFieldsConfig;
  guardians: FicheGuardian[];
  family: FicheFamily;
  currentStudents: FicheStudent[];
  pastStudents: FicheStudent[];
  otherCodeChildren?: OtherCodeChild[];
}) {
  const pInfo = fieldsIn(parentConfig, "Info générale");
  const pContact = fieldsIn(parentConfig, "Contact");
  const pPro = fieldsIn(parentConfig, "Professionnel");
  const pAdr = fieldsIn(parentConfig, HOUSEHOLD_CATEGORY_NAME);
  const pAr = fieldsIn(parentConfig, "Info Arabe");

  const sInfo = fieldsIn(studentConfig, "Info générale").filter((f) => !f.dossierBoundTo);
  // The class is placed from the student's own page (picker over the active
  // year's classes); a text box here would only re-create the free-text label.
  const sSco = fieldsIn(studentConfig, "Scolarité").filter(
    (f) => !f.dossierBoundTo && f.key !== CLASS_FIELD_KEY,
  );
  const sSrv = fieldsIn(studentConfig, "Services");
  const sAuth = fieldsIn(studentConfig, "Autorisations");

  const parentGroups: Array<{ title: string; fields: FieldDef[]; rtl?: boolean }> = [
    { title: "Info générale", fields: pInfo },
    { title: "Contact", fields: pContact },
    { title: "Professionnel", fields: pPro },
    { title: "Info Arabe", fields: pAr, rtl: true },
  ];
  // Services + Autorisations are now shown year-by-year via StudentYearView
  // (each year from its own source). Identité + Scolarité stay editable.
  void sSrv;
  void sAuth;
  const studentGroups: Array<{ title: string; fields: FieldDef[] }> = [
    { title: "Identité", fields: sInfo },
    { title: "Scolarité", fields: sSco },
  ];

  const boolStr = (b: boolean | null) => (b == null ? "" : b ? "yes" : "no");
  const allParentFields = [...pInfo, ...pContact, ...pPro, ...pAr];
  const buildParentValues = (g: FicheGuardian): Record<string, string> => {
    const ev: Record<string, string> = {};
    for (const f of allParentFields) {
      if (f.userBoundTo === "firstName") ev[f.key] = g.firstName;
      else if (f.userBoundTo === "lastName") ev[f.key] = g.lastName;
      else if (f.userBoundTo === "email") ev[f.key] = g.email;
      else if (f.guardianBoundTo === "phone") ev[f.key] = g.phone ?? "";
      else if (f.guardianBoundTo === "nationality1") ev[f.key] = g.nationality1 ?? "";
      else if (f.guardianBoundTo === "nationality2") ev[f.key] = g.nationality2 ?? "";
      else if (f.familyBoundTo === "imageRightsSite") ev[f.key] = boolStr(family.imageRights.site);
      else if (f.familyBoundTo === "imageRightsBook") ev[f.key] = boolStr(family.imageRights.book);
      else if (f.familyBoundTo === "imageRightsSocial") ev[f.key] = boolStr(family.imageRights.social);
      else if (f.familyBoundTo === "imageRightsRadio") ev[f.key] = boolStr(family.imageRights.radio);
      else ev[f.key] = g.answers[f.key] ?? "";
    }
    return ev;
  };

  const father = guardians[0];
  const addressValues: Record<string, string> = {};
  for (const f of pAdr) {
    if (f.familyBoundTo === "addressStreet") addressValues[f.key] = family.addressStreet ?? "";
    else if (f.familyBoundTo === "addressCity") addressValues[f.key] = family.addressCity ?? "";
    else if (f.familyBoundTo === "addressHood") addressValues[f.key] = family.addressHood ?? "";
    else if (f.familyBoundTo === "addressCountry") addressValues[f.key] = family.addressCountry ?? "";
    else addressValues[f.key] = father?.answers[f.key] ?? "";
  }

  return (
    <div className="space-y-8">
      {/* ───── Parents — père | mère, parallèle ───── */}
      <section>
        <div className="flex items-start justify-between gap-3">
          <SectionTitle icon={Users}>Parents</SectionTitle>
          {actions && !actions.emptyParentHint ? (
            <LinkButton
              href={actions.addParentHref}
              size="sm"
              variant="secondary"
              className="gap-1.5"
            >
              <Plus className="size-3.5" aria-hidden />
              {actions.addParentLabel}
            </LinkButton>
          ) : null}
        </div>
        <div className="grid items-start gap-4 lg:grid-cols-2">
          {guardians.map((g) => {
            const vals = buildParentValues(g);
            // "Actuel(le)" is a mother-only field in Dars (marks the current
            // mother vs a previous spouse). Hide it for the father / others.
            const isMother = g.relation === "mere";
            return (
              <Panel key={g.guardianId} className="space-y-5">
                <div className="flex items-center gap-3 border-b border-[color:var(--color-border-subtle)] pb-4">
                  <Initials first={g.firstName} last={g.lastName} />
                  <div className="min-w-0">
                    <p className="truncate text-base font-semibold text-[color:var(--color-foreground)]">
                      {g.firstName} {g.lastName}
                    </p>
                    <p className="text-xs font-medium text-[color:var(--color-brand-600)]">
                      {g.relationLabel}
                    </p>
                  </div>
                </div>
                {parentGroups.map((grp) => (
                  <EditableGroup
                    key={grp.title}
                    title={grp.title}
                    fields={
                      isMother
                        ? grp.fields
                        : grp.fields.filter((f) => f.key !== "actuel")
                    }
                    rtl={grp.rtl}
                    initialValues={vals}
                    onSave={saveGuardianFiche.bind(null, g.userId)}
                  />
                ))}
              </Panel>
            );
          })}
          {actions?.emptyParentHint ? (
            <div className="flex flex-col items-center justify-center gap-3 rounded-card border border-dashed border-[color:var(--color-border-strong)] p-8 text-center">
              <p className="max-w-xs text-sm text-[color:var(--color-foreground-muted)]">
                {actions.emptyParentHint}
              </p>
              <LinkButton href={actions.addParentHref} size="sm" className="gap-1.5">
                <Plus className="size-3.5" aria-hidden />
                {actions.addParentLabel}
              </LinkButton>
            </div>
          ) : null}
        </div>
      </section>

      {/* ───── Adresse du foyer (partagée) ───── */}
      <section>
        <SectionTitle icon={Home}>Adresse du foyer</SectionTitle>
        <Panel>
          {father ? (
            <EditableGroup
              title="Adresse"
              fields={pAdr}
              initialValues={addressValues}
              onSave={saveGuardianFiche.bind(null, father.userId)}
            />
          ) : (
            <p className="text-sm text-[color:var(--color-foreground-subtle)]">—</p>
          )}
        </Panel>
      </section>

      {/* ───── Enfants ───── */}
      <section>
        <div className="flex items-start justify-between gap-3">
          <SectionTitle icon={Baby}>Enfants</SectionTitle>
          {actions ? (
            <LinkButton
              href={actions.addChildHref}
              size="sm"
              variant="secondary"
              className="gap-1.5"
            >
              <Plus className="size-3.5" aria-hidden />
              {actions.addChildLabel}
            </LinkButton>
          ) : null}
        </div>
        {currentStudents.length === 0 ? (
          <Panel>
            <p className="text-sm text-[color:var(--color-foreground-subtle)]">Aucun enfant inscrit.</p>
          </Panel>
        ) : (
          <div className="space-y-4">
            {currentStudents.map((s) => (
              <Panel key={s.id} className="space-y-5">
                <div className="flex items-center justify-between gap-3 border-b border-[color:var(--color-border-subtle)] pb-3">
                  <div className="flex items-center gap-2.5">
                    <Initials first={s.firstName} last={s.lastName} />
                    <div>
                      <p className="text-sm font-semibold text-[color:var(--color-foreground)]">
                        {s.lastName} {s.firstName}
                      </p>
                      <p className="text-xs text-[color:var(--color-foreground-muted)]">
                        {s.className ?? "—"}
                        {s.yearLabel ? ` · ${s.yearLabel}` : ""}
                      </p>
                      {s.parents.length > 0 ? (
                        <p className="mt-0.5 text-xs text-[color:var(--color-foreground-muted)]">
                          {s.parents.map((p, i) => (
                            <span key={p.guardianId}>
                              {i > 0 ? " · " : ""}
                              {p.relationLabel} :{" "}
                              <span className="font-medium text-[color:var(--color-foreground)]">
                                {p.name}
                              </span>
                              {p.isPrimary ? " (principal)" : ""}
                              {p.otherCode ? ` (code ${p.otherCode})` : ""}
                            </span>
                          ))}
                        </p>
                      ) : null}
                    </div>
                  </div>
                  <span className="inline-flex shrink-0 rounded-full bg-[color:var(--color-success-soft)] px-2 py-0.5 text-xs font-medium text-[color:var(--color-success-soft-fg)]">
                    Inscrit
                  </span>
                </div>
                {studentGroups.map((grp) => (
                  <EditableGroup
                    key={grp.title}
                    title={grp.title}
                    fields={grp.fields}
                    initialValues={s.answers}
                    displayValues={applyInheritedValues(
                      studentConfig.fields,
                      s.answers,
                      father?.answers ?? {},
                    )}
                    onSave={saveStudentFiche.bind(null, s.id)}
                  />
                ))}

                {(s.parcours.length > 0 ||
                  Object.keys(s.registrationByYear).length > 0) && (
                  <StudentYearView
                    parcours={s.parcours}
                    registrationByYear={s.registrationByYear}
                    fallback={s.answers}
                  />
                )}
              </Panel>
            ))}
          </div>
        )}
      </section>

      {/* ───── Enfants d'un autre code famille que ce compte peut voir ─────
          "Enfants" above is the family code's own children. These belong to
          ANOTHER code: this account is merely linked to them, so the parent
          can follow and re-enrol all their children with one login. */}
      {otherCodeChildren.length > 0 && (
        <section>
          <SectionTitle icon={Baby}>Autres enfants accessibles avec ce compte</SectionTitle>
          <Panel>
            <p className="mb-3 text-xs text-[color:var(--color-foreground-muted)]">
              Ces enfants appartiennent à un autre code famille. Ce compte y a
              seulement accès dans l&apos;espace parent.
            </p>
            <ul className="divide-y divide-[color:var(--color-border-subtle)]">
              {otherCodeChildren.map((c) => (
                <li key={c.id} className="flex items-center justify-between gap-3 py-2.5 first:pt-0 last:pb-0">
                  <Link
                    href={`/students/${c.id}`}
                    className="flex items-center gap-2.5 rounded-md outline-none transition-colors duration-150 ease-out hover:underline focus-visible:ring-2 focus-visible:ring-[color:var(--color-border-focus)]"
                  >
                    <Initials first={c.firstName} last={c.lastName} />
                    <span className="text-sm font-medium text-[color:var(--color-foreground)]">
                      {c.lastName} {c.firstName}
                    </span>
                  </Link>
                  <span className="text-xs text-[color:var(--color-foreground-muted)]">
                    {c.className ?? "—"}
                    {c.code ? ` · Code famille ${c.code}` : ""}
                  </span>
                </li>
              ))}
            </ul>
          </Panel>
        </section>
      )}

      {/* ───── Historique ───── */}
      {pastStudents.length > 0 && (
        <section>
          <SectionTitle icon={History}>Historique</SectionTitle>
          <Panel>
            <ul className="divide-y divide-[color:var(--color-border-subtle)]">
              {pastStudents.map((s) => (
                <li key={s.id} className="flex items-center justify-between gap-3 py-2.5 first:pt-0 last:pb-0">
                  <span className="flex items-center gap-2.5">
                    <Initials first={s.firstName} last={s.lastName} />
                    <span className="text-sm font-medium text-[color:var(--color-foreground)]">
                      {s.lastName} {s.firstName}
                    </span>
                  </span>
                  <span className="text-xs text-[color:var(--color-foreground-muted)]">
                    {s.className ?? "—"}
                    {s.yearLabel ? ` · ${s.yearLabel}` : ""}
                  </span>
                </li>
              ))}
            </ul>
          </Panel>
        </section>
      )}
    </div>
  );
}
