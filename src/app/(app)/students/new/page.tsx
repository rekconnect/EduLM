import { getTranslations } from "next-intl/server";
import { PageHeader } from "@/components/shell/page-header";
import { Card, CardBody } from "@/components/ui/card";
import { db } from "@/lib/db";
import { withModuleSession } from "@/lib/permissions";
import { loadStudentCreateConfig } from "../../settings/_actions";
import { createStudent } from "../_actions";
import { StudentForm } from "../_form";
import { loadFamilyParentRows } from "@/lib/family";
import { planNewChildParents } from "@/lib/family-new-child";
import { joinName, splitLegacyName } from "@/lib/names";
import { relationKey } from "@/lib/family-new-child";
import { isResponsableRelation } from "@/lib/responsable-relations";

export default async function NewStudentPage({
  searchParams,
}: {
  /** `familyId` (+ `from`): "Ajouter un enfant" from a family file. */
  searchParams: Promise<{ familyId?: string; from?: string }>;
}) {
  const { familyId, from } = await searchParams;
  return withModuleSession("eleves", "write", async () => {
    const t = await getTranslations("students");
    const tCommon = await getTranslations("common");
    const tDossier = await getTranslations("dossierForms");
    const config = await loadStudentCreateConfig();
    // The class picker offers the classes of the ACTIVE school year: placing
    // the pupil there is what makes them appear in the Élèves list.
    const activeYear = await db.academicYear.findFirst({
      where: { isActive: true },
      select: { label: true },
    });
    const classes = activeYear
      ? await db.class.findMany({
          where: { academicYear: { isActive: true } },
          orderBy: [{ level: "asc" }, { section: "asc" }],
          select: { id: true, name: true },
        })
      : [];

    // From a family file: tenant-scoped lookup (a family of another school
    // shows nothing and the page is the plain "Nouvel élève").
    const family = familyId
      ? await db.family.findUnique({
          where: { id: familyId },
          select: { id: true, code: true },
        })
      : null;
    const familyParents = family ? await loadFamilyParentRows(family.id) : [];
    const plan = planNewChildParents(familyParents);
    const nameOf = (r: (typeof familyParents)[number]) => {
      const legacy = splitLegacyName(r.name);
      return {
        first: r.firstName ?? legacy.firstName,
        last: r.lastName ?? legacy.lastName,
      };
    };
    const principal = familyParents.find((r) => r.guardianId === plan.principalId);
    const back =
      familyParents.find((r) => r.userId === from)?.userId ?? principal?.userId ?? null;
    const familyProp =
      family && principal && back
        ? {
            id: family.id,
            from: back,
            note: t("familyChildNote", { code: family.code }),
            parents: familyParents
              .map((r) => {
                const n = nameOf(r);
                // "Père" (imported) and "pere" are the same key.
                const key = relationKey(r.relation);
                const rel = isResponsableRelation(key)
                  ? tDossier(`responsable.relations.${key}` as never)
                  : (r.relation ?? "");
                return {
                  guardianId: r.guardianId,
                  label: [rel, joinName(n.first, n.last)].filter(Boolean).join(" · ") || "—",
                  principal: r.guardianId === plan.principalId,
                  checked: plan.preselected.includes(r.guardianId),
                };
              })
              .sort((a, b) => Number(b.principal) - Number(a.principal)),
          }
        : undefined;

    return (
      <main className="mx-auto max-w-2xl px-6 py-10">
        <PageHeader
          title={familyProp && family ? t("familyChildTitle", { code: family.code }) : t("newTitle")}
        />
        <Card>
          <CardBody>
            {familyProp && classes.length === 0 ? (
              // From a family file the child is enrolled in a class of the
              // active year: without one, say so instead of a form that
              // cannot be sent.
              <p className="text-sm text-[color:var(--color-foreground-muted)]">
                {t("familyNoClasses")}
              </p>
            ) : (
            <StudentForm
              action={createStudent}
              submitLabel={tCommon("create")}
              config={config}
              classes={classes}
              classYear={activeYear?.label}
              family={familyProp}
              initial={
                familyProp && principal
                  ? { lastName: nameOf(principal).last, status: "ENROLLED" }
                  : undefined
              }
            />
            )}
          </CardBody>
        </Card>
      </main>
    );
  });
}
