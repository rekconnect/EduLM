"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { db, unscopedDb } from "@/lib/db";
import { requireRole, requireUser } from "@/lib/session";
import { runWithTenant } from "@/lib/tenant-context";
import {
  financialValueFor,
  type ResponsableKind,
} from "@/lib/financial-responsible";
import {
  evaluateShowIf,
  evaluateDisableIf,
  fieldRequiredOnForm,
  fieldVisibleOnForm,
  missingRequiredOnForm,
  parseEntityFieldsConfig,
  type EntityFieldsConfig,
} from "@/lib/entity-fields";
import {
  parseTransport,
  serviceAnswersFromTransport,
  serviceAnswersFromRecord,
  SERVICE_ANSWER_KEYS,
} from "@/lib/dossier-content";
import {
  hiddenCategoryNames,
  parseTabsConfig,
  tabsConfigForDossier,
} from "@/lib/dossier-tabs";
import {
  resolveDossierState,
  servicesHiddenInState,
} from "@/lib/dossier-state";
import { isMaternelleNiveau } from "@/lib/pedagogique";
import {
  parseTenantInscriptionFormConfig,
  resolveField,
  type TenantInscriptionFormConfig,
} from "@/lib/inscription-fields-resolver";

/**
 * Load and parse the tenant's per-field inscription overrides. Wraps
 * the unscoped tenant fetch + JSON parse so save actions don't
 * duplicate it. Cheap enough to call once per save action.
 */
async function loadInscriptionFormConfig(
  tenantId: string,
): Promise<TenantInscriptionFormConfig> {
  const tenant = await unscopedDb().tenant.findUnique({
    where: { id: tenantId },
    select: { inscriptionFormConfig: true },
  });
  return parseTenantInscriptionFormConfig(tenant?.inscriptionFormConfig);
}

/**
 * True iff the field is required AFTER applying any tenant override.
 * Hidden fields are never required (defensive). Unknown registry keys
 * conservatively return true so we don't accidentally permit empty
 * required submissions for fields we forgot to register.
 */
function isFieldRequiredEffective(
  key: string,
  tenantConfig: TenantInscriptionFormConfig | null,
): boolean {
  const resolved = resolveField(key, tenantConfig, "fr");
  if (!resolved) return true;
  return resolved.required && !resolved.hidden;
}

/**
 * Foyer-tab completion check that honors the tenant's inscription
 * overrides. Mirrors evaluateEleveComplete's pattern: required-by-
 * default fields can be flipped to optional or hidden by admin and
 * stop blocking the REMPLI badge.
 *
 * Required fields by registry default:
 *   foyer.address.caza / village / street
 *   foyer.imageRights.{site,book,social,radio}   (none are required by
 *     default — the 3-state radios just need an answer to flip the
 *     badge to green, which is captured here as "must not be null").
 */
function evaluateFoyerComplete(
  a: {
    addressCaza: string;
    addressVillage: string;
    addressStreet: string;
  },
  tenantConfig: TenantInscriptionFormConfig | null,
): boolean {
  const need = (key: string) => isFieldRequiredEffective(key, tenantConfig);
  if (need("foyer.address.caza") && !a.addressCaza.trim()) return false;
  if (need("foyer.address.village") && !a.addressVillage.trim()) return false;
  if (need("foyer.address.street") && !a.addressStreet.trim()) return false;
  return true;
}

/**
 * "Autorisations" tab completion — the four image-rights consents (moved
 * out of Foyer into their own tab). Each must be answered unless admin
 * explicitly set required=false or hid it. Registry keys are unchanged
 * (foyer.imageRights.*) so existing WYSIWYG overrides still apply.
 */
function evaluateAutorisationsComplete(
  a: {
    imageRightsSite: boolean | null;
    imageRightsBook: boolean | null;
    imageRightsSocial: boolean | null;
    imageRightsRadio: boolean | null;
  },
  tenantConfig: TenantInscriptionFormConfig | null,
): boolean {
  const imgKeys = [
    ["foyer.imageRights.site", a.imageRightsSite],
    ["foyer.imageRights.book", a.imageRightsBook],
    ["foyer.imageRights.social", a.imageRightsSocial],
    ["foyer.imageRights.radio", a.imageRightsRadio],
  ] as const;
  for (const [key, value] of imgKeys) {
    const resolved = resolveField(key, tenantConfig, "fr");
    if (resolved?.hidden) continue;
    if (resolved?.hasOverride && resolved.required === false) continue;
    if (value === null) return false;
  }
  return true;
}

const dossierSchema = z.object({
  childFirstName: z.string().trim().min(1).max(80),
  childLastName: z.string().trim().min(1).max(80),
  childDob: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  cycleId: z.string().trim().min(1),
  establishmentId: z.string().trim().min(1).optional(),
  niveau: z.string().trim().min(1).max(40),
});

export type DossierFormState = {
  errors?: Record<string, string>;
  formError?: string;
};

/**
 * Creates a new draft Application from the quick "Créer un dossier" form on
 * the parent dashboard. Captures the structural info (child name + DOB,
 * cycle, Établissement, niveau) up front. The full tenant-configured field
 * collection happens in the wizard step that follows.
 *
 * On success: redirects to /parent/applications (the "Mes inscriptions"
 * list) so the parent sees the new draft alongside any existing ones,
 * matching the Eduka flow. From there one click opens the dossier shell.
 */

// ── Dossier actor model (Raed 2026-09-29: admin direct dossier editing) ──
// A dossier is edited by its OWNING PARENT — or by a SCHOOL_ADMIN typing on
// the family's behalf (secretariat on the phone). Every admin write stamps
// adminEditedAt/adminEditedByUserId on the application (audit trace).
function statusEditableFor(status: string, user: { role: string }): boolean {
  if (status === "DRAFT" || status === "SUBMITTED") return true;
  if (user.role === "SCHOOL_ADMIN") {
    return status === "UNDER_REVIEW" || status === "INTERVIEW_SCHEDULED";
  }
  return false;
}

async function requireDossierActor() {
  // Live role + liveness (disabled/deleted/revoked tokens are refused).
  return requireRole(["PARENT", "SCHOOL_ADMIN"]);
}

function dossierWhereFor(applicationId: string, user: { id: string; role: string }) {
  // Admin: tenant scoping (ambient) is the only fence. Parent: must own it.
  return user.role === "SCHOOL_ADMIN"
    ? { id: applicationId }
    : { id: applicationId, submittedByUserId: user.id };
}

function stampAdminEdit(applicationId: string, user: { id: string; role: string }) {
  if (user.role !== "SCHOOL_ADMIN") return;
  // Fire-and-forget audit stamp — never blocks the edit.
  db.application
    .update({
      where: { id: applicationId },
      data: { adminEditedAt: new Date(), adminEditedByUserId: user.id },
    })
    .catch(() => {});
}

async function actorOwnsOrAdmin(
  app: { id: string; submittedByUserId: string },
  user: { id: string; role: string },
): Promise<boolean> {
  if (app.submittedByUserId === user.id) return true;
  if (user.role === "SCHOOL_ADMIN") {
    stampAdminEdit(app.id, user);
    return true;
  }
  return false;
}

export async function createDossier(
  _prev: DossierFormState,
  formData: FormData,
): Promise<DossierFormState> {
  const user = await requireRole("PARENT");
  const tenantId = user.tenantId;
  if (!tenantId) return { formError: "no-tenant" };

  const parsed = dossierSchema.safeParse({
    childFirstName: String(formData.get("childFirstName") ?? ""),
    childLastName: String(formData.get("childLastName") ?? ""),
    childDob: String(formData.get("childDob") ?? ""),
    cycleId: String(formData.get("cycleId") ?? ""),
    establishmentId: String(formData.get("establishmentId") ?? "") || undefined,
    niveau: String(formData.get("niveau") ?? ""),
  });
  if (!parsed.success) {
    const flat = z.flattenError(parsed.error).fieldErrors as Record<string, string[] | undefined>;
    const errors: Record<string, string> = {};
    for (const [k, v] of Object.entries(flat)) if (v?.[0]) errors[k] = v[0];
    return { errors };
  }

  // (showOnDossierCreate was removed — the quick form is structural-only.
  // All other student answers go through the full dossier edit page.)
  const extraAnswers: Record<string, string> = {};

  let newId: string | undefined;
  await runWithTenant({ tenantId, slug: null }, async () => {
    // Validate cycle is still open + within this tenant.
    const cycle = await db.admissionCycle.findUnique({
      where: { id: parsed.data.cycleId },
      select: { id: true, isActive: true, closeAt: true },
    });
    if (!cycle) return;
    if (!cycle.isActive) return;
    if (cycle.closeAt && cycle.closeAt < new Date()) return;

    // Validate Establishment belongs to this tenant.
    if (parsed.data.establishmentId) {
      const est = await db.establishment.findUnique({
        where: { id: parsed.data.establishmentId },
        select: { id: true },
      });
      if (!est) return;
    }

    // Pre-fill from the parent's most recent prior application (any
    // status) — for sibling #2, sibling #3, etc. The parent (responsable)
    // identity is the same person, the household is the same, the custom
    // parent answers are the same. We only re-ask kid-specific things
    // (Élève identity, Scolarité, Transport, Santé, etc.) which the
    // parent fills via the dossier shell.
    //
    // Family-level data (address, image rights) already auto-shares via
    // the Family table on Guardian.userId — siblings read from the same
    // Family row. The foyer EXTRAS (building, floor, details, notes)
    // live in dossierAnswers per-application; we copy those too so the
    // sibling dossier starts pre-filled.
    const prior = await db.application.findFirst({
      where: { submittedByUserId: user.id },
      orderBy: { createdAt: "desc" },
      select: {
        submitterRelation: true,
        submitterIsLebanese: true,
        submitterPassportLebanese: true,
        submitterNationality: true,
        submitterNationality2: true,
        monoParental: true,
        parentAnswers: true,
        dossierAnswers: true,
      },
    });

    // Fall back to Guardian for the very first dossier (no prior
    // application). Admin may have entered identity from /admin/parents
    // before the parent created any dossier — Guardian is the canonical
    // parent-level store, so we use it to pre-fill submitter* columns
    // and monoParental on the new draft.
    const guardian = prior
      ? null
      : await db.guardian.findUnique({
          where: { userId: user.id },
          select: {
            relation: true,
            isLebanese: true,
            passportLebanese: true,
            nationality1: true,
            nationality2: true,
            monoParental: true,
          },
        });

    // Extract just the foyer slice from prior dossierAnswers — the
    // household-level extras. Skip scolarite / pedagogique / transport /
    // sante / finance / validation because those are kid-specific.
    let priorFoyerExtras: Record<string, unknown> | null = null;
    if (prior?.dossierAnswers && typeof prior.dossierAnswers === "object") {
      const d = prior.dossierAnswers as Record<string, unknown>;
      if (d.foyer && typeof d.foyer === "object") {
        priorFoyerExtras = d.foyer as Record<string, unknown>;
      }
    }

    const created = await db.application.create({
      data: {
        tenantId,
        cycleId: parsed.data.cycleId,
        submittedByUserId: user.id,
        childFirstName: parsed.data.childFirstName,
        childLastName: parsed.data.childLastName,
        childDob: new Date(`${parsed.data.childDob}T00:00:00.000Z`),
        primaryParentName: user.name ?? user.email,
        primaryParentEmail: user.email,
        establishmentId: parsed.data.establishmentId ?? null,
        niveau: parsed.data.niveau,
        // Legacy column still expected by the existing wizard's level dropdown.
        requestedLevel: parsed.data.niveau,
        // ── Per-kid (empty for new sibling) ──
        studentAnswers: extraAnswers,
        // ── Responsable identity carried over from prior dossier,
        //    or from Guardian when this is the parent's first dossier. ──
        submitterRelation:
          prior?.submitterRelation ?? guardian?.relation ?? null,
        submitterIsLebanese:
          prior?.submitterIsLebanese ?? guardian?.isLebanese ?? null,
        submitterPassportLebanese:
          prior?.submitterPassportLebanese ??
          guardian?.passportLebanese ??
          null,
        submitterNationality:
          prior?.submitterNationality ?? guardian?.nationality1 ?? null,
        submitterNationality2:
          prior?.submitterNationality2 ?? guardian?.nationality2 ?? null,
        monoParental: prior?.monoParental ?? guardian?.monoParental ?? false,
        // ── Custom parent fields carried over ──
        parentAnswers:
          prior?.parentAnswers && typeof prior.parentAnswers === "object"
            ? (prior.parentAnswers as object)
            : {},
        // ── Foyer extras (building / floor / details / notes) carried
        //    over — Family address + image rights auto-share via the
        //    Family relation, no copy needed. ──
        dossierAnswers: priorFoyerExtras ? { foyer: priorFoyerExtras } : {},
        status: "DRAFT",
      },
      select: { id: true },
    });
    newId = created.id;
  });

  if (!newId) return { formError: "create-failed" };
  revalidatePath("/parent/applications");
  revalidatePath("/parent/dashboard");
  // Land on the Mes inscriptions list so the parent confirms the new
  // draft was created (Eduka pattern). One click on the draft card
  // opens the 10-tab dossier shell from there.
  redirect("/parent/applications");
}

// ── Edit dossier core fields (name, DOB, scolarité) ──────────


// ── Completion helpers (Élève + Scolarité) ────────────────────
// Both tabs have data spread across multiple save actions, so the
// completion flag is derived in one place and called from every save.

// ── Student "État civil" card (Élève tab) ─────────────────────
// Captures the built-in identity fields beyond the file-identity
// (gender, place + country of birth, 3 nationalities, Arabic names).

/**
 * Save the unified "État civil de l'élève" card on the Élève tab.
 * After the file is created via /parent/inscriptions/new, this single
 * action owns every identity edit the parent makes — name, DOB,
 * gender, place + country of birth, Arabic names, AND the establishment
 * / niveau choice that used to live on the standalone File Identity
 * section.
 */
const eleveEtatCivilSchema = z.object({
  childFirstName: z.string().trim().min(1).max(80),
  childLastName: z.string().trim().min(1).max(80),
  childDob: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  childGender: z.enum(["MALE", "FEMALE", "OTHER"]).optional(),
  childPlaceOfBirth: z.string().trim().max(80).optional(),
  childBirthCountry: z.string().trim().max(80).optional(),
  childFirstNameAr: z.string().trim().max(80).optional(),
  childLastNameAr: z.string().trim().max(80).optional(),
  childPlaceOfBirthAr: z.string().trim().max(80).optional(),
});


/**
 * Dars-unified Élève save: the Élève tab now renders the student
 * "Info générale" + "Info Arabe" fields via the shared FieldsRenderer, so the
 * whole answer set arrives as one blob keyed by the Dars field ids. We persist
 * it to Application.studentAnswers (the canonical source) and mirror the bound
 * prénom/nom/date de naissance — plus Sexe — to the Application columns. The
 * legacy état-civil columns are still written (dual-write) until the column
 * drop phase, so the bridge + admissions detail keep working unchanged.
 */
export async function saveStudentDossier(
  applicationId: string,
  payload: { answers: Record<string, string> },
): Promise<{ ok: boolean; error?: string }> {
  const user = await requireDossierActor();
  const tenantId = user.tenantId;
  if (!tenantId) return { ok: false, error: "no-tenant" };

  const a = payload.answers ?? {};
  const val = (k: string) => (a[k] ?? "").trim();
  // Sexe is now a config select ("Garçon"/"Fille"/"Autre") → childGender enum.
  const sx = val("sexe");
  const gender =
    sx === "Garçon" ? "MALE" : sx === "Fille" ? "FEMALE" : sx === "Autre" ? "OTHER" : null;

  // Clean studentAnswers — keep non-empty trimmed strings.
  const studentAnswers: Record<string, string> = {};
  for (const [k, v] of Object.entries(a)) {
    if (typeof v === "string" && v.trim()) studentAnswers[k] = v.trim();
  }

  const isLeb = a.isLebanese === "yes" ? true : a.isLebanese === "no" ? false : null;
  const dobStr = val("date_naissance");
  const childDob = /^\d{4}-\d{2}-\d{2}$/.test(dobStr)
    ? new Date(`${dobStr}T00:00:00.000Z`)
    : null;

  return runWithTenant({ tenantId, slug: null }, async () => {
    const app = await db.application.findUnique({
      where: { id: applicationId },
      select: { id: true, submittedByUserId: true, status: true },
    });
    if (!app) return { ok: false, error: "not-found" };
    if (!(await actorOwnsOrAdmin(app, user))) return { ok: false, error: "forbidden" };
    if (!statusEditableFor(app.status, user)) {
      return { ok: false, error: "locked" };
    }

    await db.application.update({
      where: { id: applicationId },
      data: {
        // Canonical columns (kept past the drop phase).
        childFirstName: val("prenom"),
        childLastName: val("nom"),
        childDob,
        childGender: gender,
        // Legacy état-civil columns — dual-written until they're dropped.
        childBirthCountry: val("pays_naissance") || null,
        childPlaceOfBirth: val("lieu_naissance") || null,
        childNationality: val("nationalite") || null,
        childNationality2: val("nationalite2") || null,
        childIsLebanese: isLeb,
        childPassportLebanese: isLeb ? val("numero_identite") || null : null,
        childPlaceOfBirthAr: val("lieu_naissance_ar") || null,
        childNationality3: null,
        studentAnswers: studentAnswers as Prisma.InputJsonValue,
      },
    });

    // Completeness is 100% CONFIG-DRIVEN (Raed's unification rule): the same
    // /settings entity-field config that renders the tab decides "rempli" —
    // no legacy hardcoded field list, no pre-Dars columns.
    const [fresh, tenantRow] = await Promise.all([
      db.application.findUnique({
        where: { id: applicationId },
        select: { studentAnswers: true, existingStudentId: true, tabsCompleted: true },
      }),
      unscopedDb().tenant.findUnique({
        where: { id: tenantId },
        select: { studentFieldsConfig: true },
      }),
    ]);
    if (fresh) {
      const entityCfg = parseEntityFieldsConfig(tenantRow?.studentFieldsConfig);
      const answers: Record<string, string> = {};
      if (fresh.studentAnswers && typeof fresh.studentAnswers === "object") {
        for (const [k, v] of Object.entries(fresh.studentAnswers as Record<string, unknown>)) {
          if (typeof v === "string") answers[k] = v;
        }
      }
      const missingLabels = missingRequiredOnForm(
        entityCfg,
        ["Info générale", "Info Arabe"],
        answers,
        { renewal: fresh.existingStudentId != null },
      );
      await db.application.update({
        where: { id: applicationId },
        data: {
          tabsCompleted: mergeTabsCompleted(
            fresh.tabsCompleted,
            "eleve",
            missingLabels.length === 0,
          ),
        },
      });
    }

    revalidatePath(`/parent/inscriptions/${applicationId}/edit`);
    revalidatePath("/parent/dashboard");
    return { ok: true };
  });
}

/**
 * Save the submitting parent's identity card on the Responsables tab —
 * relation to the child + Lebanese-nationality Oui/Non. Stored on
 * Application columns for now; Phase 4's multi-responsable UI will
 * migrate these onto each ApplicationResponsable row.
 */
const responsableIdentitySchema = z.object({
  relation: z.string().trim().max(40).optional(),
  isLebanese: z.boolean().nullable().optional(),
  passportLebanese: z.string().trim().max(40).optional(),
  nationality: z.string().trim().max(80).optional(),
  nationality2: z.string().trim().max(80).optional(),
});

export async function saveResponsableIdentity(
  applicationId: string,
  payload: unknown,
): Promise<{ ok: boolean; error?: string }> {
  const user = await requireDossierActor();
  const tenantId = user.tenantId;
  if (!tenantId) return { ok: false, error: "no-tenant" };

  const parsed = responsableIdentitySchema.safeParse(payload);
  if (!parsed.success) return { ok: false, error: "validation" };

  return runWithTenant({ tenantId, slug: null }, async () => {
    const app = await db.application.findUnique({
      where: { id: applicationId },
      select: { id: true, submittedByUserId: true, status: true },
    });
    if (!app) return { ok: false, error: "not-found" };
    if (!(await actorOwnsOrAdmin(app, user))) return { ok: false, error: "forbidden" };
    if (!statusEditableFor(app.status, user)) {
      return { ok: false, error: "locked" };
    }
    // Same Lebanese-passport rule as the student: only persist when
    // the parent is Lebanese; clear it on switch to "Non" so admin
    // never sees stale data.
    const persistLebanesePassport =
      parsed.data.isLebanese === true
        ? parsed.data.passportLebanese || null
        : null;

    // Nationalité 1 + 2 are back on the hardcoded Responsable identity
    // card (mirrors the child's Élève passport card). Admin should
    // delete the duplicate custom parent fields from /settings → Forms
    // → Parents so the parent doesn't see the same dropdowns twice.
    await db.application.update({
      where: { id: applicationId },
      data: {
        submitterRelation: parsed.data.relation || null,
        submitterIsLebanese:
          parsed.data.isLebanese === undefined
            ? undefined
            : parsed.data.isLebanese,
        submitterPassportLebanese: persistLebanesePassport,
        submitterNationality: parsed.data.nationality || null,
        submitterNationality2: parsed.data.nationality2 || null,
      },
    });
    // Mirror identity onto Guardian — Guardian is now the canonical
    // store for parent-level identity (admin can read/edit it even
    // when no application exists). Without this mirror, admin's
    // /admin/parents view would lag behind dossier edits.
    const guardianUpdate: Record<string, unknown> = {};
    if (parsed.data.relation !== undefined) {
      guardianUpdate.relation = parsed.data.relation || null;
    }
    if (parsed.data.isLebanese !== undefined) {
      guardianUpdate.isLebanese = parsed.data.isLebanese;
      guardianUpdate.passportLebanese = persistLebanesePassport;
    }
    if (parsed.data.nationality !== undefined) {
      guardianUpdate.nationality1 = parsed.data.nationality || null;
    }
    if (parsed.data.nationality2 !== undefined) {
      guardianUpdate.nationality2 = parsed.data.nationality2 || null;
    }
    if (Object.keys(guardianUpdate).length > 0) {
      await db.guardian.updateMany({
        where: { userId: user.id },
        data: guardianUpdate,
      });
    }
    revalidatePath(`/parent/inscriptions/${applicationId}/edit`);
    return { ok: true };
  });
}

/** Toggle the Famille monoparentale flag on the application. */
export async function saveMonoParental(
  applicationId: string,
  monoParental: boolean,
): Promise<{ ok: boolean; error?: string }> {
  const user = await requireDossierActor();
  const tenantId = user.tenantId;
  if (!tenantId) return { ok: false, error: "no-tenant" };

  return runWithTenant({ tenantId, slug: null }, async () => {
    const app = await db.application.findUnique({
      where: { id: applicationId },
      select: { id: true, submittedByUserId: true, status: true },
    });
    if (!app) return { ok: false, error: "not-found" };
    if (!(await actorOwnsOrAdmin(app, user))) return { ok: false, error: "forbidden" };
    if (!statusEditableFor(app.status, user)) {
      return { ok: false, error: "locked" };
    }
    await db.application.update({
      where: { id: applicationId },
      data: { monoParental },
    });
    // Mirror to Guardian so admin's parent profile reflects the
    // current state even when admin opens a different application
    // or before they look at one.
    await db.guardian.updateMany({
      where: { userId: user.id },
      data: { monoParental },
    });
    revalidatePath(`/parent/inscriptions/${applicationId}/edit`);
    return { ok: true };
  });
}

// ── Save tenant custom answers on the dossier (Round 8) ──────


// ── Submit dossier — validates required tenant fields (Round 8) ──────

export async function submitDossier(
  applicationId: string,
): Promise<{ ok: boolean; error?: string; missing?: string[] }> {
  const user = await requireDossierActor();
  const tenantId = user.tenantId;
  if (!tenantId) return { ok: false, error: "no-tenant" };

  return runWithTenant({ tenantId, slug: null }, async () => {
    const app = await db.application.findUnique({
      where: { id: applicationId },
      select: {
        id: true,
        submittedByUserId: true,
        status: true,
        parentAnswers: true,
        studentAnswers: true,
        dossierAnswers: true,
        existingStudentId: true,
        dossierState: true,
        // Bound-source columns — for any custom field with
        // dossierBoundTo, the canonical value lives here (filled by
        // the parent through the Élève card / Scolarité tab). Submit
        // validation has to consult these or it'll complain about
        // "empty" required fields that the parent IS filling — just
        // not via the custom-field input.
        childFirstName: true,
        childLastName: true,
        childDob: true,
        childPassportLebanese: true,
        niveau: true,
        establishmentId: true,
        // submitterRelation / submitterPassportLebanese etc. aren't
        // currently mappable via dossierBoundTo, but we still need
        // the user record for parent-side userBoundTo fields.
        submittedBy: {
          select: {
            firstName: true,
            lastName: true,
            name: true,
            email: true,
          },
        },
      },
    });
    if (!app) return { ok: false, error: "not-found" };
    if (!(await actorOwnsOrAdmin(app, user))) return { ok: false, error: "forbidden" };
    if (app.status !== "DRAFT") return { ok: false, error: "already-submitted" };

    const tenant = await unscopedDb().tenant.findUnique({
      where: { id: tenantId },
      select: {
        parentFieldsConfig: true,
        studentFieldsConfig: true,
        inscriptionTabsConfig: true,
        dossierStateInscription: true,
        dossierStateRenewal: true,
      },
    });
    const parentConfig: EntityFieldsConfig = parseEntityFieldsConfig(
      tenant?.parentFieldsConfig,
    );
    const studentConfig: EntityFieldsConfig = parseEntityFieldsConfig(
      tenant?.studentFieldsConfig,
    );

    const renewal = app.existingStudentId != null;

    // Tab-level visibility — a category whose TAB the parent cannot see
    // (tenant tab config, renewal-hidden Scolarité, services_hidden dossier
    // state) must never gate submission: the parent has no surface to fill
    // it. Mirrors the edit page's visibleTabs computation exactly.
    const tabsVisible = tabsConfigForDossier(
      parseTabsConfig(tenant?.inscriptionTabsConfig),
      { renewal },
    );
    const dossierState = resolveDossierState(
      app.dossierState,
      renewal ? tenant?.dossierStateRenewal : tenant?.dossierStateInscription,
    );
    if (servicesHiddenInState(dossierState)) tabsVisible.transport = false;
    const skippedCategories = hiddenCategoryNames(tabsVisible);

    const studentAns = (app.studentAnswers ?? {}) as Record<string, string>;

    // Blob-backed tabs (Services, Autorisations, Foyer, …) store their
    // answers under Application.dossierAnswers.<tab>, keyed by the Dars
    // field keys — NOT in studentAnswers. Submit validation must look there
    // too, or every required blob-backed field reads as empty (the
    // "Collations · Repas chaud · Transport (autocar)" submit blocker).
    // Transport may still carry the legacy TransportData shape → convert
    // through the same inverse map the tab prefill uses.
    const mergedAns: Record<string, string> = { ...studentAns };
    const blobs =
      app.dossierAnswers && typeof app.dossierAnswers === "object"
        ? (app.dossierAnswers as Record<string, unknown>)
        : {};
    for (const [tab, blob] of Object.entries(blobs)) {
      if (!blob || typeof blob !== "object") continue;
      let entries = blob as Record<string, unknown>;
      if (
        tab === "transport" &&
        !SERVICE_ANSWER_KEYS.some((k) => k in entries)
      ) {
        entries = serviceAnswersFromTransport(parseTransport(entries));
      }
      for (const [k, v] of Object.entries(entries)) {
        if (typeof v === "string" && v !== "") mergedAns[k] = v;
      }
    }

    // Renewal fallback: the Transport tab prefills from the student's stored
    // Services answers when the draft carries no transport blob — submit must
    // judge the same picture, or a form that looks complete blocks on the
    // Services questions the parent never re-typed.
    if (
      renewal &&
      app.existingStudentId &&
      !SERVICE_ANSWER_KEYS.some((k) => mergedAns[k])
    ) {
      const st = await db.student.findUnique({
        where: { id: app.existingStudentId },
        select: { customAnswers: true },
      });
      const fromStudent = serviceAnswersFromRecord(
        (st?.customAnswers ?? {}) as Record<string, unknown>,
      );
      for (const [k, v] of Object.entries(fromStudent)) {
        if (!mergedAns[k]) mergedAns[k] = v;
      }
    }
    // Maternelle (PS/MS/GS) → collation obligatoire: mirror saveTransportTab's
    // server-side lock so submit never demands an answer the save would force.
    if (isMaternelleNiveau(app.niveau)) mergedAns.collations = "yes";

    // Alias id ⇄ key (same hardening as missingRequiredOnForm): payload keys
    // vary by writer, and showIf rules resolve their source via rule.fieldId.
    for (const f of studentConfig.fields) {
      const v = mergedAns[f.key] ?? mergedAns[f.id];
      if (v !== undefined) {
        mergedAns[f.key] = v;
        mergedAns[f.id] = v;
      }
    }

    // ── Bound-source value resolvers ───────────────────────────────
    // dossierBoundTo (student side) — pull from Application columns.
    function resolveDossierBound(prop: string): string {
      switch (prop) {
        case "childFirstName":
          return app!.childFirstName?.trim() ?? "";
        case "childLastName":
          return app!.childLastName?.trim() ?? "";
        case "childDob":
          return app!.childDob ? app!.childDob.toISOString().slice(0, 10) : "";
        case "establishment":
          return app!.establishmentId ?? "";
        case "niveau":
          return app!.niveau?.trim() ?? "";
        case "childPassportLebanese":
          return app!.childPassportLebanese?.trim() ?? "";
        default:
          return "";
      }
    }

    // Collect labels of required fields the parent left empty.
    //
    // A field is "required to fill" only when it would actually render —
    // i.e. evaluateShowIf returns true. That covers all visibility rules:
    // hideIf wins (field hidden → not required), showIf with equals/
    // equalsAny/anyValue all evaluated. A field hidden by either rule is
    // skipped entirely, regardless of its `required` flag.
    //
    // For bound fields (dossierBoundTo / userBoundTo) we read the
    // canonical source instead of the answers blob — the answers blob
    // is intentionally empty for those keys since the parent fills
    // them via the hardcoded surface.
    const missing: string[] = [];

    // ── Parent side: validate the Responsables (Père/Mère) editor ─────
    // The two-responsable editor stores each parent's answers on its own
    // ApplicationResponsable.customAnswers row — Application.parentAnswers
    // is no longer the source. At least ONE responsable must satisfy the
    // required parent fields. If none do, surface the missing fields of
    // the responsable closest to complete so the parent sees exactly what
    // is left to fill.
    const responsables = await db.applicationResponsable.findMany({
      where: { applicationId },
      select: { customAnswers: true },
      orderBy: { order: "asc" },
    });
    const responsableAnswers = responsables.map((r) => {
      const ca = (r.customAnswers ?? {}) as Record<string, unknown>;
      const ans: Record<string, string> = {};
      for (const [k, v] of Object.entries(ca)) if (typeof v === "string") ans[k] = v;
      return ans;
    });
    if (responsableAnswers.length === 0) {
      missing.push(...missingResponsableFields({}, parentConfig));
    } else {
      let best: string[] | null = null;
      for (const ans of responsableAnswers) {
        const m = missingResponsableFields(ans, parentConfig);
        if (best === null || m.length < best.length) best = m;
        if (best.length === 0) break;
      }
      missing.push(...(best ?? []));
    }

    // Same authority as the tab badges: category must be active AND its tab
    // visible, the field must actually render on THIS form (inscription vs
    // réinscription, formHidden), its showIf must match, and required may be
    // overridden per-form — all evaluated against the merged answer picture.
    const activeCatIds = new Set(
      studentConfig.categories
        .filter(
          (c) => c.active !== false && !skippedCategories.has(c.name),
        )
        .map((c) => c.id),
    );
    for (const f of studentConfig.fields) {
      if (!activeCatIds.has(f.categoryId)) continue;
      if (f.active === false) continue;
      if (!fieldVisibleOnForm(f, { renewal })) continue;
      if (!evaluateShowIf(f, mergedAns)) continue;
      if (evaluateDisableIf(f, mergedAns)) continue;
      if (!fieldRequiredOnForm(f, { renewal })) continue;
      let value: string;
      if (f.dossierBoundTo) {
        value = resolveDossierBound(f.dossierBoundTo);
      } else {
        value = (mergedAns[f.id] ?? mergedAns[f.key] ?? "").trim();
      }
      if (value === "") missing.push(f.label);
    }

    if (missing.length > 0) {
      return { ok: false, error: "missing-required", missing };
    }

    await db.application.update({
      where: { id: applicationId },
      data: { status: "SUBMITTED", submittedAt: new Date() },
    });

    // Dars-style auto-accept for RE-INSCRIPTIONS (campaign toggle). Never
    // blocks the submit: on any failure the dossier simply stays SUBMITTED
    // for manual review.
    try {
      const { autoAcceptRenewalIfEnabled } = await import("@/lib/auto-accept");
      const auto = await autoAcceptRenewalIfEnabled(applicationId, tenantId);
      if (auto.accepted) {
        revalidatePath("/parent/dashboard");
        revalidatePath(`/parent/inscriptions/${applicationId}/edit`);
        revalidatePath("/admissions-admin");
        return { ok: true };
      }
    } catch (e) {
      console.error("[submit:auto-accept] failed, dossier left SUBMITTED:", e);
    }

    revalidatePath("/parent/dashboard");
    revalidatePath(`/parent/inscriptions/${applicationId}/edit`);
    return { ok: true };
  });
}

/**
 * Phase 1 dossier helper: explicitly mark a tab as filled/unfilled. Used
 * by the placeholder tabs (Foyer/Scolarité/Transport/Contacts/Validation)
 * before they have real content. Phase 2+ tabs will auto-derive this
 * flag from required-field presence on save and stop using this action.
 */
const DOSSIER_TABS_LIST = [
  "eleve",
  "responsables",
  "foyer",
  "scolarite",
  "sante",
  "transport",
  "contacts",
  "finance",
  "justificatifs",
  "validation",
] as const;
type DossierTabName = (typeof DOSSIER_TABS_LIST)[number];

// ── Phase 2 tab saves ──────────────────────────────────────
// Each helper auto-derives the tab's "complete" flag from the same
// validation that the UI shows. Phase 5's WYSIWYG editor will swap the
// hardcoded shape for a tenant-configured one, but the save/derive
// pattern stays the same.

async function loadApplicationOwnedBy(
  applicationId: string,
  actor: { id: string; role: string },
) {
  stampAdminEdit(applicationId, actor);
  return db.application.findFirst({
    where: dossierWhereFor(applicationId, actor),
    select: {
      id: true,
      status: true,
      submittedByUserId: true,
      dossierAnswers: true,
      tabsCompleted: true,
    },
  });
}

function mergeTabsCompleted(
  raw: unknown,
  tab: string,
  done: boolean,
): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  if (raw && typeof raw === "object") {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof v === "boolean") out[k] = v;
    }
  }
  out[tab] = done;
  return out;
}

function mergeDossierAnswers(
  raw: unknown,
  tab: string,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (raw && typeof raw === "object") {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      out[k] = v;
    }
  }
  out[tab] = payload;
  return out;
}

// Foyer ───────────────────────────
// Address + image-rights flow to the parent's Family row so siblings
// inherit. Sibling rows go to ApplicationSibling.

export async function saveFoyerTab(
  applicationId: string,
  payload: unknown,
): Promise<{ ok: boolean; error?: string }> {
  const user = await requireDossierActor();
  const tenantId = user.tenantId;
  if (!tenantId) return { ok: false, error: "no-tenant" };

  // Phase 4 — completion now uses evaluateFoyerComplete (defined above)
  // which respects tenant per-field overrides. The pure isFoyerComplete
  // from @/lib/dossier-content remains available for any non-action
  // callers.

  return runWithTenant({ tenantId, slug: null }, async () => {
    const app = await loadApplicationOwnedBy(applicationId, user);
    if (!app) return { ok: false, error: "not-found" };
    if (!statusEditableFor(app.status, user)) return { ok: false, error: "locked" };

    // Config-native (Dars entity-fields) answers, keyed by field key.
    const ans =
      payload && typeof payload === "object"
        ? (payload as Record<string, unknown>)
        : {};
    const s = (k: string) => (typeof ans[k] === "string" ? (ans[k] as string) : "");
    const addressCaza = s("foyer_caza");
    const addressVillage = s("foyer_village");
    const addressStreet = s("foyer_street");
    // Siblings repeater (foyer_siblings = JSON array of rows).
    const sibRaw: unknown[] = (() => {
      const v = ans.foyer_siblings;
      if (typeof v !== "string" || !v) return [];
      try {
        const a = JSON.parse(v);
        return Array.isArray(a) ? (a as unknown[]) : [];
      } catch {
        return [];
      }
    })();
    const sibRows = sibRaw
      .map((r) => {
        const o = r && typeof r === "object" ? (r as Record<string, unknown>) : {};
        const str = (k: string) => (typeof o[k] === "string" ? (o[k] as string) : "");
        const by = parseInt(str("birthYear"), 10);
        return {
          firstName: str("firstName").trim(),
          birthYear: Number.isFinite(by) ? by : null,
          className: str("className").trim() || null,
          schoolName: str("schoolName").trim() || null,
        };
      })
      .filter((x) => x.firstName);

    // Locate the parent's Family via Guardian. Created at signup, but
    // defend against missing rows gracefully.
    const guardian = await db.guardian.findUnique({
      where: { userId: user.id },
      select: { familyId: true },
    });

    if (guardian?.familyId) {
      await db.family.update({
        where: { id: guardian.familyId },
        data: {
          addressStreet: addressStreet || null,
          addressHood: addressVillage || null, // village mapped to hood for now
          addressPostal: null,
          addressCity: addressCaza || null,
          addressCountry: "Liban",
        },
      });
    }

    // Replace sibling list — simplest semantics; parent re-types every
    // save. Volume is small so churn doesn't matter.
    await db.applicationSibling.deleteMany({ where: { applicationId } });
    if (sibRows.length > 0) {
      await db.applicationSibling.createMany({
        data: sibRows.map((r, idx) => ({
          tenantId,
          applicationId,
          order: idx,
          firstName: r.firstName,
          birthYear: r.birthYear,
          className: r.className,
          schoolName: r.schoolName,
        })),
      });
    }

    // Also stash the building/floor/details/notes inside dossierAnswers
    // (Family doesn't have columns for those). Kept under the foyer
    // namespace so Phase 5 can move them without migration pain.
    const foyerExtras = {
      building: s("foyer_building"),
      floor: s("foyer_floor"),
      details: s("foyer_details"),
      notes: s("foyer_notes"),
    };

    // Phase 4 — completion now honors the tenant's per-field overrides
    // from inscriptionFormConfig (hidden / required toggles).
    const tenantFormConfig = await loadInscriptionFormConfig(tenantId);
    const complete = evaluateFoyerComplete(
      { addressCaza, addressVillage, addressStreet },
      tenantFormConfig,
    );

    await db.application.update({
      where: { id: applicationId },
      data: {
        dossierAnswers: mergeDossierAnswers(
          app.dossierAnswers,
          "foyer",
          foyerExtras,
        ),
        tabsCompleted: mergeTabsCompleted(app.tabsCompleted, "foyer", complete),
      },
    });
    revalidatePath(`/parent/inscriptions/${applicationId}/edit`);
    return { ok: true };
  });
}

// Autorisations (droits à l'image) ───────────────────────

export async function saveAutorisationsTab(
  applicationId: string,
  payload: {
    imageRightsSite: boolean | null;
    imageRightsBook: boolean | null;
    imageRightsSocial: boolean | null;
    imageRightsRadio: boolean | null;
    quitterSeul: boolean | null;
  },
): Promise<{ ok: boolean; error?: string }> {
  const user = await requireDossierActor();
  const tenantId = user.tenantId;
  if (!tenantId) return { ok: false, error: "no-tenant" };

  return runWithTenant({ tenantId, slug: null }, async () => {
    const app = await loadApplicationOwnedBy(applicationId, user);
    if (!app) return { ok: false, error: "not-found" };
    if (!statusEditableFor(app.status, user)) return { ok: false, error: "locked" };

    // Image rights are household-level → saved on the Family so siblings
    // registered later inherit the same consents.
    const guardian = await db.guardian.findUnique({
      where: { userId: user.id },
      select: { familyId: true },
    });
    if (guardian?.familyId) {
      await db.family.update({
        where: { id: guardian.familyId },
        data: {
          imageRightsSite: payload.imageRightsSite,
          imageRightsBook: payload.imageRightsBook,
          imageRightsSocial: payload.imageRightsSocial,
          imageRightsRadio: payload.imageRightsRadio,
          imageRightsAnsweredAt:
            payload.imageRightsSite !== null ? new Date() : null,
        },
      });
    }

    const tenantFormConfig = await loadInscriptionFormConfig(tenantId);
    const complete = evaluateAutorisationsComplete(payload, tenantFormConfig);

    await db.application.update({
      where: { id: applicationId },
      data: {
        // quitter_seul isn't a Family field — keep it in dossierAnswers so the
        // acceptance bridge can write it to the year's registration.
        dossierAnswers: mergeDossierAnswers(app.dossierAnswers, "autorisations", {
          quitterSeul: payload.quitterSeul,
        }),
        tabsCompleted: mergeTabsCompleted(
          app.tabsCompleted,
          "autorisations",
          complete,
        ),
      },
    });
    revalidatePath(`/parent/inscriptions/${applicationId}/edit`);
    return { ok: true };
  });
}

// Scolarité ───────────────────────

export async function saveScolariteTab(
  applicationId: string,
  payload: unknown,
): Promise<{ ok: boolean; error?: string }> {
  const user = await requireDossierActor();
  const tenantId = user.tenantId;
  if (!tenantId) return { ok: false, error: "no-tenant" };

  const { parseScolarite } = await import("@/lib/dossier-content");
  const {
    classifyNiveau,
    isFirstYearNiveau,
    parsePedagogique,
    isPedagogiqueCompleteFor,
  } = await import("@/lib/pedagogique");
  const { scolariteFromAnswers } = await import("@/lib/scolarite-config");

  return runWithTenant({ tenantId, slug: null }, async () => {
    const app = await db.application.findUnique({
      where: dossierWhereFor(applicationId, user),
      select: { id: true, dossierAnswers: true, tabsCompleted: true },
    });
    if (!app) return { ok: false, error: "not-found" };
    stampAdminEdit(applicationId, user);

    const raw =
      payload && typeof payload === "object"
        ? (payload as Record<string, unknown>)
        : {};

    // Config-native tab sends flat FieldsRenderer answers → rebuild the two
    // canonical nested stores (ScolariteData + PedagogiqueData). Fall back to
    // the legacy nested shape for any pre-migration client.
    const rebuilt =
      raw.answers && typeof raw.answers === "object"
        ? scolariteFromAnswers(raw.answers as Record<string, string>)
        : {
            scolarite: parseScolarite(payload),
            pedagogique: parsePedagogique(raw.pedagogique),
          };
    const data = rebuilt.scolarite;
    const pedagogique = rebuilt.pedagogique;

    // Establishment + niveau are structural selects → Application columns.
    const newEstablishmentId =
      typeof raw.establishmentId === "string" && raw.establishmentId
        ? raw.establishmentId
        : null;
    const newNiveau =
      typeof raw.niveau === "string" && raw.niveau ? raw.niveau : null;

    if (newEstablishmentId) {
      const est = await db.establishment.findUnique({
        where: { id: newEstablishmentId },
        select: { id: true },
      });
      if (!est) return { ok: false, error: "establishment-not-found" };
    }

    const niveauGroup = classifyNiveau(newNiveau);
    const pedagogiqueComplete = isPedagogiqueCompleteFor(
      niveauGroup,
      pedagogique,
    );

    // Phase 4: completion now respects tenant per-field overrides.
    // Each scalar field's required-ness comes from the registry +
    // tenant override merge; hidden fields are skipped entirely.
    const tenantFormConfig = await loadInscriptionFormConfig(tenantId);
    const need = (key: string) =>
      isFieldRequiredEffective(key, tenantFormConfig);
    const missing = (key: string, value: unknown): boolean => {
      if (!need(key)) return false;
      if (typeof value === "string") return !value.trim();
      if (value === null || value === undefined || value === "") return true;
      return false;
    };
    // PS / TPS = first year: previous school, history and Lebanese-exam
    // dispensation don't apply, so they don't block the tab.
    const firstYear = isFirstYearNiveau(newNiveau);
    const anterioriteOk =
      firstYear ||
      (!missing("scolarite.previous.school", data.previousSchool) &&
        !missing("scolarite.previous.class", data.previousClass) &&
        !(need("scolarite.previous.attendedMlfBefore") &&
          data.attendedMlfBefore === null));
    const scolariteFieldsComplete =
      anterioriteOk &&
      !(need("scolarite.ebep.previous") && data.ebepPrevious === null) &&
      !(need("scolarite.ebep.current") && data.ebepCurrent === null) &&
      !(firstYear === false && need("scolarite.dispense.libanais") && !data.dispenseLibanais) &&
      !missing("scolarite.wishlist.entryDate", data.entryDate) &&
      !(need("scolarite.wishlist.establishment") && !newEstablishmentId) &&
      !(need("scolarite.wishlist.niveau") && !newNiveau?.trim());
    const hardcodedComplete = scolariteFieldsComplete && pedagogiqueComplete;

    // Persist both scolarite and pedagogique blobs in dossierAnswers.
    const mergedAfterScolarite = mergeDossierAnswers(
      app.dossierAnswers,
      "scolarite",
      data as unknown as Record<string, unknown>,
    );
    const mergedWithPedagogique = mergeDossierAnswers(
      mergedAfterScolarite,
      "pedagogique",
      pedagogique as unknown as Record<string, unknown>,
    );

    await db.application.update({
      where: { id: applicationId },
      data: {
        establishmentId: newEstablishmentId,
        niveau: newNiveau,
        requestedLevel: newNiveau,
        dossierAnswers: mergedWithPedagogique,
        tabsCompleted: mergeTabsCompleted(
          app.tabsCompleted,
          "scolarite",
          hardcodedComplete,
        ),
      },
    });
    revalidatePath(`/parent/inscriptions/${applicationId}/edit`);
    revalidatePath("/parent/dashboard");
    return { ok: true };
  });
}

// Transport ───────────────────────

export async function saveTransportTab(
  applicationId: string,
  payload: unknown,
): Promise<{ ok: boolean; error?: string }> {
  const user = await requireDossierActor();
  const tenantId = user.tenantId;
  if (!tenantId) return { ok: false, error: "no-tenant" };


  return runWithTenant({ tenantId, slug: null }, async () => {
    const app = await loadApplicationOwnedBy(applicationId, user);
    if (!app) return { ok: false, error: "not-found" };
    if (!statusEditableFor(app.status, user)) return { ok: false, error: "locked" };

    // Config-native Services answers (Dars vocabulary, keyed by field key) sent
    // by the entity-fields Transport tab. Coerce to strings; store as-is so the
    // shape round-trips to Dars and parseTransport reads it.
    const raw =
      payload && typeof payload === "object"
        ? (payload as Record<string, unknown>)
        : {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === "string") out[k] = v;
      else if (typeof v === "boolean") out[k] = v ? "yes" : "no";
    }

    // Maternelle (PS/MS/GS) → collation obligatoire: force Oui so it neither
    // blocks completion nor can be saved as Non.
    const appRow = await db.application.findUnique({
      where: { id: applicationId },
      select: { niveau: true, existingStudentId: true },
    });
    if (isMaternelleNiveau(appRow?.niveau)) out.collations = "yes";

    // Completeness is 100% CONFIG-DRIVEN (unification rule): the same
    // /settings "Services" config that renders this tab decides "rempli".
    // showIf-hidden fields (Aller/Retour when autocar = Non, the transport
    // address when adresse_diff = Non) are never counted as missing.
    const tenantRow = await unscopedDb().tenant.findUnique({
      where: { id: tenantId },
      select: { studentFieldsConfig: true },
    });
    const entityCfg = parseEntityFieldsConfig(tenantRow?.studentFieldsConfig);
    const complete =
      missingRequiredOnForm(entityCfg, ["Services"], out, {
        renewal: appRow?.existingStudentId != null,
      }).length === 0;

    await db.application.update({
      where: { id: applicationId },
      data: {
        dossierAnswers: mergeDossierAnswers(
          app.dossierAnswers,
          "transport",
          out,
        ),
        tabsCompleted: mergeTabsCompleted(
          app.tabsCompleted,
          "transport",
          complete,
        ),
      },
    });
    revalidatePath(`/parent/inscriptions/${applicationId}/edit`);
    return { ok: true };
  });
}

// setDossierTabCompleted (Phase-1 "mark this placeholder tab done" action)
// was removed: every tab now computes real completeness in its own save
// action, and the endpoint let any dossier owner forge a green badge.

// ── Autres contacts tab (urgence + pickup lists) ──────────────────


/**
 * Bulk save for the config-driven Contacts tab (repeater edition). Receives the
 * FieldsRenderer answers (contacts_urgence / contacts_pickup = JSON arrays of
 * {relation,lastName,firstName,phoneMobile,phoneHome}) and rewrites the
 * ApplicationContact rows. The canonical store stays ApplicationContact, so the
 * acceptance bridge (→ authorized_persons) is untouched.
 */
export async function saveContactsTab(
  applicationId: string,
  payload: unknown,
): Promise<{ ok: boolean; error?: string }> {
  const user = await requireDossierActor();
  const tenantId = user.tenantId;
  if (!tenantId) return { ok: false, error: "no-tenant" };

  return runWithTenant({ tenantId, slug: null }, async () => {
    const app = await loadApplicationOwnedBy(applicationId, user);
    if (!app) return { ok: false, error: "not-found" };
    if (!statusEditableFor(app.status, user)) return { ok: false, error: "locked" };

    const ans =
      payload && typeof payload === "object"
        ? (payload as Record<string, unknown>)
        : {};
    const parseRows = (v: unknown): Array<Record<string, string>> => {
      if (typeof v !== "string" || !v) return [];
      try {
        const arr = JSON.parse(v);
        if (!Array.isArray(arr)) return [];
        return arr.map((r) => {
          const o: Record<string, string> = {};
          if (r && typeof r === "object") {
            for (const [k, val] of Object.entries(r as Record<string, unknown>)) {
              o[k] = typeof val === "string" ? val : "";
            }
          }
          return o;
        });
      } catch {
        return [];
      }
    };

    const toRow = (
      r: Record<string, string>,
      kind: "URGENCE" | "PICKUP",
      order: number,
    ) => ({
      tenantId,
      applicationId,
      kind,
      order,
      firstName: (r.firstName ?? "").trim(),
      lastName: (r.lastName ?? "").trim(),
      relation: (r.relation ?? "").trim() || null,
      phoneMobile: (r.phoneMobile ?? "").trim() || null,
      phoneHome: (r.phoneHome ?? "").trim() || null,
    });

    const rows = [
      ...parseRows(ans.contacts_urgence).map((r, i) => toRow(r, "URGENCE", i)),
      ...parseRows(ans.contacts_pickup).map((r, i) => toRow(r, "PICKUP", i)),
    ].filter((r) => r.firstName || r.lastName);

    // Replace-all semantics (same as the sibling list in saveFoyerTab).
    await db.applicationContact.deleteMany({ where: { applicationId } });
    if (rows.length > 0) {
      await db.applicationContact.createMany({ data: rows });
    }

    await db.application.update({
      where: { id: applicationId },
      data: {
        tabsCompleted: mergeTabsCompleted(app.tabsCompleted, "contacts", true),
      },
    });
    revalidatePath(`/parent/inscriptions/${applicationId}/edit`);
    return { ok: true };
  });
}


// ── Responsables (père / mère / tuteur) ──────────────────────────


/**
 * Save a responsable's FULL parent-field answer set (the two-parent editor on
 * the Responsables tab). Answers are keyed by parent entity-field id and live
 * in ApplicationResponsable.customAnswers; kind = Père/Mère/Tuteur. Creates
 * the row when responsableId is null. firstName/lastName are mirrored from
 * the prenom/nom answers for the card title + acceptance bridge.
 */
/** Labels of the required parent fields a responsable left empty (incl. the
 *  name, which is always required even if not flagged in the config). Empty
 *  array ⇒ this responsable is complete. */
function missingResponsableFields(
  answers: Record<string, string>,
  parentConfig: EntityFieldsConfig,
): string[] {
  const missing: string[] = [];
  if (!(answers.nom && answers.nom.trim())) {
    missing.push(parentConfig.fields.find((f) => f.id === "nom")?.label ?? "Nom");
  }
  for (const f of parentConfig.fields) {
    if (f.id === "nom") continue; // handled above
    if (!f.required || !evaluateShowIf(f, answers)) continue;
    if (evaluateDisableIf(f, answers)) continue;
    if ((answers[f.id]?.trim().length ?? 0) === 0) missing.push(f.label);
  }
  return missing;
}

/** A responsable's saved answers satisfy the required parent fields (+ a name). */
function responsableComplete(
  answers: Record<string, string>,
  parentConfig: EntityFieldsConfig,
): boolean {
  return missingResponsableFields(answers, parentConfig).length === 0;
}

/** Recompute the Responsables tab badge: complete when ≥1 saved responsable
 *  satisfies the required parent fields. */
async function refreshResponsablesCompletion(
  applicationId: string,
  tabsCompleted: unknown,
  tenantId: string,
): Promise<void> {
  const tenant = await unscopedDb().tenant.findUnique({
    where: { id: tenantId },
    select: { parentFieldsConfig: true },
  });
  const cfg = parseEntityFieldsConfig(tenant?.parentFieldsConfig);
  const rows = await db.applicationResponsable.findMany({
    where: { applicationId },
    select: { customAnswers: true },
  });
  const anyComplete = rows.some((r) => {
    const ca = (r.customAnswers ?? {}) as Record<string, unknown>;
    const ans: Record<string, string> = {};
    for (const [k, v] of Object.entries(ca)) if (typeof v === "string") ans[k] = v;
    return responsableComplete(ans, cfg);
  });
  await db.application.update({
    where: { id: applicationId },
    data: { tabsCompleted: mergeTabsCompleted(tabsCompleted, "responsables", anyComplete) },
  });
}

/**
 * Make `rowId` the dossier's financially responsible parent — the only one:
 * the mark is taken off every other responsable of the dossier in the same
 * transaction. See src/lib/financial-responsible.ts.
 */
async function writeFinancialMark(
  applicationId: string,
  rowId: string,
  kind: ResponsableKind,
): Promise<void> {
  await db.$transaction(async (tx) => {
    await tx.applicationResponsable.updateMany({
      where: { applicationId, NOT: { id: rowId } },
      data: { financiallyResponsible: null },
    });
    await tx.applicationResponsable.updateMany({
      where: { id: rowId, applicationId },
      data: { financiallyResponsible: financialValueFor(kind) },
    });
  });
}

export async function saveResponsableAnswers(
  applicationId: string,
  responsableId: string | null,
  payload: {
    kind: string;
    answers: Record<string, string>;
    /**
     * True when the family chose THIS responsable as the financially
     * responsible parent. Absent otherwise: a card save never removes a mark.
     */
    financial?: boolean;
  },
): Promise<{ ok: boolean; error?: string; id?: string }> {
  const user = await requireDossierActor();
  const tenantId = user.tenantId;
  if (!tenantId) return { ok: false, error: "no-tenant" };
  const kind = (["PERE", "MERE", "TUTEUR", "AUTRE"] as const).includes(
    payload.kind as "PERE" | "MERE" | "TUTEUR" | "AUTRE",
  )
    ? (payload.kind as "PERE" | "MERE" | "TUTEUR" | "AUTRE")
    : "AUTRE";

  // Keep only non-empty string answers.
  const answers: Record<string, string> = {};
  for (const [k, v] of Object.entries(payload.answers ?? {})) {
    if (typeof v === "string" && v.trim()) answers[k] = v.trim();
  }
  const firstName = (answers.prenom ?? "").slice(0, 80) || null;
  const lastName = (answers.nom ?? "").slice(0, 80) || null;

  return runWithTenant({ tenantId, slug: null }, async () => {
    const app = await db.application.findUnique({
      where: dossierWhereFor(applicationId, user),
      select: { id: true, status: true, tabsCompleted: true },
    });
    if (!app) return { ok: false, error: "not-found" };
    stampAdminEdit(applicationId, user);
    if (!statusEditableFor(app.status, user)) {
      return { ok: false, error: "locked" };
    }
    const data = {
      kind,
      firstName,
      lastName,
      customAnswers: answers as Prisma.InputJsonValue,
    };
    let rowId = responsableId ?? "";
    if (responsableId) {
      const existing = await db.applicationResponsable.findUnique({
        where: { id: responsableId },
        select: { applicationId: true },
      });
      if (!existing || existing.applicationId !== applicationId) {
        return { ok: false, error: "not-found" };
      }
      await db.applicationResponsable.update({ where: { id: responsableId }, data });
    } else {
      const maxOrder = await db.applicationResponsable.aggregate({
        where: { applicationId },
        _max: { order: true },
      });
      const created = await db.applicationResponsable.create({
        data: { tenantId, applicationId, order: (maxOrder._max.order ?? -1) + 1, ...data },
        select: { id: true },
      });
      rowId = created.id;
    }
    if (payload.financial === true) {
      await writeFinancialMark(applicationId, rowId, kind);
    } else {
      // The stored value names the row's own kind: keep it in step when the
      // "Lien" of an already marked responsable is changed.
      await db.applicationResponsable.updateMany({
        where: { id: rowId, applicationId, financiallyResponsible: { not: null } },
        data: { financiallyResponsible: financialValueFor(kind) },
      });
    }
    await refreshResponsablesCompletion(applicationId, app.tabsCompleted, tenantId);
    revalidatePath(`/parent/inscriptions/${applicationId}/edit`);
    // The id lets the form keep working on the card it just created.
    return { ok: true, id: rowId };
  });
}

/**
 * The family picks which SAVED responsable is the financially responsible
 * parent. Saved at once (it is one radio across the cards), separately from
 * the card's own fields.
 */
export async function setFinancialResponsable(
  applicationId: string,
  responsableId: string,
): Promise<{ ok: boolean; error?: string }> {
  const user = await requireDossierActor();
  const tenantId = user.tenantId;
  if (!tenantId) return { ok: false, error: "no-tenant" };
  return runWithTenant({ tenantId, slug: null }, async () => {
    const app = await db.application.findUnique({
      where: dossierWhereFor(applicationId, user),
      select: { id: true, status: true },
    });
    if (!app) return { ok: false, error: "not-found" };
    if (!statusEditableFor(app.status, user)) return { ok: false, error: "locked" };
    const row = await db.applicationResponsable.findUnique({
      where: { id: responsableId },
      select: { applicationId: true, kind: true },
    });
    if (!row || row.applicationId !== applicationId) {
      return { ok: false, error: "not-found" };
    }
    stampAdminEdit(applicationId, user);
    await writeFinancialMark(applicationId, responsableId, row.kind);
    revalidatePath(`/parent/inscriptions/${applicationId}/edit`);
    return { ok: true };
  });
}

export async function deleteResponsable(
  applicationId: string,
  responsableId: string,
): Promise<{ ok: boolean; error?: string }> {
  const user = await requireDossierActor();
  const tenantId = user.tenantId;
  if (!tenantId) return { ok: false, error: "no-tenant" };

  return runWithTenant({ tenantId, slug: null }, async () => {
    const app = await db.application.findUnique({
      where: dossierWhereFor(applicationId, user),
      select: { id: true, status: true, tabsCompleted: true },
    });
    if (!app) return { ok: false, error: "not-found" };
    stampAdminEdit(applicationId, user);
    if (!statusEditableFor(app.status, user)) {
      return { ok: false, error: "locked" };
    }
    const existing = await db.applicationResponsable.findUnique({
      where: { id: responsableId },
      select: { applicationId: true },
    });
    if (!existing || existing.applicationId !== applicationId) {
      return { ok: false, error: "not-found" };
    }
    await db.applicationResponsable.delete({ where: { id: responsableId } });
    await refreshResponsablesCompletion(applicationId, app.tabsCompleted, tenantId);
    revalidatePath(`/parent/inscriptions/${applicationId}/edit`);
    return { ok: true };
  });
}

// ── Santé tab ────────────────────────────────────────────────────

export async function saveSanteTab(
  applicationId: string,
  payload: unknown,
): Promise<{ ok: boolean; error?: string }> {
  const user = await requireDossierActor();
  const tenantId = user.tenantId;
  if (!tenantId) return { ok: false, error: "no-tenant" };

  return runWithTenant({ tenantId, slug: null }, async () => {
    const app = await loadApplicationOwnedBy(applicationId, user);
    if (!app) return { ok: false, error: "not-found" };
    if (!statusEditableFor(app.status, user)) return { ok: false, error: "locked" };

    // Config-native answers (yes_no fields = "yes"/"no" strings); stored as-is
    // into dossierAnswers.sante — parseSante reads both shapes.
    const ans =
      payload && typeof payload === "object"
        ? (payload as Record<string, unknown>)
        : {};
    const s = (k: string) => (typeof ans[k] === "string" ? (ans[k] as string) : "");
    const out: Record<string, string> = {
      allergies: s("allergies"),
      traitement: s("traitement"),
      doctorName: s("doctorName"),
      doctorPhone: s("doctorPhone"),
      vaccinationsUpToDate: s("vaccinationsUpToDate"),
      hasPai: s("hasPai"),
      paiDetails: s("paiDetails"),
      diet: s("diet"),
      notes: s("notes"),
    };

    // Phase 4 — completion respects tenant overrides. Vaccinations + PAI
    // are required by default; admin can flip either to optional or
    // hide them entirely.
    const tenantFormConfig = await loadInscriptionFormConfig(tenantId);
    const need = (key: string) =>
      isFieldRequiredEffective(key, tenantFormConfig);
    let complete = true;
    if (need("sante.info.vaccinationsUpToDate") && !out.vaccinationsUpToDate) {
      complete = false;
    }
    if (complete && need("sante.info.hasPai") && !out.hasPai) {
      complete = false;
    }

    await db.application.update({
      where: { id: applicationId },
      data: {
        dossierAnswers: mergeDossierAnswers(app.dossierAnswers, "sante", out),
        tabsCompleted: mergeTabsCompleted(app.tabsCompleted, "sante", complete),
      },
    });
    revalidatePath(`/parent/inscriptions/${applicationId}/edit`);
    return { ok: true };
  });
}

// ── Finance tab ──────────────────────────────────────────────────

export async function saveFinanceTab(
  applicationId: string,
  payload: unknown,
): Promise<{ ok: boolean; error?: string }> {
  const user = await requireDossierActor();
  const tenantId = user.tenantId;
  if (!tenantId) return { ok: false, error: "no-tenant" };

  return runWithTenant({ tenantId, slug: null }, async () => {
    const app = await loadApplicationOwnedBy(applicationId, user);
    if (!app) return { ok: false, error: "not-found" };
    if (!statusEditableFor(app.status, user)) return { ok: false, error: "locked" };

    // Config-native answers: acks + comité as "yes"/"no", caisse* as value
    // strings. Stored as-is into dossierAnswers.finance — parseFinance reads
    // both shapes.
    const ans =
      payload && typeof payload === "object"
        ? (payload as Record<string, unknown>)
        : {};
    const s = (k: string) => (typeof ans[k] === "string" ? (ans[k] as string) : "");
    const out: Record<string, string> = {
      acknowledgedReglementInterieur: s("acknowledgedReglementInterieur"),
      acknowledgedReglementFinancier: s("acknowledgedReglementFinancier"),
      acknowledgedDroitsEntreeMlf: s("acknowledgedDroitsEntreeMlf"),
      comiteParents: s("comiteParents"),
      caisseLbp: s("caisseLbp"),
      caisseLbpAutreAmount: s("caisseLbpAutreAmount"),
      caisseUsd: s("caisseUsd"),
      caisseUsdAutreAmount: s("caisseUsdAutreAmount"),
    };

    // Phase 4 — completion respects tenant overrides. Three acks +
    // comité are required by default; admin can flip any to optional
    // or hide. Caisse de solidarité stays optional in all cases.
    const tenantFormConfig = await loadInscriptionFormConfig(tenantId);
    const need = (key: string) =>
      isFieldRequiredEffective(key, tenantFormConfig);
    const isYes = (v: string | undefined) => v === "yes";
    let complete = true;
    if (need("finance.reglements.ackInterieur") && !isYes(out.acknowledgedReglementInterieur)) {
      complete = false;
    }
    if (complete && need("finance.reglements.ackFinancier") && !isYes(out.acknowledgedReglementFinancier)) {
      complete = false;
    }
    if (complete && need("finance.droitsMlf.ack") && !isYes(out.acknowledgedDroitsEntreeMlf)) {
      complete = false;
    }
    if (complete && need("finance.comite.subscribe") && !out.comiteParents) {
      complete = false;
    }

    await db.application.update({
      where: { id: applicationId },
      data: {
        dossierAnswers: mergeDossierAnswers(app.dossierAnswers, "finance", out),
        tabsCompleted: mergeTabsCompleted(
          app.tabsCompleted,
          "finance",
          complete,
        ),
      },
    });
    revalidatePath(`/parent/inscriptions/${applicationId}/edit`);
    return { ok: true };
  });
}

// ── Justificatifs tab (file uploads) ─────────────────────────────

/**
 * Upload one dossier file to storage. Returns the storage path + original name
 * to embed in a `file` field's answer. ~4 MB cap (Vercel request limit).
 */
export async function uploadDossierFile(
  formData: FormData,
): Promise<{ ok: boolean; path?: string; name?: string; error?: string }> {
  const user = await requireDossierActor();
  if (!user.tenantId) return { ok: false, error: "no-tenant" };
  const file = formData.get("file");
  if (!(file instanceof File) || file.size === 0) {
    return { ok: false, error: "no-file" };
  }
  if (file.size > 4 * 1024 * 1024) return { ok: false, error: "too-large" };
  const { uploadDocument } = await import("@/lib/storage");
  try {
    const res = await uploadDocument(user.tenantId, file);
    if (!res) return { ok: false, error: "storage-not-configured" };
    return { ok: true, path: res.path, name: file.name };
  } catch {
    return { ok: false, error: "upload-failed" };
  }
}

/**
 * Save the Justificatifs tab — config-driven `file` fields whose answers are
 * {path,name} JSON strings (uploaded via uploadDossierFile). Stored under
 * dossierAnswers.justificatifs.
 */
export async function saveJustificatifsTab(
  applicationId: string,
  payload: unknown,
): Promise<{ ok: boolean; error?: string }> {
  const user = await requireDossierActor();
  const tenantId = user.tenantId;
  if (!tenantId) return { ok: false, error: "no-tenant" };

  return runWithTenant({ tenantId, slug: null }, async () => {
    const app = await loadApplicationOwnedBy(applicationId, user);
    if (!app) return { ok: false, error: "not-found" };
    if (!statusEditableFor(app.status, user)) return { ok: false, error: "locked" };

    const ans =
      payload && typeof payload === "object"
        ? (payload as Record<string, unknown>)
        : {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(ans)) {
      if (typeof v === "string" && v) out[k] = v;
    }

    await db.application.update({
      where: { id: applicationId },
      data: {
        dossierAnswers: mergeDossierAnswers(
          app.dossierAnswers,
          "justificatifs",
          out,
        ),
        tabsCompleted: mergeTabsCompleted(app.tabsCompleted, "justificatifs", true),
      },
    });
    revalidatePath(`/parent/inscriptions/${applicationId}/edit`);
    return { ok: true };
  });
}

// ── Validation tab ───────────────────────────────────────────────

export async function saveValidationAck(
  applicationId: string,
  acknowledged: boolean,
): Promise<{ ok: boolean; error?: string }> {
  const user = await requireDossierActor();
  const tenantId = user.tenantId;
  if (!tenantId) return { ok: false, error: "no-tenant" };

  return runWithTenant({ tenantId, slug: null }, async () => {
    const app = await loadApplicationOwnedBy(applicationId, user);
    if (!app) return { ok: false, error: "not-found" };
    if (!statusEditableFor(app.status, user)) return { ok: false, error: "locked" };

    const dossier =
      app.dossierAnswers && typeof app.dossierAnswers === "object"
        ? (app.dossierAnswers as Record<string, unknown>)
        : {};
    const validation = {
      ...(dossier.validation && typeof dossier.validation === "object"
        ? (dossier.validation as Record<string, unknown>)
        : {}),
      acknowledged,
    };

    // Phase 4 — if admin hides or marks-optional the ack field, the
    // validation tab passes regardless of the checkbox state.
    const tenantFormConfig = await loadInscriptionFormConfig(tenantId);
    const ackRequired = isFieldRequiredEffective(
      "validation.ack.acknowledged",
      tenantFormConfig,
    );
    const complete = ackRequired ? acknowledged : true;

    await db.application.update({
      where: { id: applicationId },
      data: {
        dossierAnswers: mergeDossierAnswers(app.dossierAnswers, "validation", validation),
        tabsCompleted: mergeTabsCompleted(
          app.tabsCompleted,
          "validation",
          complete,
        ),
      },
    });
    revalidatePath(`/parent/inscriptions/${applicationId}/edit`);
    return { ok: true };
  });
}
