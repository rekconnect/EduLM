"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { unscopedDb } from "@/lib/db";
import { requireLiveUser, requireRole } from "@/lib/session";
import { LOCALES, type Locale } from "@/i18n/config";
import { getLocale } from "next-intl/server";
import {
  parseTenantInscriptionFormConfig,
  resolveFields,
  type ResolvedField,
  type TenantInscriptionFormConfig,
  type DossierLocale,
} from "@/lib/inscription-fields-resolver";
import { fieldsForTab, type DossierTab } from "@/lib/inscription-fields-registry";
import {
  SIGNUP_RETENTION_MAX_DAYS,
  SIGNUP_RETENTION_MIN_DAYS,
  getRetentionState,
  hasOpenCampaign,
  latestSignupPromise,
  nextSignupRetentionSince,
} from "@/lib/signup-retention";

export type SettingsResult =
  | { ok: true }
  // `keys`: the field keys at fault, with error "duplicate-keys".
  | { ok: false; error: string; keys?: string[] };

const HEX_RE = /^#[0-9a-fA-F]{6}$/;

// ─── General ──────────────────────────────────────────────────

const generalSchema = z.object({
  name: z.string().trim().min(1).max(120),
  defaultLocale: z.enum(LOCALES as readonly [Locale, ...Locale[]]),
  enabledLocales: z.array(z.enum(LOCALES as readonly [Locale, ...Locale[]])).min(1),
  timeZone: z.string().trim().min(1).max(64),
});

export async function updateGeneralSettings(
  formData: FormData,
): Promise<SettingsResult> {
  const user = await requireRole("SCHOOL_ADMIN");
  if (!user.tenantId) return { ok: false, error: "no-tenant" };

  const enabledLocales = formData.getAll("enabledLocales").map(String);
  const parsed = generalSchema.safeParse({
    name: String(formData.get("name") ?? ""),
    defaultLocale: String(formData.get("defaultLocale") ?? ""),
    enabledLocales,
    timeZone: String(formData.get("timeZone") ?? ""),
  });
  if (!parsed.success) return { ok: false, error: "validation" };

  if (!parsed.data.enabledLocales.includes(parsed.data.defaultLocale)) {
    return { ok: false, error: "default-not-enabled" };
  }

  await unscopedDb().tenant.update({
    where: { id: user.tenantId },
    data: {
      name: parsed.data.name,
      defaultLocale: parsed.data.defaultLocale,
      enabledLocales: parsed.data.enabledLocales,
      timeZone: parsed.data.timeZone,
    },
  });

  revalidatePath("/", "layout");
  return { ok: true };
}

// ─── Identity / Branding ──────────────────────────────────────

const brandingSchema = z.object({
  brandLight: z.string().trim().regex(HEX_RE).optional().or(z.literal("")),
  brandDark: z.string().trim().regex(HEX_RE).optional().or(z.literal("")),
  logoUrl: z.string().trim().url().max(500).optional().or(z.literal("")),
});

export async function updateBranding(
  formData: FormData,
): Promise<SettingsResult> {
  const user = await requireRole("SCHOOL_ADMIN");
  if (!user.tenantId) return { ok: false, error: "no-tenant" };

  const parsed = brandingSchema.safeParse({
    brandLight: String(formData.get("brandLight") ?? ""),
    brandDark: String(formData.get("brandDark") ?? ""),
    logoUrl: String(formData.get("logoUrl") ?? ""),
  });
  if (!parsed.success) return { ok: false, error: "validation" };

  await unscopedDb().tenant.update({
    where: { id: user.tenantId },
    data: {
      brandLight: parsed.data.brandLight || null,
      brandDark: parsed.data.brandDark || null,
      logoUrl: parsed.data.logoUrl || null,
    },
  });

  revalidatePath("/", "layout");
  return { ok: true };
}

export async function resetBranding(): Promise<SettingsResult> {
  const user = await requireRole("SCHOOL_ADMIN");
  if (!user.tenantId) return { ok: false, error: "no-tenant" };

  await unscopedDb().tenant.update({
    where: { id: user.tenantId },
    data: { brandLight: null, brandDark: null, logoUrl: null },
  });

  revalidatePath("/", "layout");
  return { ok: true };
}

// ─── Contact info ─────────────────────────────────────────────

const contactSchema = z.object({
  address: z.string().trim().max(500).optional().or(z.literal("")),
  phone: z.string().trim().max(40).optional().or(z.literal("")),
  contactEmail: z
    .string()
    .trim()
    .email()
    .max(200)
    .optional()
    .or(z.literal("")),
  websiteUrl: z
    .string()
    .trim()
    .url()
    .max(500)
    .optional()
    .or(z.literal("")),
});

export async function updateContactInfo(
  formData: FormData,
): Promise<SettingsResult> {
  const user = await requireRole("SCHOOL_ADMIN");
  if (!user.tenantId) return { ok: false, error: "no-tenant" };

  const parsed = contactSchema.safeParse({
    address: String(formData.get("address") ?? ""),
    phone: String(formData.get("phone") ?? ""),
    contactEmail: String(formData.get("contactEmail") ?? ""),
    websiteUrl: String(formData.get("websiteUrl") ?? ""),
  });
  if (!parsed.success) return { ok: false, error: "validation" };

  await unscopedDb().tenant.update({
    where: { id: user.tenantId },
    data: {
      address: parsed.data.address || null,
      phone: parsed.data.phone || null,
      contactEmail: parsed.data.contactEmail || null,
      websiteUrl: parsed.data.websiteUrl || null,
    },
  });

  revalidatePath("/", "layout");
  return { ok: true };
}

// ─── Billing defaults ─────────────────────────────────────────

const billingSchema = z.object({
  defaultCurrency: z.string().trim().length(3),
  defaultInvoiceDueOffsetDays: z.coerce.number().int().min(0).max(365),
  invoiceFooterText: z.string().trim().max(2000).optional().or(z.literal("")),
  invoiceNumberPrefix: z
    .string()
    .trim()
    .max(20)
    .optional()
    .or(z.literal("")),
  invoiceNumberPadding: z.coerce.number().int().min(0).max(10),
});

export async function updateBillingDefaults(
  formData: FormData,
): Promise<SettingsResult> {
  const user = await requireRole("SCHOOL_ADMIN");
  if (!user.tenantId) return { ok: false, error: "no-tenant" };

  const parsed = billingSchema.safeParse({
    defaultCurrency: String(formData.get("defaultCurrency") ?? "").toUpperCase(),
    defaultInvoiceDueOffsetDays: formData.get("defaultInvoiceDueOffsetDays"),
    invoiceFooterText: String(formData.get("invoiceFooterText") ?? ""),
    invoiceNumberPrefix: String(formData.get("invoiceNumberPrefix") ?? ""),
    invoiceNumberPadding: formData.get("invoiceNumberPadding"),
  });
  if (!parsed.success) return { ok: false, error: "validation" };

  await unscopedDb().tenant.update({
    where: { id: user.tenantId },
    data: {
      defaultCurrency: parsed.data.defaultCurrency,
      defaultInvoiceDueOffsetDays: parsed.data.defaultInvoiceDueOffsetDays,
      invoiceFooterText: parsed.data.invoiceFooterText || null,
      invoiceNumberPrefix: parsed.data.invoiceNumberPrefix || null,
      invoiceNumberPadding: parsed.data.invoiceNumberPadding,
    },
  });

  revalidatePath("/", "layout");
  return { ok: true };
}

// ─── Email defaults ───────────────────────────────────────────

const emailSchema = z.object({
  emailSenderName: z
    .string()
    .trim()
    .max(120)
    .optional()
    .or(z.literal("")),
  emailSignature: z
    .string()
    .trim()
    .max(1000)
    .optional()
    .or(z.literal("")),
});

export async function updateEmailDefaults(
  formData: FormData,
): Promise<SettingsResult> {
  const user = await requireRole("SCHOOL_ADMIN");
  if (!user.tenantId) return { ok: false, error: "no-tenant" };

  const parsed = emailSchema.safeParse({
    emailSenderName: String(formData.get("emailSenderName") ?? ""),
    emailSignature: String(formData.get("emailSignature") ?? ""),
  });
  if (!parsed.success) return { ok: false, error: "validation" };

  await unscopedDb().tenant.update({
    where: { id: user.tenantId },
    data: {
      emailSenderName: parsed.data.emailSenderName || null,
      emailSignature: parsed.data.emailSignature || null,
    },
  });

  revalidatePath("/", "layout");
  return { ok: true };
}

// ─── Loader ───────────────────────────────────────────────────

export async function loadTenantSettings() {
  const user = await requireLiveUser();
  if (!user.tenantId) return null;
  return unscopedDb().tenant.findUnique({
    where: { id: user.tenantId },
    select: {
      id: true,
      name: true,
      slug: true,
      defaultLocale: true,
      enabledLocales: true,
      timeZone: true,
      brandLight: true,
      brandDark: true,
      logoUrl: true,
      address: true,
      phone: true,
      contactEmail: true,
      websiteUrl: true,
      defaultCurrency: true,
      defaultInvoiceDueOffsetDays: true,
      invoiceFooterText: true,
      invoiceNumberPrefix: true,
      invoiceNumberPadding: true,
      emailSenderName: true,
      emailSignature: true,
      familyCodePrefix: true,
      familyCodePadding: true,
      familyCodeNextSequence: true,
    },
  });
}

// ─── Family code format (Round 4) ──────────────────────────────

const familyCodeSchema = z.object({
  familyCodePrefix: z.string().trim().max(16).optional(),
  familyCodePadding: z.coerce.number().int().min(0).max(8),
});

export async function updateFamilyCodeSettings(
  formData: FormData,
): Promise<SettingsResult> {
  const user = await requireRole("SCHOOL_ADMIN");
  if (!user.tenantId) return { ok: false, error: "no-tenant" };

  const parsed = familyCodeSchema.safeParse({
    familyCodePrefix: String(formData.get("familyCodePrefix") ?? "").trim() || undefined,
    familyCodePadding: formData.get("familyCodePadding") ?? 4,
  });
  if (!parsed.success) return { ok: false, error: "validation" };

  await unscopedDb().tenant.update({
    where: { id: user.tenantId },
    data: {
      familyCodePrefix: parsed.data.familyCodePrefix ?? null,
      familyCodePadding: parsed.data.familyCodePadding,
    },
  });
  revalidatePath("/settings");
  return { ok: true };
}

// ── Abandoned sign-ups: automatic purge ─────────────────────────

/**
 * The delay after which a self-registered parent account that never started a
 * dossier is deleted (null = never), plus what the form needs to explain why
 * nothing happens: is the daily job configured, is a campaign open.
 * Rules: src/lib/signup-retention.ts.
 */
export async function loadSignupRetention(): Promise<{
  days: number | null;
  jobConfigured: boolean;
  campaignOpen: boolean;
  /**
   * Set while a SHORTENED delay is not in force yet (families were holding a
   * later date): the two days to show the admin, already formatted in the
   * request locale and the school's time zone.
   */
  transition: { noDeletionBefore: string; newDelayFrom: string } | null;
}> {
  const user = await requireRole("SCHOOL_ADMIN");
  const jobConfigured = Boolean(process.env.CRON_SECRET);
  if (!user.tenantId) {
    return { days: null, jobConfigured, campaignOpen: false, transition: null };
  }
  const now = new Date();
  const [state, campaignOpen, tenant, locale] = await Promise.all([
    getRetentionState(user.tenantId, now),
    hasOpenCampaign(user.tenantId, now),
    unscopedDb().tenant.findUnique({
      where: { id: user.tenantId },
      select: { signupRetentionSince: true, timeZone: true },
    }),
    getLocale(),
  ]);
  const days =
    state.status === "off"
      ? null
      : state.status === "active"
        ? state.window.days
        : state.days;
  const since = tenant?.signupRetentionSince ?? null;
  const longDay = (d: Date) => {
    const format = (timeZone: string) =>
      new Intl.DateTimeFormat(locale, { dateStyle: "long", timeZone }).format(d);
    try {
      return format(tenant?.timeZone || "UTC");
    } catch {
      return format("UTC");
    }
  };
  return {
    days,
    jobConfigured,
    campaignOpen,
    transition:
      days !== null && since && since > now
        ? {
            noDeletionBefore: longDay(new Date(since.getTime() + days * 86_400_000)),
            newDelayFrom: longDay(since),
          }
        : null,
  };
}

export async function updateSignupRetention(
  formData: FormData,
): Promise<SettingsResult> {
  const user = await requireRole("SCHOOL_ADMIN");
  if (!user.tenantId) return { ok: false, error: "no-tenant" };

  const raw = String(formData.get("signupRetentionDays") ?? "").trim();
  let days: number | null = null;
  if (raw !== "") {
    const n = Number(raw);
    if (
      !Number.isInteger(n) ||
      n < SIGNUP_RETENTION_MIN_DAYS ||
      n > SIGNUP_RETENTION_MAX_DAYS
    ) {
      return { ok: false, error: "validation" };
    }
    days = n;
  }

  const current = await unscopedDb().tenant.findUnique({
    where: { id: user.tenantId },
    select: { signupRetentionDays: true, signupRetentionSince: true },
  });
  // Only an actual change touches the clock; saving the same value is a
  // no-op. The new starting point is chosen so that no account is deleted
  // before a date it has on screen: switching the rule on, lengthening it, or
  // changing it while no family holds a date starts from now; shortening it
  // while families hold a date takes effect once those dates have passed
  // (see nextSignupRetentionSince).
  if (current && current.signupRetentionDays !== days) {
    const now = new Date();
    await unscopedDb().tenant.update({
      where: { id: user.tenantId },
      data: {
        signupRetentionDays: days,
        signupRetentionSince: nextSignupRetentionSince({
          now,
          oldDays: current.signupRetentionDays,
          oldSince: current.signupRetentionSince,
          newDays: days,
          latestPromise: await latestSignupPromise(user.tenantId, now),
        }),
      },
    });
  }
  revalidatePath("/settings");
  revalidatePath("/admissions-admin");
  return { ok: true };
}

// ── Dossier-state defaults (services gate) per context ──────────

/** Tabs whose fields live in the System-B registry (hardcoded components). */
const REGISTRY_TABS: DossierTab[] = ["validation"];

/**
 * Resolve the System-B registry fields (label/required/hidden) for each
 * hardcoded tab, in the request locale, plus the raw overrides (so the editor
 * can preserve EN/AR labels). Feeds the unified editor's "registry" tabs.
 */
export async function loadInscriptionRegistry(): Promise<{
  fieldsByTab: Record<string, ResolvedField[]>;
  config: TenantInscriptionFormConfig;
  locale: DossierLocale;
}> {
  const user = await requireLiveUser();
  const emptyConfig: TenantInscriptionFormConfig = { version: 1, fields: {} };
  if (!user.tenantId) {
    return { fieldsByTab: {}, config: emptyConfig, locale: "fr" };
  }
  const tenant = await unscopedDb().tenant.findUnique({
    where: { id: user.tenantId },
    select: { inscriptionFormConfig: true },
  });
  const config = parseTenantInscriptionFormConfig(tenant?.inscriptionFormConfig);
  const locale = (await getLocale()) as DossierLocale;
  const fieldsByTab: Record<string, ResolvedField[]> = {};
  for (const tab of REGISTRY_TABS) {
    fieldsByTab[tab] = resolveFields(fieldsForTab(tab), config, locale);
  }
  return { fieldsByTab, config, locale };
}

export async function loadDossierStateDefaults(): Promise<{
  inscription: string;
  renewal: string;
}> {
  const user = await requireLiveUser();
  if (!user.tenantId) return { inscription: "open", renewal: "services_hidden" };
  const t = await unscopedDb().tenant.findUnique({
    where: { id: user.tenantId },
    select: { dossierStateInscription: true, dossierStateRenewal: true },
  });
  return {
    inscription: t?.dossierStateInscription ?? "open",
    renewal: t?.dossierStateRenewal ?? "services_hidden",
  };
}

export async function updateDossierStateDefaults(
  formData: FormData,
): Promise<SettingsResult> {
  const user = await requireRole("SCHOOL_ADMIN");
  if (!user.tenantId) return { ok: false, error: "no-tenant" };
  const { DOSSIER_STATES } = await import("@/lib/dossier-state");
  const norm = (v: string, fb: string) =>
    (DOSSIER_STATES as readonly string[]).includes(v) ? v : fb;
  await unscopedDb().tenant.update({
    where: { id: user.tenantId },
    data: {
      dossierStateInscription: norm(String(formData.get("inscription") ?? ""), "open"),
      dossierStateRenewal: norm(String(formData.get("renewal") ?? ""), "services_hidden"),
    },
  });
  revalidatePath("/settings");
  return { ok: true };
}

// ─── Parent / Student field configs (Round 5) ─────────────────

import {
  DOSSIER_BOUND_PROPS,
  ENTITY_TYPES,
  FAMILY_BOUND_PROPS,
  FIELD_TYPES,
  SUB_FIELD_TYPES,
  GUARDIAN_BOUND_PROPS,
  USER_BOUND_PROPS,
  conflictingFieldKeys,
  parseEntityFieldsConfig,
  slugifyKey,
  uniqueFieldKey,
  type EntityType,
} from "@/lib/entity-fields";

/**
 * Backfill empty/missing field keys in a raw fields payload before validation.
 * A non-Latin label (Arabic, etc.) slugifies to "", which would otherwise fail
 * key.min(1) and reject the entire save. Mutates in place; preserves all
 * existing non-empty keys and only fills the blanks with a unique key.
 */
function backfillFieldKeys(raw: unknown): void {
  if (!raw || typeof raw !== "object") return;
  const fields = (raw as { fields?: unknown }).fields;
  if (!Array.isArray(fields)) return;
  const seen = new Set<string>();
  for (const f of fields) {
    if (f && typeof f === "object" && typeof f.key === "string" && f.key.trim()) {
      seen.add(f.key.trim());
    }
  }
  for (const f of fields) {
    if (!f || typeof f !== "object") continue;
    const existing = typeof f.key === "string" ? f.key.trim() : "";
    if (existing) continue;
    const idPart = typeof f.id === "string" ? f.id.replace(/[^a-z0-9_]/gi, "") : "";
    const base =
      slugifyKey(typeof f.label === "string" ? f.label : "") ||
      (idPart ? `field_${idPart}` : "field");
    let key = base;
    let n = 2;
    while (seen.has(key)) key = `${base}_${n++}`;
    seen.add(key);
    f.key = key;
  }
}

/**
 * A show/hide/grey rule whose source is picked but no value given yet (no
 * "any value" tick, no `equals`, no `equalsAny`) means "no rule". Drop it
 * before validation, so half-filled rule boxes don't fail the whole save.
 */
function dropIncompleteRules(raw: unknown): void {
  if (!raw || typeof raw !== "object") return;
  const fields = (raw as { fields?: unknown }).fields;
  if (!Array.isArray(fields)) return;
  for (const f of fields) {
    if (!f || typeof f !== "object") continue;
    for (const k of ["showIf", "hideIf", "disableIf"] as const) {
      const r = (f as Record<string, unknown>)[k];
      if (r === undefined) continue;
      if (!r || typeof r !== "object") {
        delete (f as Record<string, unknown>)[k];
        continue;
      }
      const rule = r as { anyValue?: unknown; equals?: unknown; equalsAny?: unknown };
      const complete =
        rule.anyValue === true ||
        typeof rule.equals === "string" ||
        (Array.isArray(rule.equalsAny) && rule.equalsAny.length > 0);
      if (!complete) delete (f as Record<string, unknown>)[k];
    }
  }
}

const fieldSchema = z.object({
  id: z.string().trim().min(1).max(80),
  key: z.string().trim().min(1).max(80),
  label: z.string().trim().min(1).max(200),
  hint: z.string().trim().max(300).optional(),
  // Sub-title inside the category; empty = none.
  subheading: z.string().trim().max(120).optional(),
  type: z.enum(FIELD_TYPES),
  required: z.boolean(),
  // Up to 2000 — real lists run large (305 professions, ~195 countries, and a
  // full Lebanese town list is ~1700). Seeded configs predate this cap, so a
  // low limit silently broke re-saving them through the editor.
  options: z.array(z.string().trim().min(1).max(120)).max(2000).optional(),
  // Repeater columns (type=repeater). Preserved on save so a configured
  // repeater survives editing other fields on the same tab.
  subFields: z
    .array(
      z.object({
        key: z.string().trim().min(1).max(80),
        label: z.string().trim().min(1).max(200),
        type: z.enum(SUB_FIELD_TYPES),
        options: z.array(z.string().trim().min(1).max(120)).max(500).optional(),
        required: z.boolean().optional(),
      }),
    )
    .max(50)
    .optional(),
  categoryId: z.string().trim().min(1).max(80),
  order: z.coerce.number().int().min(0).max(1000),
  showIf: z
    .object({
      fieldId: z.string().trim().min(1).max(80),
      equals: z.string().trim().max(200).optional(),
      equalsAny: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
      anyValue: z.boolean().optional(),
    })
    .refine(
      (s) =>
        s.anyValue === true ||
        typeof s.equals === "string" ||
        (Array.isArray(s.equalsAny) && s.equalsAny.length > 0),
      "showIf needs anyValue, equals, or equalsAny",
    )
    .optional(),
  hideIf: z
    .object({
      fieldId: z.string().trim().min(1).max(80),
      equals: z.string().trim().max(200).optional(),
      equalsAny: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
      anyValue: z.boolean().optional(),
    })
    .refine(
      (s) =>
        s.anyValue === true ||
        typeof s.equals === "string" ||
        (Array.isArray(s.equalsAny) && s.equalsAny.length > 0),
      "hideIf needs anyValue, equals, or equalsAny",
    )
    .optional(),
  disableIf: z
    .object({
      fieldId: z.string().trim().min(1).max(80),
      equals: z.string().trim().max(200).optional(),
      equalsAny: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
      anyValue: z.boolean().optional(),
    })
    .refine(
      (s) =>
        s.anyValue === true ||
        typeof s.equals === "string" ||
        (Array.isArray(s.equalsAny) && s.equalsAny.length > 0),
      "disableIf needs anyValue, equals, or equalsAny",
    )
    .optional(),
  optionsSource: z
    .object({
      fieldId: z.string().trim().min(1).max(80),
    })
    .optional(),
  userBoundTo: z.enum(USER_BOUND_PROPS).optional(),
  dossierBoundTo: z.enum(DOSSIER_BOUND_PROPS).optional(),
  guardianBoundTo: z.enum(GUARDIAN_BOUND_PROPS).optional(),
  familyBoundTo: z.enum(FAMILY_BOUND_PROPS).optional(),
  // Hide from the inscription form, keep on the fiche.
  formHidden: z.boolean().optional(),
  renewalHidden: z.boolean().optional(),
  inscriptionHidden: z.boolean().optional(),
  renewalRequired: z.boolean().optional(),
  renewalPrefill: z.enum(["blank", "locked"]).optional(),
  inheritParentKey: z.string().trim().max(80).optional(),
  active: z.boolean().optional(),
});

const categorySchema = z.object({
  id: z.string().trim().min(1).max(80),
  name: z.string().trim().min(1).max(80),
  order: z.coerce.number().int().min(0).max(1000),
  active: z.boolean(),
});

const fieldsConfigSchema = z.object({
  entity: z.enum(ENTITY_TYPES),
  categories: z.array(categorySchema).max(40),
  fields: z.array(fieldSchema).max(200),
});

export async function loadEntityFieldsConfig(entity: EntityType) {
  const user = await requireLiveUser();
  if (!user.tenantId) return { categories: [], fields: [] };
  const tenant = await unscopedDb().tenant.findUnique({
    where: { id: user.tenantId },
    select: {
      parentFieldsConfig: entity === "parent",
      studentFieldsConfig: entity === "student",
    },
  });
  const raw =
    entity === "parent" ? tenant?.parentFieldsConfig : tenant?.studentFieldsConfig;
  return parseEntityFieldsConfig(raw);
}

// ─── Parent-create form config (built-in toggles + custom fields) ──

const BUILTIN_MODES_ENUM = ["required", "optional", "hidden"] as const;
// Per-built-in label/order overrides (rename + reorder of standard fields).
const builtinMetaSchema = z
  .record(
    z.string(),
    z.object({
      label: z.string().trim().max(200).optional(),
      order: z.coerce.number().int().min(0).max(1000).optional(),
    }),
  )
  .optional();
const parentCreateConfigSchema = z.object({
  builtin: z.object({
    firstName: z.enum(BUILTIN_MODES_ENUM),
    lastName: z.enum(BUILTIN_MODES_ENUM),
    relation: z.enum(BUILTIN_MODES_ENUM),
    locale: z.enum(BUILTIN_MODES_ENUM),
  }),
  builtinMeta: builtinMetaSchema,
  categories: z.array(categorySchema).max(40),
  fields: z.array(fieldSchema).max(200),
});

export async function loadParentCreateConfig() {
  const user = await requireLiveUser();
  if (!user.tenantId) {
    const { DEFAULT_PARENT_CREATE_CONFIG } = await import(
      "@/lib/parent-create-config"
    );
    return DEFAULT_PARENT_CREATE_CONFIG;
  }
  const { parseParentCreateConfig } = await import(
    "@/lib/parent-create-config"
  );
  const tenant = await unscopedDb().tenant.findUnique({
    where: { id: user.tenantId },
    select: { parentCreateFieldsConfig: true },
  });
  return parseParentCreateConfig(tenant?.parentCreateFieldsConfig);
}

export async function updateParentCreateConfig(
  formData: FormData,
): Promise<SettingsResult> {
  const user = await requireRole("SCHOOL_ADMIN");
  if (!user.tenantId) return { ok: false, error: "no-tenant" };

  const raw = String(formData.get("config") ?? "{}");
  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(raw);
  } catch {
    return { ok: false, error: "invalid-json" };
  }
  backfillFieldKeys(parsedRaw);
  dropIncompleteRules(parsedRaw);
  const parsed = parentCreateConfigSchema.safeParse(parsedRaw);
  if (!parsed.success) {
    console.error(
      "[updateParentCreateConfig] validation failed:",
      JSON.stringify(parsed.error.issues.slice(0, 10)),
    );
    return { ok: false, error: "validation" };
  }

  // Same cross-validation as entity fields: drop orphaned fields, strip
  // options for non-select types.
  const categoryIds = new Set(parsed.data.categories.map((c) => c.id));
  const cleanedFields = parsed.data.fields.filter((f) =>
    categoryIds.has(f.categoryId),
  );
  const finalFields = cleanedFields.map((f) =>
    f.type === "select" ? f : { ...f, options: undefined },
  );

  await unscopedDb().tenant.update({
    where: { id: user.tenantId },
    data: {
      parentCreateFieldsConfig: {
        builtin: parsed.data.builtin,
        builtinMeta: parsed.data.builtinMeta ?? {},
        categories: parsed.data.categories,
        fields: finalFields,
      } as unknown as Prisma.InputJsonValue,
    },
  });
  revalidatePath("/settings");
  revalidatePath("/admin/parents/new");
  return { ok: true };
}

// ─── Student-create form config (mirror of parent-create) ──────────

const studentCreateConfigSchema = z.object({
  // Must list every STUDENT_CREATE_BUILTIN_KEYS entry: zod drops unknown
  // keys, so a missing one silently loses its mode on save.
  builtin: z.object({
    classId: z.enum(BUILTIN_MODES_ENUM),
    dob: z.enum(BUILTIN_MODES_ENUM),
    gender: z.enum(BUILTIN_MODES_ENUM),
    nationality: z.enum(BUILTIN_MODES_ENUM),
    nationality2: z.enum(BUILTIN_MODES_ENUM),
    nationality3: z.enum(BUILTIN_MODES_ENUM),
    placeOfBirth: z.enum(BUILTIN_MODES_ENUM),
    address: z.enum(BUILTIN_MODES_ENUM),
    city: z.enum(BUILTIN_MODES_ENUM),
    postalCode: z.enum(BUILTIN_MODES_ENUM),
    country: z.enum(BUILTIN_MODES_ENUM),
    previousSchool: z.enum(BUILTIN_MODES_ENUM),
    emergencyContact: z.enum(BUILTIN_MODES_ENUM),
    internalNotes: z.enum(BUILTIN_MODES_ENUM),
  }),
  builtinMeta: builtinMetaSchema,
  categories: z.array(categorySchema).max(40),
  fields: z.array(fieldSchema).max(200),
});

export async function loadStudentCreateConfig() {
  const { parseStudentCreateConfig, DEFAULT_STUDENT_CREATE_CONFIG } =
    await import("@/lib/student-create-config");
  const user = await requireLiveUser();
  if (!user.tenantId) return DEFAULT_STUDENT_CREATE_CONFIG;
  const tenant = await unscopedDb().tenant.findUnique({
    where: { id: user.tenantId },
    select: { studentCreateFieldsConfig: true },
  });
  return parseStudentCreateConfig(tenant?.studentCreateFieldsConfig);
}

export async function updateStudentCreateConfig(
  formData: FormData,
): Promise<SettingsResult> {
  const user = await requireRole("SCHOOL_ADMIN");
  if (!user.tenantId) return { ok: false, error: "no-tenant" };

  const raw = String(formData.get("config") ?? "{}");
  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(raw);
  } catch {
    return { ok: false, error: "invalid-json" };
  }
  backfillFieldKeys(parsedRaw);
  dropIncompleteRules(parsedRaw);
  const parsed = studentCreateConfigSchema.safeParse(parsedRaw);
  if (!parsed.success) {
    console.error(
      "[updateStudentCreateConfig] validation failed:",
      JSON.stringify(parsed.error.issues.slice(0, 10)),
    );
    return { ok: false, error: "validation" };
  }

  const categoryIds = new Set(parsed.data.categories.map((c) => c.id));
  const cleanedFields = parsed.data.fields.filter((f) =>
    categoryIds.has(f.categoryId),
  );
  // "Ajouter un élève" names each custom input by its key: two fields on one
  // key would post two values under one name and the second would be dropped
  // without a word. This editor shows no key, so a clash is repaired here
  // rather than refused (nothing else reads answers back through these keys).
  const keptKeys: Array<{ id: string; key: string }> = [];
  const finalFields = cleanedFields.map((f) => {
    const base = f.key.trim();
    const key = base ? uniqueFieldKey(base, keptKeys) : f.key;
    keptKeys.push({ id: f.id, key });
    const withKey = key === f.key ? f : { ...f, key };
    return withKey.type === "select" ? withKey : { ...withKey, options: undefined };
  });

  await unscopedDb().tenant.update({
    where: { id: user.tenantId },
    data: {
      studentCreateFieldsConfig: {
        builtin: parsed.data.builtin,
        builtinMeta: parsed.data.builtinMeta ?? {},
        categories: parsed.data.categories,
        fields: finalFields,
      } as unknown as Prisma.InputJsonValue,
    },
  });
  revalidatePath("/settings");
  revalidatePath("/students/new");
  return { ok: true };
}

export async function updateEntityFieldsConfig(
  formData: FormData,
): Promise<SettingsResult> {
  const user = await requireRole("SCHOOL_ADMIN");
  if (!user.tenantId) return { ok: false, error: "no-tenant" };

  const raw = String(formData.get("config") ?? "{}");
  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(raw);
  } catch {
    return { ok: false, error: "invalid-json" };
  }

  backfillFieldKeys(parsedRaw);
  dropIncompleteRules(parsedRaw);
  const parsed = fieldsConfigSchema.safeParse(parsedRaw);
  if (!parsed.success) {
    console.error(
      "[updateEntityFieldsConfig] validation failed:",
      JSON.stringify(parsed.error.issues.slice(0, 10)),
    );
    return { ok: false, error: "validation" };
  }

  // Cross-validate categoryId references: every field must point at one of
  // the categories in this payload. Drop any orphaned fields silently — the
  // UI shouldn't produce them, but better to defend.
  const categoryIds = new Set(parsed.data.categories.map((c) => c.id));
  const cleanedFields = parsed.data.fields.filter((f) =>
    categoryIds.has(f.categoryId),
  );

  // For types without an options list, strip options to keep the JSON tidy.
  // multi_select has one (same textarea as select in the editor): stripping
  // it emptied the choices of every multi-select on the next save.
  const finalFields = cleanedFields.map((f) =>
    f.type === "select" || f.type === "multi_select"
      ? f
      : { ...f, options: undefined },
  );

  // A key is where a field's answers are stored: two fields on one key would
  // share a value, and a fiche save (keyed by field key) would also reach the
  // twin — the login e-mail, if that one is bound to it. Refused, never
  // renamed here: a key that already holds answers must not move.
  const clashes = conflictingFieldKeys(finalFields);
  if (clashes.length > 0) {
    return { ok: false, error: "duplicate-keys", keys: clashes };
  }

  const next = {
    categories: parsed.data.categories,
    fields: finalFields,
  };

  await unscopedDb().tenant.update({
    where: { id: user.tenantId },
    data:
      parsed.data.entity === "parent"
        ? { parentFieldsConfig: next as unknown as Prisma.InputJsonValue }
        : { studentFieldsConfig: next as unknown as Prisma.InputJsonValue },
  });
  revalidatePath("/settings");
  return { ok: true };
}

// ─── Establishments (Round 4) ──────────────────────────────────

const establishmentSchema = z.object({
  id: z.string().trim().optional(),
  name: z.string().trim().min(1).max(80),
  levels: z.array(z.string().trim().min(1).max(40)).max(40),
  order: z.coerce.number().int().min(0).max(100),
  isActive: z.boolean(),
});

export async function listEstablishments() {
  const user = await requireLiveUser();
  if (!user.tenantId) return [];
  return unscopedDb().establishment.findMany({
    where: { tenantId: user.tenantId },
    orderBy: [{ order: "asc" }, { name: "asc" }],
    select: {
      id: true,
      name: true,
      levels: true,
      order: true,
      isActive: true,
    },
  });
}

export async function saveEstablishments(
  formData: FormData,
): Promise<SettingsResult> {
  const user = await requireRole("SCHOOL_ADMIN");
  if (!user.tenantId) return { ok: false, error: "no-tenant" };

  const raw = String(formData.get("establishments") ?? "[]");
  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(raw);
  } catch {
    return { ok: false, error: "invalid-json" };
  }
  if (!Array.isArray(parsedRaw)) return { ok: false, error: "invalid-shape" };

  const valid: Array<z.infer<typeof establishmentSchema>> = [];
  for (const e of parsedRaw) {
    const parsed = establishmentSchema.safeParse(e);
    if (parsed.success) valid.push(parsed.data);
  }

  // Replace-style sync: delete establishments not present in payload, upsert
  // the rest. Tenant scoping via explicit where: { tenantId }.
  const tenantId = user.tenantId;
  const incomingIds = valid.filter((e) => e.id).map((e) => e.id!) as string[];

  const u = unscopedDb();
  await u.$transaction(async (tx) => {
    if (incomingIds.length > 0) {
      await tx.establishment.deleteMany({
        where: { tenantId, NOT: { id: { in: incomingIds } } },
      });
    } else {
      await tx.establishment.deleteMany({ where: { tenantId } });
    }
    for (const e of valid) {
      if (e.id) {
        // updateMany so the client-supplied id can't reach another tenant's row.
        await tx.establishment.updateMany({
          where: { id: e.id, tenantId },
          data: {
            name: e.name,
            levels: e.levels,
            order: e.order,
            isActive: e.isActive,
          },
        });
      } else {
        await tx.establishment.create({
          data: {
            tenantId,
            name: e.name,
            levels: e.levels,
            order: e.order,
            isActive: e.isActive,
          },
        });
      }
    }
  });

  revalidatePath("/settings");
  return { ok: true };
}
