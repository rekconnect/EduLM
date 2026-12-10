import { getTranslations } from "next-intl/server";
import { PageHeader } from "@/components/shell/page-header";
import { Card, CardBody } from "@/components/ui/card";
import { requireModuleAccess } from "@/lib/permissions";
import { runWithTenant } from "@/lib/tenant-context";
import { db } from "@/lib/db";
import {
  loadEntityFieldsConfig,
  loadParentCreateConfig,
} from "@/app/(app)/settings/_actions";
import { DEFAULT_PARENT_CREATE_CONFIG } from "@/lib/parent-create-config";
import { RESPONSABLE_RELATIONS } from "@/app/(app)/parent/inscriptions/[id]/edit/_section-responsable-lebanese";
import { joinName } from "@/lib/names";
import { CreateParentForm } from "./_form";
import { AttachExistingParent } from "./_attach-existing";

export default async function NewParentPage({
  searchParams,
}: {
  searchParams: Promise<{
    studentId?: string;
    /** "1": "Créer une famille" — this parent carries a new family code. */
    family?: string;
    /** Family file being completed: the new parent joins that code. */
    familyId?: string;
    /** Relation proposed when completing a family (mere by default). */
    relation?: string;
    /** Parent of that family whose file to come back to. */
    from?: string;
  }>;
}) {
  const { user } = await requireModuleAccess("eleves", "write");
  const { studentId, family, familyId, relation, from } = await searchParams;
  // Completing a family from its file: tenant-scoped lookup, so a family of
  // another school shows nothing (the form then falls back to a plain parent).
  const joinFamily =
    familyId && user.tenantId
      ? await runWithTenant({ tenantId: user.tenantId, slug: null }, async () => {
          const found = await db.family.findUnique({
            where: { id: familyId },
            select: {
              id: true,
              code: true,
              guardians: {
                select: {
                  userId: true,
                  relation: true,
                  user: { select: { firstName: true, lastName: true, name: true } },
                },
              },
            },
          });
          return found;
        })
      : null;
  const joinBack =
    joinFamily?.guardians.find((g) => g.userId === from)?.userId ??
    joinFamily?.guardians[0]?.userId ??
    null;
  const joinRelation =
    relation && (RESPONSABLE_RELATIONS as readonly string[]).includes(relation)
      ? relation
      : "mere";
  const createFamilyMode = !joinFamily && family === "1";
  // Reached from a child's page: the new parent will be linked to that child
  // and recorded under its family code. Tenant-scoped lookup, so an id from
  // another school shows nothing and links nothing.
  const linkStudent =
    studentId && user.tenantId
      ? // Awaited INSIDE the callback: a Prisma query only runs when it is
        // awaited, and it must still be in the tenant context at that point
        // (returning the pending query would run it outside and be refused).
        await runWithTenant({ tenantId: user.tenantId, slug: null }, async () => {
          const found = await db.student.findUnique({
            where: { id: studentId },
            select: {
              id: true,
              firstName: true,
              lastName: true,
              family: { select: { code: true } },
            },
          });
          return found;
        })
      : null;
  // Load both configs in parallel:
  //  - parentCreateConfig — drives the form structure (which built-in
  //    fields show, which extras to add)
  //  - parentFieldsConfig — used here only to resolve labels for the
  //    built-in firstName/lastName/email fields (userBoundTo) so the
  //    "Add a parent" form matches the labels admin sees everywhere
  //    else (parent profile preview, edit form, dossier, etc.).
  const [t, createConfig, parentFieldsConfig] = await Promise.all([
    getTranslations("parents"),
    loadParentCreateConfig().catch(() => DEFAULT_PARENT_CREATE_CONFIG),
    loadEntityFieldsConfig("parent"),
  ]);

  // Resolve labels for the three User-bound props. Whichever custom
  // field has `userBoundTo: X` (and is active) provides X's label.
  function labelForBoundProp(
    prop: "firstName" | "lastName" | "email",
  ): string | undefined {
    const f = parentFieldsConfig.fields.find(
      (x) => x.userBoundTo === prop && x.active !== false,
    );
    return f?.label;
  }

  return (
    <main className="mx-auto max-w-2xl space-y-6 px-6 py-10">
      <PageHeader
        title={
          joinFamily
            ? t("joinFamilyTitle", { code: joinFamily.code })
            : createFamilyMode
              ? t("newFamilyTitle")
              : t("newTitle")
        }
      />
      {joinFamily && joinBack ? (
        <Card>
          <CardBody className="space-y-2">
            <h2 className="text-sm font-semibold text-[color:var(--color-foreground)]">
              {t("attachTitle")}
            </h2>
            <p className="text-sm text-[color:var(--color-foreground-muted)]">
              {t("attachLead", { code: joinFamily.code })}
            </p>
            <AttachExistingParent
              familyId={joinFamily.id}
              familyCode={joinFamily.code}
              relation={joinRelation}
              from={joinBack}
            />
          </CardBody>
        </Card>
      ) : null}
      <Card>
        <CardBody>
          {joinFamily ? (
            <h2 className="mb-4 text-sm font-semibold text-[color:var(--color-foreground)]">
              {t("joinFamilyNewAccount")}
            </h2>
          ) : null}
          <CreateParentForm
            family={
              joinFamily && joinBack
                ? {
                    mode: "join",
                    familyId: joinFamily.id,
                    from: joinBack,
                    defaultRelation: joinRelation,
                    note: t("joinFamilyNote", {
                      code: joinFamily.code,
                      parents:
                        joinFamily.guardians
                          .map(
                            (g) =>
                              joinName(g.user.firstName ?? "", g.user.lastName ?? "") ||
                              g.user.name ||
                              "",
                          )
                          .filter(Boolean)
                          .join(", ") || "—",
                    }),
                  }
                : createFamilyMode
                  ? { mode: "create", note: t("newFamilyNote") }
                  : undefined
            }
            linkStudent={
              linkStudent
                ? {
                    id: linkStudent.id,
                    note: linkStudent.family?.code
                      ? t("createLinkedNote", {
                          child: `${linkStudent.lastName} ${linkStudent.firstName}`,
                          code: linkStudent.family.code,
                        })
                      : t("createLinkedNoteNoCode", {
                          child: `${linkStudent.lastName} ${linkStudent.firstName}`,
                        }),
                  }
                : undefined
            }
            config={createConfig}
            labels={{
              firstName: labelForBoundProp("firstName"),
              lastName: labelForBoundProp("lastName"),
              email: labelForBoundProp("email"),
            }}
          />
        </CardBody>
      </Card>
    </main>
  );
}
