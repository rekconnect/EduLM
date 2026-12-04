import { getTranslations } from "next-intl/server";
import { PageHeader } from "@/components/shell/page-header";
import { Card, CardBody } from "@/components/ui/card";
import { db } from "@/lib/db";
import { withModuleSession } from "@/lib/permissions";
import { loadStudentCreateConfig } from "../../settings/_actions";
import { createStudent } from "../_actions";
import { StudentForm } from "../_form";

export default async function NewStudentPage() {
  return withModuleSession("eleves", "write", async () => {
    const t = await getTranslations("students");
    const tCommon = await getTranslations("common");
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

    return (
      <main className="mx-auto max-w-2xl px-6 py-10">
        <PageHeader title={t("newTitle")} />
        <Card>
          <CardBody>
            <StudentForm
              action={createStudent}
              submitLabel={tCommon("create")}
              config={config}
              classes={classes}
              classYear={activeYear?.label}
            />
          </CardBody>
        </Card>
      </main>
    );
  });
}
