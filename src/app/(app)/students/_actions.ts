"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db, unscopedDb } from "@/lib/db";
import { requireModuleAccess } from "@/lib/permissions";
import { runWithTenant } from "@/lib/tenant-context";
import { restartSignupCountdownFor } from "@/lib/signup-retention";
import { parseStudentCreateConfig } from "@/lib/student-create-config";
import { CLASS_FIELD_KEY } from "@/lib/class-field";
import { assignKidCode, loadFamilyParentRows } from "@/lib/family";
import { planNewChildParents } from "@/lib/family-new-child";
import {
  PROVENANCE_SELECT,
  hasProvenance,
  isStaffDomainEmail,
  staffDomainsFor,
} from "@/lib/staff-identity";

const STATUSES = ["PROSPECT", "ENROLLED", "WITHDRAWN", "GRADUATED"] as const;
const GENDERS = ["MALE", "FEMALE", "OTHER"] as const;

const optionalTrimmed = (max: number) =>
  z
    .string()
    .max(max)
    .optional()
    .transform((v) => (v && v.trim() !== "" ? v.trim() : null));

const studentSchema = z.object({
  firstName: z.string().trim().min(1).max(80),
  lastName: z.string().trim().min(1).max(80),
  dob: z
    .string()
    .trim()
    .optional()
    .transform((v) => (v && v !== "" ? new Date(v) : null))
    .refine((v) => v === null || !Number.isNaN(v.getTime()), { message: "Invalid date" }),
  status: z.enum(STATUSES),
  gender: z
    .string()
    .optional()
    .transform((v) => (v && (GENDERS as readonly string[]).includes(v) ? v : null))
    .pipe(z.enum(GENDERS).nullable()),
  nationality: optionalTrimmed(80),
  placeOfBirth: optionalTrimmed(120),
  address: optionalTrimmed(200),
  city: optionalTrimmed(80),
  postalCode: optionalTrimmed(20),
  country: optionalTrimmed(80),
  previousSchool: optionalTrimmed(160),
  emergencyContact: optionalTrimmed(200),
  internalNotes: optionalTrimmed(4000),
});

type StudentInput = z.input<typeof studentSchema>;

export type StudentFormState = {
  errors?: Partial<Record<keyof StudentInput | "classId", string>>;
  formError?: string;
};

const FIELDS = [
  "firstName",
  "lastName",
  "dob",
  "status",
  "gender",
  "nationality",
  "placeOfBirth",
  "address",
  "city",
  "postalCode",
  "country",
  "previousSchool",
  "emergencyContact",
  "internalNotes",
] as const;

function parseForm(formData: FormData) {
  const raw: Record<string, string> = {};
  for (const f of FIELDS) {
    raw[f] = String(formData.get(f) ?? "");
  }
  return studentSchema.safeParse(raw);
}

function zodToState(error: z.ZodError): StudentFormState {
  const flat = z.flattenError(error).fieldErrors as Record<string, string[] | undefined>;
  const errors: StudentFormState["errors"] = {};
  for (const [k, v] of Object.entries(flat)) {
    if (v && v.length > 0) {
      (errors as Record<string, string>)[k] = v[0]!;
    }
  }
  return { errors };
}

export async function createStudent(
  _prev: StudentFormState,
  formData: FormData,
): Promise<StudentFormState> {
  const { user } = await requireModuleAccess("eleves", "write");
  const tenantId = user.tenantId;
  if (!tenantId) return { formError: "No tenant" };
  const parsed = parseForm(formData);
  if (!parsed.success) return zodToState(parsed.error);

  // Pull any admin-configured custom fields ("Add a student" config) out of
  // the form and stash them in Student.customAnswers, keyed by field.key.
  const tenantRow = await unscopedDb().tenant.findUnique({
    where: { id: tenantId },
    select: { studentCreateFieldsConfig: true },
  });
  const cfg = parseStudentCreateConfig(tenantRow?.studentCreateFieldsConfig);
  const customAnswers: Record<string, string> = {};
  for (const f of cfg.fields) {
    if (f.active === false) continue;
    const v = String(formData.get(f.key) ?? "").trim();
    if (v) customAnswers[f.key] = v;
  }
  // Nationalities 2 and 3 are standard create-form fields with no Student
  // column: they go to customAnswers under the keys the student fiche, the
  // reports and the Dars import use ("nationalite2" / "nationalite3").
  const nat2 = String(formData.get("nationality2") ?? "").trim();
  if (nat2) customAnswers["nationalite2"] = nat2;
  const nat3 = String(formData.get("nationality3") ?? "").trim();
  if (nat3) customAnswers["nationalite3"] = nat3;

  // "Ajouter un enfant" from a family file: the child goes under that family
  // code, enrolled in a class, linked to the ticked parents of the family.
  const familyId = String(formData.get("familyId") ?? "").trim();
  const returnToUserId = String(formData.get("from") ?? "").trim();
  const tickedParents = new Set(
    formData.getAll("parentId").map((v) => String(v).trim()).filter(Boolean),
  );

  // Class picker: the pupil is placed in a class of the ACTIVE year at creation
  // (a real Enrollment), which is what makes them show up in the Élèves list.
  const classId = String(formData.get("classId") ?? "").trim();
  if (!classId && (cfg.builtin.classId === "required" || familyId)) {
    return { errors: { classId: "required" } };
  }

  let newId: string | undefined;
  let classError = false;
  let familyMissing = false;
  let staffLocked = false;
  let redirectTo = "";
  await runWithTenant({ tenantId, slug: null }, async () => {
    // Tenant-scoped: a family of another school is not found.
    const family = familyId
      ? await db.family.findUnique({ where: { id: familyId }, select: { id: true } })
      : null;
    if (familyId && !family) {
      familyMissing = true;
      return;
    }
    // Who the child is linked to: the parent principal (the code carrier,
    // decided here, never by the form) and the ticked parents of THIS family.
    const familyParents = family ? await loadFamilyParentRows(family.id) : [];
    const { principalId } = planNewChildParents(familyParents);
    // A child link vouches for an account (staff-hat provenance, sign-in
    // checks). Like linking from a child's page, only a SCHOOL_ADMIN may link
    // a staff identity or an unproven account on a staff domain.
    const locked = new Set<string>();
    if (family && user.role !== "SCHOOL_ADMIN" && familyParents.length > 0) {
      const domains = await staffDomainsFor(tenantId);
      const people = await db.user.findMany({
        where: { id: { in: familyParents.map((r) => r.userId) } },
        select: { id: true, email: true, staffRole: true, ...PROVENANCE_SELECT },
      });
      for (const p of people) {
        if (
          p.staffRole != null ||
          (!hasProvenance(p) && isStaffDomainEmail(p.email, domains))
        ) {
          locked.add(p.id);
        }
      }
    }
    const principalRow = familyParents.find((r) => r.guardianId === principalId);
    if (principalRow && locked.has(principalRow.userId)) {
      staffLocked = true;
      return;
    }
    const links = family
      ? familyParents
          .filter((r) => r.guardianId === principalId || tickedParents.has(r.guardianId))
          .filter((r) => !locked.has(r.userId))
          .map((r) => ({ guardianId: r.guardianId, isPrimary: r.guardianId === principalId }))
      : [];
    let placement: { classId: string; academicYearId: string } | null = null;
    if (classId) {
      const klass = await db.class.findFirst({
        where: { id: classId, academicYear: { isActive: true } },
        select: { id: true, academicYearId: true },
      });
      if (!klass) {
        classError = true;
        return;
      }
      placement = { classId: klass.id, academicYearId: klass.academicYearId };
    }
    const created = await db.student.create({
      data: {
        tenantId,
        ...parsed.data,
        // From a family file the child is enrolled (the class is required).
        ...(family ? { status: "ENROLLED" as const, familyId: family.id } : {}),
        ...(Object.keys(customAnswers).length > 0 ? { customAnswers } : {}),
        // Same write as the student: both exist or neither does.
        ...(placement ? { enrollments: { create: { tenantId, ...placement } } } : {}),
        ...(links.length > 0 ? { guardianLinks: { create: links } } : {}),
      },
      select: { id: true },
    });
    newId = created.id;
    if (family) {
      const back =
        familyParents.find((r) => r.userId === returnToUserId)?.userId ??
        familyParents.find((r) => r.guardianId === principalId)?.userId;
      redirectTo = back ? `/admin/parents/${back}` : "";
    }
  });
  if (familyMissing) return { formError: "no-family" };
  if (staffLocked) return { formError: "staff-locked" };
  if (classError) return { errors: { classId: "invalid" } };

  // Its child code: family code + next sibling number (6001, 6002…).
  if (familyId && newId) {
    try {
      await assignKidCode(newId);
    } catch (err) {
      console.error("[createStudent] child code failed", err);
    }
  }

  revalidatePath("/students");
  if (redirectTo) {
    revalidatePath(redirectTo);
    redirect(redirectTo);
  }
  redirect(`/students/${newId}`);
}

export async function updateStudent(
  id: string,
  _prev: StudentFormState,
  formData: FormData,
): Promise<StudentFormState> {
  const { user } = await requireModuleAccess("eleves", "write");
  const tenantId = user.tenantId;
  if (!tenantId) return { formError: "No tenant" };
  const parsed = parseForm(formData);
  if (!parsed.success) return zodToState(parsed.error);

  await runWithTenant({ tenantId, slug: null }, async () => {
    await db.student.update({
      where: { id },
      data: parsed.data,
    });
  });

  revalidatePath("/students");
  revalidatePath(`/students/${id}`);
  redirect(`/students/${id}`);
}

export async function deleteStudent(id: string) {
  const { user } = await requireModuleAccess("eleves", "full");
  const tenantId = user.tenantId;
  if (!tenantId) return;
  await runWithTenant({ tenantId, slug: null }, async () => {
    // The student's child links cascade and its family may be left without
    // any student: the parents it confirmed (through a link, or simply by
    // sharing its family) can become "abandoned sign-ups" again. They get a
    // fresh, full automatic-deletion countdown instead of being due the same
    // night. Done BEFORE the delete: if it fails, nothing is deleted.
    const affected = await db.user.findMany({
      where: {
        role: "PARENT",
        guardianProfile: {
          OR: [
            { childLinks: { some: { studentId: id } } },
            { family: { students: { some: { id } } } },
          ],
        },
      },
      select: { id: true },
    });
    await restartSignupCountdownFor(
      tenantId,
      affected.map((u) => u.id),
    );
    await db.student.delete({ where: { id } });
  });
  revalidatePath("/students");
  redirect("/students");
}

/**
 * Inline save of the built-in identity columns from the student fiche (the
 * "Identité" section's pencil) — same read-only + pencil UX as the custom
 * categories, instead of an always-open form. Returns {ok} for the client.
 */
export async function saveStudentIdentity(
  studentId: string,
  values: Record<string, string>,
): Promise<{ ok: boolean; error?: string }> {
  const { user } = await requireModuleAccess("eleves", "write");
  const tenantId = user.tenantId;
  if (!tenantId) return { ok: false, error: "no-tenant" };
  const parsed = studentSchema.safeParse(values);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues[0]?.message ?? "invalid" };
  }
  return runWithTenant({ tenantId, slug: null }, async () => {
    await db.student.update({ where: { id: studentId }, data: parsed.data });
    revalidatePath(`/students/${studentId}`);
    return { ok: true };
  });
}

/**
 * Inline per-category save from the student fiche (EditableGroup). Merges the
 * submitted values into Student.customAnswers by key, like the parent fiche's
 * saveStudentFiche, but revalidates the student detail page.
 */
export async function saveStudentFicheFields(
  studentId: string,
  values: Record<string, string>,
): Promise<{ ok: boolean; error?: string }> {
  const { user } = await requireModuleAccess("eleves", "write");
  const tenantId = user.tenantId;
  if (!tenantId) return { ok: false, error: "no-tenant" };

  return runWithTenant({ tenantId, slug: null }, async () => {
    const st = await db.student.findUnique({
      where: { id: studentId },
      select: { customAnswers: true },
    });
    if (!st) return { ok: false, error: "not-found" };
    const answers: Record<string, unknown> =
      st.customAnswers && typeof st.customAnswers === "object"
        ? { ...(st.customAnswers as Record<string, unknown>) }
        : {};
    // "Classe" is not a free answer: it carries a class id and moves the pupil
    // to that class of the active year (or out of it when emptied).
    const { [CLASS_FIELD_KEY]: classValue, ...plain } = values;
    for (const [k, v] of Object.entries(plain)) answers[k] = (v ?? "").trim();

    let classChanged = false;
    if (classValue !== undefined) {
      const wanted = classValue.trim();
      const activeYear = await db.academicYear.findFirst({
        where: { isActive: true },
        select: { id: true },
      });
      if (activeYear) {
        const current = await db.enrollment.findFirst({
          where: { studentId, academicYearId: activeYear.id },
          select: { classId: true },
        });
        if (wanted) {
          const klass = await db.class.findFirst({
            where: { id: wanted, academicYearId: activeYear.id },
            select: { id: true, name: true },
          });
          if (!klass) return { ok: false, error: "class-not-found" };
          if (current?.classId !== klass.id) {
            await db.enrollment.upsert({
              where: { studentId_academicYearId: { studentId, academicYearId: activeYear.id } },
              update: { classId: klass.id },
              create: { tenantId, studentId, classId: klass.id, academicYearId: activeYear.id },
            });
            classChanged = true;
          }
          // Keep the flat copy that exports and reports read in step.
          answers[CLASS_FIELD_KEY] = klass.name;
        } else if (current) {
          await db.enrollment.deleteMany({
            where: { studentId, academicYearId: activeYear.id },
          });
          delete answers[CLASS_FIELD_KEY];
          classChanged = true;
        }
      }
    }

    await db.student.update({
      where: { id: studentId },
      data: { customAnswers: answers },
    });
    revalidatePath(`/students/${studentId}`);
    revalidatePath("/admin/parents", "layout");
    if (classChanged) revalidatePath("/students");
    return { ok: true };
  });
}

/**
 * Inline per-YEAR save from the student fiche's year-aware view
 * (StudentYearView). Authorizations and the transport mode are stored per
 * academic year inside customAnswers.registration_by_year[<year>], so editing
 * them merges into THAT year's object — never the single value (which gets
 * polluted by the latest in-progress re-registration draft). An empty value
 * clears the key for that year.
 */
export async function saveStudentRegistrationYear(
  studentId: string,
  year: string,
  fields: Record<string, string>,
): Promise<{ ok: boolean; error?: string }> {
  const { user } = await requireModuleAccess("eleves", "write");
  const tenantId = user.tenantId;
  if (!tenantId) return { ok: false, error: "no-tenant" };

  return runWithTenant({ tenantId, slug: null }, async () => {
    const st = await db.student.findUnique({
      where: { id: studentId },
      select: { customAnswers: true },
    });
    if (!st) return { ok: false, error: "not-found" };
    const answers: Record<string, unknown> =
      st.customAnswers && typeof st.customAnswers === "object"
        ? { ...(st.customAnswers as Record<string, unknown>) }
        : {};

    let byYear: Record<string, Record<string, string>> = {};
    if (typeof answers.registration_by_year === "string") {
      try {
        byYear = JSON.parse(answers.registration_by_year) as Record<
          string,
          Record<string, string>
        >;
      } catch {
        byYear = {};
      }
    }
    // svc_collation / svc_cantine are special: they also drive the BILLING
    // tokens (services_by_year) so the Cantine module and the fiche stay in
    // sync — editable from the dossier now that manual registration exists.
    const { svc_collation, svc_cantine, ...regFields } = fields;

    const current: Record<string, string> = { ...(byYear[year] ?? {}) };
    for (const [k, v] of Object.entries(regFields)) {
      const t = (v ?? "").trim();
      if (t === "") delete current[k];
      else current[k] = t;
    }
    // Mirror the restauration choices into the registration answers too
    // (the display for non-enrolled years reads these keys).
    if (svc_collation === "yes" || svc_collation === "no") current.collations = svc_collation;
    if (svc_cantine === "yes" || svc_cantine === "no") current.repas_chaud = svc_cantine;
    byYear[year] = current;
    answers.registration_by_year = JSON.stringify(byYear);

    if (svc_collation === "yes" || svc_collation === "no" || svc_cantine === "yes" || svc_cantine === "no") {
      let sby: Record<string, string> = {};
      if (typeof answers.services_by_year === "string") {
        try {
          sby = JSON.parse(answers.services_by_year) as Record<string, string>;
        } catch { /* ignore */ }
      }
      let tokens = (sby[year] ?? "")
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean);
      if (svc_collation === "yes" && !tokens.includes("Collation")) tokens.push("Collation");
      if (svc_collation === "no") tokens = tokens.filter((t) => t !== "Collation");
      if (svc_cantine === "yes" && !tokens.includes("Cantine")) tokens.push("Cantine");
      if (svc_cantine === "no") tokens = tokens.filter((t) => t !== "Cantine");
      sby[year] = tokens.join(", ");
      answers.services_by_year = JSON.stringify(sby);
    }

    await db.student.update({
      where: { id: studentId },
      data: { customAnswers: answers },
    });
    revalidatePath(`/students/${studentId}`);
    revalidatePath("/cantine");
    return { ok: true };
  });
}

/**
 * Save the family's "personnes autorisées à récupérer l'élève" + emergency
 * contacts. The list is stored on the anchor guardian's User.customAnswers
 * (imported from Dars per parent) and shown on every child's fiche, so editing
 * from one child updates the whole family.
 */
export async function saveAuthorizedPersons(
  studentId: string,
  userId: string,
  persons: Array<{ relation: string; name: string; phone: string; emergency: boolean }>,
): Promise<{ ok: boolean; error?: string }> {
  const { user } = await requireModuleAccess("eleves", "write");
  const tenantId = user.tenantId;
  if (!tenantId) return { ok: false, error: "no-tenant" };

  const clean = persons
    .map((p) => ({
      relation: String(p.relation ?? "").trim().slice(0, 120),
      name: String(p.name ?? "").trim().slice(0, 160),
      phone: String(p.phone ?? "").trim().slice(0, 40),
      emergency: !!p.emergency,
    }))
    .filter((p) => p.name)
    .slice(0, 50);

  return runWithTenant({ tenantId, slug: null }, async () => {
    const u = await db.user.findFirst({
      where: { id: userId, tenantId, role: "PARENT" },
      select: { customAnswers: true },
    });
    if (!u) return { ok: false, error: "not-found" };
    const ca: Record<string, unknown> =
      u.customAnswers && typeof u.customAnswers === "object"
        ? { ...(u.customAnswers as Record<string, unknown>) }
        : {};
    ca.authorized_persons = JSON.stringify(clean);
    await db.user.update({ where: { id: userId }, data: { customAnswers: ca } });
    revalidatePath(`/students/${studentId}`);
    revalidatePath("/admin/parents", "layout");
    return { ok: true };
  });
}

/**
 * Bulk-save bus assignments from the transport management page. Field set
 * mirrors the Dars transport exports — PER DIRECTION, because a pupil can ride
 * different cars (even from different quartiers) morning vs evening (e.g. AS
 * Car 1 Antelias + RS Car 8 Naccache): trajet AR/AS/RS, then car / quartier /
 * station for matin and soir, plus free-text remarques. Stored as flat
 * customAnswers keys so they also show on the fiche.
 */
export async function saveBusAssignments(
  period: string, // "<yearLabel>|T1|T2|T3" — assignments are per trimester
  updates: Array<{
    studentId: string;
    bus_as: string; // "yes" → rides the morning (aller) bus
    bus_rs: string; // "yes" → rides the evening (retour) bus
    bus_car_matin: string;
    bus_zoneno_matin: string; // zone number 1-10
    bus_zone_matin: string; // quartier
    bus_station_matin: string;
    bus_car_soir: string;
    bus_zoneno_soir: string;
    bus_zone_soir: string;
    bus_station_soir: string;
    bus_act_bus: string; // activity section: 3rd bus
    bus_act_nom: string; // activity name(s)
    bus_act_jours: string; // day(s)
    bus_remarques: string;
  }>,
): Promise<{ ok: boolean; error?: string }> {
  const { user } = await requireModuleAccess("services", "write");
  const tenantId = user.tenantId;
  if (!tenantId) return { ok: false, error: "no-tenant" };
  if (updates.length === 0) return { ok: true };
  if (!/^.+\|T[123]$/.test(period)) return { ok: false, error: "bad-period" };

  // Superseded pre-period flat keys — removed on save (data now lives in
  // bus_periods). bus_zone stays: it is the legacy quartier seed/suggestion.
  const LEGACY = [
    "bus_trajet", "bus_car", "bus_station", "bus_heure", "bus_matin", "bus_soir",
    "bus_pre_activite", "bus_as", "bus_rs", "bus_car_matin", "bus_zone_matin",
    "bus_station_matin", "bus_car_soir", "bus_zone_soir", "bus_station_soir",
    "bus_remarques", "bus_tel", "bus_montant", "bus_paye",
  ];
  return runWithTenant({ tenantId, slug: null }, async () => {
    const ids = updates.map((u) => u.studentId);
    const rows = await db.student.findMany({
      where: { id: { in: ids } },
      select: { id: true, customAnswers: true },
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    for (const u of updates) {
      const st = byId.get(u.studentId);
      if (!st) continue;
      const ca: Record<string, unknown> =
        st.customAnswers && typeof st.customAnswers === "object"
          ? { ...(st.customAnswers as Record<string, unknown>) }
          : {};
      let periods: Record<string, Record<string, string>> = {};
      if (typeof ca.bus_periods === "string") {
        try {
          periods = JSON.parse(ca.bus_periods) as Record<string, Record<string, string>>;
        } catch {
          periods = {};
        }
      }
      const as = u.bus_as === "yes";
      const rs = u.bus_rs === "yes";
      const zno = (v: string) => {
        const t = (v ?? "").trim();
        return /^([1-9]|10)$/.test(t) ? t : "";
      };
      const prev = periods[period] ?? {};
      periods[period] = {
        ...prev, // keeps tel/montant/remise/net from the import
        as: as ? "yes" : "",
        rs: rs ? "yes" : "",
        // A direction that's off carries no bus data.
        car_matin: as ? (u.bus_car_matin ?? "").trim().slice(0, 20) : "",
        zoneno_matin: as ? zno(u.bus_zoneno_matin) : "",
        zone_matin: as ? (u.bus_zone_matin ?? "").trim().slice(0, 80) : "",
        station_matin: as ? (u.bus_station_matin ?? "").trim().slice(0, 160) : "",
        car_soir: rs ? (u.bus_car_soir ?? "").trim().slice(0, 20) : "",
        zoneno_soir: rs ? zno(u.bus_zoneno_soir) : "",
        zone_soir: rs ? (u.bus_zone_soir ?? "").trim().slice(0, 80) : "",
        station_soir: rs ? (u.bus_station_soir ?? "").trim().slice(0, 160) : "",
        // Activity section (3rd bus): the flag derives from the fields.
        act_bus: (u.bus_act_bus ?? "").trim().slice(0, 20),
        act_nom: (u.bus_act_nom ?? "").trim().slice(0, 120),
        act_jours: (u.bus_act_jours ?? "").trim().slice(0, 120),
        activite_matin: "",
        activite_soir:
          (u.bus_act_bus ?? "").trim() || (u.bus_act_nom ?? "").trim() || (u.bus_act_jours ?? "").trim()
            ? "yes"
            : "",
        remarques: (u.bus_remarques ?? "").trim().slice(0, 400),
      };
      ca.bus_periods = JSON.stringify(periods);
      for (const k of LEGACY) delete ca[k];
      await db.student.update({
        where: { id: u.studentId },
        data: { customAnswers: ca },
      });
    }
    revalidatePath("/transport");
    for (const u of updates) revalidatePath(`/students/${u.studentId}`);
    return { ok: true };
  });
}

/**
 * Register a student to transport from /transport (Inscription tab):
 * creates the bus_periods entry (aller / retour / aller-retour) AND flags
 * the year registration (registration_by_year: autocar + legs) so the
 * student dossier immediately shows "inscrit transport".
 */
export async function registerBusStudent(
  period: string, // "<yearLabel>|T1/T2/T3"
  input: { studentId: string; as: boolean; rs: boolean },
): Promise<{ ok: boolean; error?: string }> {
  const { user } = await requireModuleAccess("services", "write");
  const tenantId = user.tenantId;
  if (!tenantId) return { ok: false, error: "no-tenant" };
  if (!/^.+\|T[123]$/.test(period)) return { ok: false, error: "bad-period" };
  if (!input.as && !input.rs) return { ok: false, error: "Choisis aller, retour ou les deux" };
  const yearLabel = period.split("|")[0]!;

  return runWithTenant({ tenantId, slug: null }, async () => {
    const st = await db.student.findUnique({
      where: { id: input.studentId },
      select: { customAnswers: true, firstName: true, lastName: true },
    });
    if (!st) return { ok: false, error: "Élève introuvable" };
    const ca: Record<string, unknown> =
      st.customAnswers && typeof st.customAnswers === "object"
        ? { ...(st.customAnswers as Record<string, unknown>) }
        : {};

    let periods: Record<string, Record<string, string>> = {};
    if (typeof ca.bus_periods === "string") {
      try {
        periods = JSON.parse(ca.bus_periods) as Record<string, Record<string, string>>;
      } catch { /* ignore */ }
    }
    const prev = periods[period] ?? {};
    if (prev.as === "yes" || prev.rs === "yes") {
      return { ok: false, error: `${st.lastName} ${st.firstName} est déjà inscrit(e) au bus sur cette période` };
    }
    periods[period] = {
      ...prev,
      as: input.as ? "yes" : "",
      rs: input.rs ? "yes" : "",
      car_matin: "", zoneno_matin: "", zone_matin: "", station_matin: "",
      car_soir: "", zoneno_soir: "", zone_soir: "", station_soir: "",
      activite_matin: "", activite_soir: "",
      remarques: prev.remarques ?? "",
    };
    ca.bus_periods = JSON.stringify(periods);

    // Year registration → the dossier's "Services & autorisations".
    let reg: Record<string, Record<string, string>> = {};
    if (typeof ca.registration_by_year === "string") {
      try {
        reg = JSON.parse(ca.registration_by_year) as Record<string, Record<string, string>>;
      } catch { /* ignore */ }
    }
    // The fiche's per-year keys store the MODE ("Avec bus" / "Avec parent"),
    // not yes/no — a direction not taken by bus means the parents drive.
    reg[yearLabel] = {
      ...(reg[yearLabel] ?? {}),
      autocar: "yes",
      transport_aller: input.as ? "Avec bus" : "Avec parent",
      transport_retour: input.rs ? "Avec bus" : "Avec parent",
    };
    ca.registration_by_year = JSON.stringify(reg);

    await db.student.update({
      where: { id: input.studentId },
      data: { customAnswers: ca },
    });
    revalidatePath("/transport");
    revalidatePath(`/students/${input.studentId}`);
    return { ok: true };
  });
}

/**
 * Register a student to Cantine and/or Collation from /cantine — appends the
 * billing tokens to services_by_year so the module list AND the student
 * dossier both show the service.
 */
export async function registerCantineStudent(input: {
  studentId: string;
  cantine: boolean;
  collation: boolean;
}): Promise<{ ok: boolean; error?: string }> {
  const { user } = await requireModuleAccess("services", "write");
  const tenantId = user.tenantId;
  if (!tenantId) return { ok: false, error: "no-tenant" };
  if (!input.cantine && !input.collation) {
    return { ok: false, error: "Choisis cantine, collation ou les deux" };
  }

  return runWithTenant({ tenantId, slug: null }, async () => {
    const year = await db.academicYear.findFirst({
      where: { isActive: true },
      select: { label: true },
    });
    if (!year) return { ok: false, error: "Aucune année active" };
    const st = await db.student.findUnique({
      where: { id: input.studentId },
      select: { customAnswers: true },
    });
    if (!st) return { ok: false, error: "Élève introuvable" };
    const ca: Record<string, unknown> =
      st.customAnswers && typeof st.customAnswers === "object"
        ? { ...(st.customAnswers as Record<string, unknown>) }
        : {};
    let sby: Record<string, string> = {};
    if (typeof ca.services_by_year === "string") {
      try {
        sby = JSON.parse(ca.services_by_year) as Record<string, string>;
      } catch { /* ignore */ }
    }
    const tokens = (sby[year.label] ?? "")
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);
    if (input.cantine && !tokens.includes("Cantine")) tokens.push("Cantine");
    if (input.collation && !tokens.includes("Collation")) tokens.push("Collation");
    sby[year.label] = tokens.join(", ");
    ca.services_by_year = JSON.stringify(sby);

    await db.student.update({
      where: { id: input.studentId },
      data: { customAnswers: ca },
    });
    revalidatePath("/cantine");
    revalidatePath(`/students/${input.studentId}`);
    return { ok: true };
  });
}

/**
 * SET a student's restauration services for the active year (edit/delete from
 * the Cantine dashboard): adds/removes the "Cantine"/"Collation" billing
 * tokens and mirrors the registration answers. Both false = removed from the
 * module list entirely.
 */
export async function setCantineServices(input: {
  studentId: string;
  cantine: boolean;
  collation: boolean;
}): Promise<{ ok: boolean; error?: string }> {
  const { user } = await requireModuleAccess("services", "write");
  const tenantId = user.tenantId;
  if (!tenantId) return { ok: false, error: "no-tenant" };

  return runWithTenant({ tenantId, slug: null }, async () => {
    const year = await db.academicYear.findFirst({
      where: { isActive: true },
      select: { label: true },
    });
    if (!year) return { ok: false, error: "Aucune année active" };
    const st = await db.student.findUnique({
      where: { id: input.studentId },
      select: { customAnswers: true },
    });
    if (!st) return { ok: false, error: "Élève introuvable" };
    const ca: Record<string, unknown> =
      st.customAnswers && typeof st.customAnswers === "object"
        ? { ...(st.customAnswers as Record<string, unknown>) }
        : {};

    let sby: Record<string, string> = {};
    if (typeof ca.services_by_year === "string") {
      try {
        sby = JSON.parse(ca.services_by_year) as Record<string, string>;
      } catch { /* ignore */ }
    }
    let tokens = (sby[year.label] ?? "")
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);
    tokens = tokens.filter((t) => t !== "Cantine" && t !== "Collation");
    if (input.cantine) tokens.push("Cantine");
    if (input.collation) tokens.push("Collation");
    sby[year.label] = tokens.join(", ");
    ca.services_by_year = JSON.stringify(sby);

    // Mirror into the registration answers (the fiche's future-year display).
    let reg: Record<string, Record<string, string>> = {};
    if (typeof ca.registration_by_year === "string") {
      try {
        reg = JSON.parse(ca.registration_by_year) as Record<string, Record<string, string>>;
      } catch { /* ignore */ }
    }
    reg[year.label] = {
      ...(reg[year.label] ?? {}),
      repas_chaud: input.cantine ? "yes" : "no",
      collations: input.collation ? "yes" : "no",
    };
    ca.registration_by_year = JSON.stringify(reg);

    await db.student.update({
      where: { id: input.studentId },
      data: { customAnswers: ca },
    });
    revalidatePath("/cantine");
    revalidatePath(`/students/${input.studentId}`);
    return { ok: true };
  });
}

/**
 * Delete a student's bus assignment for one period ("the student left the
 * bus") — removes the period entry entirely, including its billing trace.
 */
export async function deleteBusAssignment(
  period: string,
  studentId: string,
): Promise<{ ok: boolean; error?: string }> {
  const { user } = await requireModuleAccess("services", "full");
  const tenantId = user.tenantId;
  if (!tenantId) return { ok: false, error: "no-tenant" };
  if (!/^.+\|T[123]$/.test(period)) return { ok: false, error: "bad-period" };

  return runWithTenant({ tenantId, slug: null }, async () => {
    const st = await db.student.findUnique({
      where: { id: studentId },
      select: { customAnswers: true },
    });
    if (!st) return { ok: false, error: "not-found" };
    const ca: Record<string, unknown> =
      st.customAnswers && typeof st.customAnswers === "object"
        ? { ...(st.customAnswers as Record<string, unknown>) }
        : {};
    let periods: Record<string, Record<string, string>> = {};
    if (typeof ca.bus_periods === "string") {
      try {
        periods = JSON.parse(ca.bus_periods) as Record<string, Record<string, string>>;
      } catch {
        periods = {};
      }
    }
    delete periods[period];
    if (Object.keys(periods).length === 0) delete ca.bus_periods;
    else ca.bus_periods = JSON.stringify(periods);
    await db.student.update({
      where: { id: studentId },
      data: { customAnswers: ca },
    });
    revalidatePath("/transport");
    revalidatePath(`/students/${studentId}`);
    return { ok: true };
  });
}

/**
 * Upsert the student's medical record from the fiche "Santé" tab. Sensitive —
 * SCHOOL_ADMIN only. Booleans arrive as "yes"/"no"/"" strings from the form;
 * "" means unanswered for the consent tri-states.
 */
export async function saveStudentMedicalRecord(
  studentId: string,
  values: Record<string, string>,
): Promise<{ ok: boolean; error?: string }> {
  const { user } = await requireModuleAccess("eleves", "write");
  const tenantId = user.tenantId;
  if (!tenantId) return { ok: false, error: "no-tenant" };

  const txt = (k: string, max = 2000) => {
    const v = (values[k] ?? "").trim().slice(0, max);
    return v === "" ? null : v;
  };
  const flag = (k: string) => values[k] === "yes";
  const tri = (k: string) =>
    values[k] === "yes" ? true : values[k] === "no" ? false : null;

  const data = {
    bloodType: txt("bloodType", 8),
    diabetic: flag("diabetic"),
    asthma: flag("asthma"),
    epilepsy: flag("epilepsy"),
    scoliosis: flag("scoliosis"),
    favism: flag("favism"),
    hemophilia: flag("hemophilia"),
    cardiacProblem: flag("cardiacProblem"),
    allergies: txt("allergies"),
    medications: txt("medications"),
    hospitalization: txt("hospitalization"),
    surgeries: txt("surgeries"),
    majorIllnesses: txt("majorIllnesses"),
    chronicIllness: txt("chronicIllness"),
    familyHistory: txt("familyHistory"),
    specialNeeds: txt("specialNeeds"),
    remarks: txt("remarks"),
    pediatricianName: txt("pediatricianName", 160),
    pediatricianPhone: txt("pediatricianPhone", 40),
    allowEmergencyMeasures: tri("allowEmergencyMeasures"),
    allowDoctorExam: tri("allowDoctorExam"),
    allowParacetamol: tri("allowParacetamol"),
    allowMedicalTreatment: tri("allowMedicalTreatment"),
    unfitForSports: flag("unfitForSports"),
    unfitDuration: txt("unfitDuration", 160),
    unfitReason: txt("unfitReason", 400),
  };

  return runWithTenant({ tenantId, slug: null }, async () => {
    const st = await db.student.findUnique({
      where: { id: studentId },
      select: { id: true },
    });
    if (!st) return { ok: false, error: "not-found" };
    await db.studentMedicalRecord.upsert({
      where: { studentId },
      create: { tenantId, studentId, ...data },
      update: data,
    });
    revalidatePath(`/students/${studentId}`);
    revalidatePath("/infirmerie");
    return { ok: true };
  });
}
