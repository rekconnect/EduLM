/**
 * Family code generation + Guardian/Student family attachment.
 *
 * Each tenant has a counter (`Tenant.familyCodeNextSequence`) + format
 * (`familyCodePrefix`, `familyCodePadding`). New families pull the next
 * sequence atomically inside a transaction so concurrent parent creations
 * never collide on the unique `(tenantId, code)` constraint.
 */

import type { Prisma } from "@prisma/client";
import { unscopedDb } from "@/lib/db";
import {
  buildKidCode,
  nextKidIndex,
  readKidCode,
  withKidCode,
} from "@/lib/student-code";
import { relationKey, type FamilyParentRow } from "@/lib/family-new-child";

/**
 * Assign a Dars-style child code (familyCode + 1-based sibling index) into the
 * student's customAnswers, unless it already has one. Idempotent and safe to
 * call after a student is placed in a family. Returns the resulting code.
 */
export async function assignKidCode(studentId: string): Promise<string | null> {
  const first = await unscopedDb().student.findUnique({
    where: { id: studentId },
    select: { customAnswers: true, familyId: true },
  });
  if (!first) return null;
  const already = readKidCode(first.customAnswers);
  if (already) return already; // never overwrite (imported or prior)
  if (!first.familyId) return null;
  const familyId = first.familyId;
  // The family row is share-locked while the code is built, so a family-code
  // rename running at the same time is waited for and its new code is used
  // (never a child coded under the old family code).
  return unscopedDb().$transaction(async (u) => {
    await u.$queryRaw`SELECT "id" FROM "Family" WHERE "id" = ${familyId} FOR SHARE`;
    const student = await u.student.findUnique({
      where: { id: studentId },
      select: {
        customAnswers: true,
        familyId: true,
        family: { select: { code: true } },
      },
    });
    if (!student) return null;
    const existing = readKidCode(student.customAnswers);
    if (existing) return existing;
    if (student.familyId !== familyId || !student.family) return null;
    return assignKidCodeLocked(u, studentId, student);
  });
}

async function assignKidCodeLocked(
  u: Prisma.TransactionClient,
  studentId: string,
  student: {
    customAnswers: Prisma.JsonValue;
    familyId: string | null;
    family: { code: string } | null;
  },
): Promise<string | null> {
  if (!student.familyId || !student.family) return null;
  const siblings = await u.student.findMany({
    where: { familyId: student.familyId, NOT: { id: studentId } },
    select: { customAnswers: true },
  });
  const code = buildKidCode(
    student.family.code,
    nextKidIndex(student.family.code, siblings),
  );
  await u.student.update({
    where: { id: studentId },
    data: {
      customAnswers: withKidCode(
        student.customAnswers,
        code,
      ) as Prisma.InputJsonValue,
    },
  });
  return code;
}

/**
 * Format a sequence number into the tenant's configured code shape.
 * Pure helper — separated so admin previews ("next code will be F-0042")
 * can use it without writing anything.
 */
export function formatFamilyCode(
  prefix: string | null,
  padding: number,
  sequence: number,
): string {
  const padded = String(sequence).padStart(Math.max(padding, 0), "0");
  return `${prefix ?? "F-"}${padded}`;
}

/**
 * Atomically reserve the next code for a tenant and create the Family row.
 * Runs in a transaction so the counter increment + Family.create are a unit
 * — on any error the sequence rolls back. Returns the new family's id+code.
 */
export async function createFamily(
  tenantId: string,
  opts?: { name?: string | null },
): Promise<{ id: string; code: string }> {
  const u = unscopedDb();
  return u.$transaction(async (tx) => {
    const tenant = await tx.tenant.update({
      where: { id: tenantId },
      data: { familyCodeNextSequence: { increment: 1 } },
      select: {
        familyCodePrefix: true,
        familyCodePadding: true,
        familyCodeNextSequence: true,
      },
    });
    // `increment` returns the post-update value; we want the value we just
    // consumed (one less).
    const seq = tenant.familyCodeNextSequence - 1;
    const code = formatFamilyCode(
      tenant.familyCodePrefix,
      tenant.familyCodePadding,
      seq,
    );
    const family = await tx.family.create({
      data: { tenantId, code, name: opts?.name ?? null },
      select: { id: true, code: true },
    });
    return family;
  });
}

/**
 * Ensure the given Guardian belongs to a Family. Returns the existing one if
 * already linked. Otherwise creates a new Family with auto-generated code and
 * links the Guardian + all of their currently-linked Students.
 */
export async function ensureFamilyForGuardian(
  guardianId: string,
  opts?: { name?: string | null },
): Promise<{ id: string; code: string }> {
  const u = unscopedDb();
  const guardian = await u.guardian.findUnique({
    where: { id: guardianId },
    select: {
      tenantId: true,
      family: { select: { id: true, code: true } },
      childLinks: { select: { studentId: true } },
    },
  });
  if (!guardian) throw new Error(`Guardian ${guardianId} not found`);
  if (guardian.family) return guardian.family;

  const family = await createFamily(guardian.tenantId, opts);
  await u.$transaction([
    u.guardian.update({
      where: { id: guardianId },
      data: { familyId: family.id },
    }),
    ...guardian.childLinks.map((cl) =>
      u.student.update({
        where: { id: cl.studentId },
        data: { familyId: family.id },
      }),
    ),
  ]);
  // Assign each newly-attached child its Dars-style code (sequentially so each
  // sees the previous one's index).
  for (const cl of guardian.childLinks) await assignKidCode(cl.studentId);
  return family;
}

/** Why a parent was left under their own code when linked to a child of another one. */
export type KeptReason =
  /** Their code also holds children or another parent. */
  | "shared-code"
  /** They are already linked to a child recorded under a third code. */
  | "children-elsewhere"
  /** They have a dossier in progress, whose address and consents live on their code. */
  | "open-dossier"
  /** Their code carries an address or image-rights answers. */
  | "household-data";

export type FamilyPlacement =
  /** Parent and child were already under the same code. */
  | { kind: "same"; code: string }
  /** The parent joined the child's code; `removedCode` is the emptied one. */
  | { kind: "moved"; code: string; removedCode: string | null }
  /** Both keep their code. */
  | { kind: "kept"; parentCode: string; childCode: string; reason: KeptReason }
  /** The child had no code and took the parent's. */
  | { kind: "child-placed"; code: string }
  | { kind: "not-found" };

/** The address a household gave the school. */
const ADDRESS_COLUMNS = [
  "addressStreet",
  "addressHood",
  "addressPostal",
  "addressCity",
  "addressCountry",
] as const;
/** Its image-rights answers. */
const IMAGE_RIGHTS_COLUMNS = [
  "imageRightsSite",
  "imageRightsBook",
  "imageRightsSocial",
  "imageRightsRadio",
] as const;
/** Family columns that hold what a household told the school. */
const HOUSEHOLD_COLUMNS = [...ADDRESS_COLUMNS, ...IMAGE_RIGHTS_COLUMNS] as const;

/** A dossier the school has not decided yet. */
export const OPEN_DOSSIER_STATUSES = [
  "DRAFT",
  "SUBMITTED",
  "UNDER_REVIEW",
  "INTERVIEW_SCHEDULED",
  "WAITLISTED",
] as const;

/**
 * Called once a parent is linked to a child: bring the two under one family
 * code when that is safe. The code is the school's ACCOUNTING unit — a child
 * has exactly one, and the people responsible for that child are recorded
 * under it (as in Dars, where a former wife stays under the father's code).
 *
 *  - The child has a code and the parent has none, or one that holds nothing
 *    but that parent: the parent JOINS the child's code and the emptied code
 *    is removed.
 *  - The parent is KEPT under their own code whenever something hangs on it
 *    (see `KeptReason`): other people, another child's code, a dossier in
 *    progress, an address. The link alone then ties them to this child.
 *  - The child has no code: it takes the parent's (created when the parent
 *    has none either) and gets its child code.
 *
 * Never changes the code of a child that already has one. The caller is told
 * what happened, to say it on screen: a move changes which family a parent is
 * shown and written to under.
 */
export async function placeGuardianWithStudent(
  guardianId: string,
  studentId: string,
  retry = true,
): Promise<FamilyPlacement> {
  const u = unscopedDb();
  const [guardian, student] = await Promise.all([
    u.guardian.findUnique({
      where: { id: guardianId },
      select: {
        tenantId: true,
        userId: true,
        familyId: true,
        family: { select: { code: true } },
      },
    }),
    u.student.findUnique({
      where: { id: studentId },
      select: {
        tenantId: true,
        familyId: true,
        family: { select: { code: true } },
      },
    }),
  ]);
  if (!guardian || !student || guardian.tenantId !== student.tenantId) {
    return { kind: "not-found" };
  }

  // The child has no code yet. A parent ALREADY linked to it decides first —
  // its "parent principal" (the one who carries the family code), then the
  // earliest link — and only then the parent being linked now.
  if (!student.familyId || !student.family) {
    const earlier = await u.studentGuardian.findMany({
      where: {
        studentId,
        NOT: { guardianId },
        guardian: { familyId: { not: null } },
      },
      select: {
        isPrimary: true,
        guardianId: true,
        guardian: {
          select: { familyId: true, family: { select: { code: true } } },
        },
      },
    });
    earlier.sort(
      (a, b) =>
        Number(b.isPrimary) - Number(a.isPrimary) ||
        a.guardianId.localeCompare(b.guardianId),
    );
    const anchor = earlier[0]?.guardian;
    if (anchor?.familyId && anchor.family) {
      const placed = await u.student.updateMany({
        where: { id: studentId, familyId: null },
        data: { familyId: anchor.familyId },
      });
      if (placed.count > 0) await assignKidCode(studentId);
      // The child now has a code: place the parent being linked against it.
      return retry
        ? placeGuardianWithStudent(guardianId, studentId, false)
        : { kind: "child-placed", code: anchor.family.code };
    }
    const family =
      guardian.familyId && guardian.family
        ? { id: guardian.familyId, code: guardian.family.code }
        : await createFamily(guardian.tenantId);
    if (!guardian.familyId) {
      await u.guardian.update({
        where: { id: guardianId },
        data: { familyId: family.id },
      });
    }
    // Only if it is still without a code: someone may have placed it since.
    const placed = await u.student.updateMany({
      where: { id: studentId, familyId: null },
      data: { familyId: family.id },
    });
    if (placed.count === 0) {
      return retry
        ? placeGuardianWithStudent(guardianId, studentId, false)
        : { kind: "not-found" };
    }
    await assignKidCode(studentId);
    return { kind: "child-placed", code: family.code };
  }

  const childCode = student.family.code;
  const childFamilyId = student.familyId;
  if (guardian.familyId === childFamilyId) {
    return { kind: "same", code: childCode };
  }
  const parentCode = guardian.family?.code ?? "";
  const kept = (reason: KeptReason): FamilyPlacement => ({
    kind: "kept",
    parentCode,
    childCode,
    reason,
  });

  // Already tied to a child of yet another code: this parent has children
  // under several codes and belongs to none of them more than the others.
  const otherLinks = await u.studentGuardian.findMany({
    where: { guardianId, NOT: { studentId } },
    select: { student: { select: { familyId: true } } },
  });
  if (
    otherLinks.some(
      (l) => l.student.familyId !== null && l.student.familyId !== childFamilyId,
    )
  ) {
    return kept("children-elsewhere");
  }

  // A dossier in progress reads and writes the address and the consents of
  // its author's family: moving the author would swap them under their feet.
  // (A dossier in the trash counts too: it can be restored.)
  const openDossiers = await u.application.count({
    where: {
      submittedByUserId: guardian.userId,
      status: { in: [...OPEN_DOSSIER_STATUSES] },
    },
  });
  if (openDossiers > 0) return kept("open-dossier");

  const oldFamilyId = guardian.familyId;
  return u.$transaction(async (tx) => {
    if (oldFamilyId) {
      // Lock the code being left, so nobody joins it between the check and
      // its removal (a child being accepted into it, for instance).
      await tx.$queryRaw`SELECT "id" FROM "Family" WHERE "id" = ${oldFamilyId} FOR UPDATE`;
      const old = await tx.family.findUnique({
        where: { id: oldFamilyId },
        include: { _count: { select: { guardians: true, students: true } } },
      });
      if (old) {
        if (old._count.students > 0 || old._count.guardians > 1) {
          return kept("shared-code");
        }
        if (HOUSEHOLD_COLUMNS.some((k) => old[k] != null)) {
          return kept("household-data");
        }
      }
    }
    await tx.guardian.update({
      where: { id: guardianId },
      data: { familyId: childFamilyId },
    });
    if (oldFamilyId) {
      // Empty by the checks above, and nothing else references a family.
      await tx.family.deleteMany({ where: { id: oldFamilyId } });
    }
    return {
      kind: "moved" as const,
      code: childCode,
      removedCode: oldFamilyId ? parentCode : null,
    };
  });
}

export type JoinFamilyResult =
  | {
      ok: true;
      code: string;
      /** The parent's former code, removed because it held nothing else. */
      removedCode: string | null;
      /** Children of the family the parent was linked to. */
      linkedChildren: number;
    }
  | { ok: false; reason: "not-found" | KeptReason };

/**
 * Put a parent under a family code from the family file ("Ajouter la mère",
 * "Rattacher un parent existant"). A father or a mother is also linked to the
 * code's current children (enrolled or prospect) that have no parent of that
 * relation yet — the mother of a family whose children only have their
 * father — never as their parent principal. A child that already has a mother
 * keeps her: a second wife joining the code is not every child's mother.
 *
 * Refused, exactly as when linking a parent to a child, when moving the parent
 * would lose or misfile something (see `KeptReason`): their own code holds
 * other people or an address, they have a child under another code, or a
 * dossier in progress. Their former code, left empty, is removed.
 */
export async function joinGuardianToFamily(
  guardianId: string,
  familyId: string,
): Promise<JoinFamilyResult> {
  const u = unscopedDb();
  const [guardian, family] = await Promise.all([
    u.guardian.findUnique({
      where: { id: guardianId },
      select: {
        tenantId: true,
        userId: true,
        relation: true,
        familyId: true,
        family: { select: { code: true } },
      },
    }),
    u.family.findUnique({
      where: { id: familyId },
      select: { tenantId: true, code: true },
    }),
  ]);
  if (!guardian || !family || guardian.tenantId !== family.tenantId) {
    return { ok: false, reason: "not-found" };
  }

  if (guardian.familyId !== familyId) {
    const otherLinks = await u.studentGuardian.findMany({
      where: { guardianId },
      select: { student: { select: { familyId: true } } },
    });
    if (
      otherLinks.some(
        (l) => l.student.familyId !== null && l.student.familyId !== familyId,
      )
    ) {
      return { ok: false, reason: "children-elsewhere" };
    }
    const openDossiers = await u.application.count({
      where: {
        submittedByUserId: guardian.userId,
        status: { in: [...OPEN_DOSSIER_STATUSES] },
      },
    });
    if (openDossiers > 0) return { ok: false, reason: "open-dossier" };
  }

  const oldFamilyId = guardian.familyId !== familyId ? guardian.familyId : null;
  return u.$transaction(
    async (tx): Promise<JoinFamilyResult> => {
      // The target first, then the code being left (same order as a rename):
      // nobody renames or empties them while the parent moves.
      await tx.$queryRaw`SELECT "id" FROM "Family" WHERE "id" = ${familyId} FOR SHARE`;
      if (oldFamilyId) {
        await tx.$queryRaw`SELECT "id" FROM "Family" WHERE "id" = ${oldFamilyId} FOR UPDATE`;
        const old = await tx.family.findUnique({
          where: { id: oldFamilyId },
          include: { _count: { select: { guardians: true, students: true } } },
        });
        if (old) {
          if (old._count.students > 0 || old._count.guardians > 1) {
            return { ok: false, reason: "shared-code" };
          }
          if (HOUSEHOLD_COLUMNS.some((k) => old[k] != null)) {
            return { ok: false, reason: "household-data" };
          }
        }
      }
      if (guardian.familyId !== familyId) {
        const moved = await tx.guardian.updateMany({
          where: { id: guardianId, familyId: guardian.familyId },
          data: { familyId },
        });
        if (moved.count !== 1) {
          throw new Error("joinGuardianToFamily: the parent moved meanwhile — rolled back");
        }
      }
      if (oldFamilyId) {
        await tx.family.deleteMany({ where: { id: oldFamilyId } });
      }

      // Children of the code with no parent of this relation yet. Only a
      // father or a mother is linked this way: a grandmother or a tutor is
      // nobody's parent by default (link them from the child's page). Only
      // the children still at the school, never a former pupil's record.
      let linkedChildren = 0;
      const ownRelation = relationKey(guardian.relation);
      if (ownRelation === "pere" || ownRelation === "mere") {
        const kids = await tx.student.findMany({
          where: { familyId, status: { in: ["ENROLLED", "PROSPECT"] } },
          select: {
            id: true,
            guardianLinks: {
              select: { guardianId: true, guardian: { select: { relation: true } } },
            },
          },
        });
        for (const k of kids) {
          if (k.guardianLinks.some((l) => l.guardianId === guardianId)) continue;
          if (k.guardianLinks.some((l) => relationKey(l.guardian.relation) === ownRelation)) {
            continue;
          }
          await tx.studentGuardian.create({
            // Never the principal: who carries a child's code is decided
            // where the child is created, not by a parent joining later.
            data: { studentId: k.id, guardianId, isPrimary: false },
          });
          linkedChildren++;
        }
      }
      return {
        ok: true,
        code: family.code,
        removedCode: oldFamilyId ? (guardian.family?.code ?? null) : null,
        linkedChildren,
      };
    },
    { timeout: 20_000, maxWait: 5_000 },
  );
}

export type FamilyParentForChild = FamilyParentRow & {
  firstName: string | null;
  lastName: string | null;
  name: string | null;
};

/**
 * The parents under a family code, with what `planNewChildParents` needs.
 * The caller has already checked the family belongs to its school.
 */
export async function loadFamilyParentRows(
  familyId: string,
): Promise<FamilyParentForChild[]> {
  const guardians = await unscopedDb().guardian.findMany({
    where: { familyId },
    select: {
      id: true,
      userId: true,
      relation: true,
      user: {
        select: {
          createdAt: true,
          customAnswers: true,
          firstName: true,
          lastName: true,
          name: true,
        },
      },
      _count: {
        select: { childLinks: { where: { isPrimary: true, student: { familyId } } } },
      },
    },
  });
  return guardians.map((g) => ({
    guardianId: g.id,
    userId: g.userId,
    relation: g.relation,
    createdAt: g.user.createdAt,
    customAnswers: g.user.customAnswers,
    principalOf: g._count.childLinks,
    firstName: g.user.firstName,
    lastName: g.user.lastName,
    name: g.user.name,
  }));
}

/**
 * Take a parent out of the family code they sit under and give them a fresh
 * one of their own. The way back from a link that placed a parent under the
 * wrong family. Touches no child and no link.
 */
export async function giveGuardianOwnFamily(
  guardianId: string,
): Promise<{ id: string; code: string } | null> {
  const u = unscopedDb();
  const guardian = await u.guardian.findUnique({
    where: { id: guardianId },
    select: { tenantId: true },
  });
  if (!guardian) return null;
  const family = await createFamily(guardian.tenantId);
  await u.guardian.update({
    where: { id: guardianId },
    data: { familyId: family.id },
  });
  return family;
}

/**
 * Link a Student to its guardian's Family (creating one if needed). Used
 * during application acceptance when a new Student is created and we need to
 * place it in the submitting parent's family.
 */
export async function linkStudentToGuardianFamily(
  studentId: string,
  guardianId: string,
): Promise<{ id: string; code: string }> {
  const family = await ensureFamilyForGuardian(guardianId);
  await unscopedDb().student.update({
    where: { id: studentId },
    data: { familyId: family.id },
  });
  await assignKidCode(studentId);
  return family;
}

/* ───────────────── Regrouping a family under one code ───────────────── */

/** Why a family cannot be regrouped automatically. */
export type RegroupBlocker =
  /** No parent principal (or two of them), or that parent has no family code. */
  | "no-principal"
  /** The child and all its parents already sit under the principal's code. */
  | "nothing-to-do"
  /**
   * A code that would be emptied also holds someone who is not part of this
   * child's family: a parent who is not this child's, a child who is not the
   * principal's, or a child whose own parent principal stays under another
   * code.
   */
  | "other-people"
  /** A parent who would change code also has a child under a third code. */
  | "children-elsewhere"
  /** A child that would change code already has invoices under its code. */
  | "invoices"
  /** A child, or a whole code, that would change comes from the Dars import. */
  | "dars-child"
  /** A child with no family that nevertheless carries a child code. */
  | "orphan-code"
  /** A parent that would change code has a dossier in progress. */
  | "open-dossier"
  /**
   * The codes contradict each other about the household — two addresses, or
   * two sets of image-rights answers. Regrouping would have to drop one, so
   * someone has to make them agree first. Checked LAST: it means everything
   * else is fine.
   */
  | "household-data"
  /** The family is no longer what the admin was shown and agreed to. */
  | "changed";

/** What the codes disagree on, for a `household-data` blocker. */
export type HouseholdDifference = "address" | "imageRights" | "both";

type AddressColumn = (typeof ADDRESS_COLUMNS)[number];
type ImageRightsColumn = (typeof IMAGE_RIGHTS_COLUMNS)[number];
type HouseholdRow = Record<AddressColumn, string | null> &
  Record<ImageRightsColumn, boolean | null> & {
    imageRightsAnsweredAt: Date | null;
  };
type HouseholdFill = Partial<Record<AddressColumn, string>> &
  Partial<Record<ImageRightsColumn, boolean>> & {
    imageRightsAnsweredAt?: Date;
  };

const HOUSEHOLD_SELECT = {
  addressStreet: true,
  addressHood: true,
  addressPostal: true,
  addressCity: true,
  addressCountry: true,
  imageRightsSite: true,
  imageRightsBook: true,
  imageRightsSocial: true,
  imageRightsRadio: true,
  imageRightsAnsweredAt: true,
} as const;

export type RegroupPlan =
  | {
      ok: false;
      blocker: RegroupBlocker;
      /** With `household-data`: where everyone would go, and what differs. */
      household?: { targetCode: string; differs: HouseholdDifference };
    }
  | {
      ok: true;
      targetFamilyId: string;
      /** The family code everyone ends up under: the parent principal's. */
      targetCode: string;
      /** Codes left empty by the regrouping, which are removed. */
      emptiedCodes: string[];
      emptiedFamilyIds: string[];
      /** Parents who change code (user ids, for the caller's follow-up). */
      movedGuardians: Array<{ guardianId: string; userId: string }>;
      /** Children who change code, with the code they carry today. */
      movedStudents: Array<{ studentId: string; currentChildCode: string | null }>;
      /**
       * Address and image-rights columns the principal's code does not have
       * and an emptied code does: they are carried over.
       */
      householdFill: HouseholdFill;
    };

export type RegroupOptions = {
  /**
   * The tenant's household answer fields (building, floor… — the address
   * details of which every parent of a family holds a copy). When given, the
   * copies are checked like the address columns, and the regrouping gives the
   * family's value to every parent who lacks it.
   */
  answerFields?: ReadonlyArray<{ id: string; key: string }>;
};

type FamilyClient = Prisma.TransactionClient;

const isFilled = (v: string | null | undefined): v is string =>
  typeof v === "string" && v.trim() !== "";

/** Compared without regard to case or spacing: "Imm. A" is "imm.  a". */
const normalized = (v: string) => v.trim().replace(/\s+/g, " ").toLowerCase();

/**
 * A stored answer of a household field: the id slot, or the key slot when the
 * id slot holds nothing (a blank id slot must not hide a filled key slot — the
 * family fiche shows the key slot). Only plain values: a list or an object
 * stored there is not an address detail and is never copied around.
 */
function answerOf(raw: unknown, field: { id: string; key: string }): string {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "";
  const rec = raw as Record<string, unknown>;
  for (const slot of [field.id, field.key]) {
    const v = rec[slot];
    const text =
      typeof v === "string"
        ? v.trim()
        : typeof v === "number" || typeof v === "boolean"
          ? String(v)
          : "";
    if (text) return text;
  }
  return "";
}

/**
 * The address columns that say WHICH address it is. The country is written
 * ("Liban") by every save of the dossier's household tab, even a blank one,
 * and the postal code has no field: neither tells two addresses apart.
 */
const ADDRESS_PIECES: ReadonlySet<string> = new Set([
  "addressStreet",
  "addressHood",
  "addressCity",
]);

/** Rank of a child inside its family: the number its child code ends with. */
function kidRank(familyCode: string, customAnswers: unknown): number {
  const code = readKidCode(customAnswers);
  if (!code || !code.startsWith(familyCode)) return Number.MAX_SAFE_INTEGER;
  const suffix = code.slice(familyCode.length);
  return /^\d+$/.test(suffix) ? Number(suffix) : Number.MAX_SAFE_INTEGER;
}

/**
 * What regrouping `studentId`'s family would do, without doing it.
 *
 * The school's rule: a child is recorded under the family code of its parent
 * principal (the parent who carries the code). When the child or one of its
 * parents ended up under another code — each parent created on its own gets
 * one — this brings the child, its parents and the other children of those
 * codes under the principal's code, and removes the codes left empty.
 *
 * It only ever proposes a regrouping that loses nothing and surprises nobody:
 * every code to be emptied must hold nothing but this family, and nothing the
 * codes know about the household may contradict (see `RegroupBlocker`).
 */
async function computeRegroupPlan(
  client: FamilyClient,
  studentId: string,
  opts: RegroupOptions = {},
): Promise<RegroupPlan> {
  const blocked = (blocker: RegroupBlocker): RegroupPlan => ({ ok: false, blocker });

  const student = await client.student.findUnique({
    where: { id: studentId },
    select: {
      id: true,
      tenantId: true,
      familyId: true,
      darsStudentId: true,
      customAnswers: true,
      _count: { select: { invoices: true } },
      guardianLinks: {
        select: {
          isPrimary: true,
          guardian: {
            select: { id: true, userId: true, tenantId: true, familyId: true },
          },
        },
      },
    },
  });
  if (!student) return blocked("no-principal");
  const links = student.guardianLinks.filter(
    (l) => l.guardian.tenantId === student.tenantId,
  );
  // Exactly one parent carries the code. With two marked principal, which
  // code is the family's is not for this function to pick.
  const principals = links.filter((l) => l.isPrimary);
  if (principals.length !== 1) return blocked("no-principal");
  const principal = principals[0]!.guardian;
  if (!principal.familyId) return blocked("no-principal");
  const targetFamilyId = principal.familyId;
  const target = await client.family.findUnique({
    where: { id: targetFamilyId },
    select: { code: true, tenantId: true, ...HOUSEHOLD_SELECT },
  });
  if (!target || target.tenantId !== student.tenantId) {
    return blocked("no-principal");
  }

  const linkedGuardianIds = new Set(links.map((l) => l.guardian.id));
  const sourceIds = new Set<string>();
  if (student.familyId && student.familyId !== targetFamilyId) {
    sourceIds.add(student.familyId);
  }
  for (const l of links) {
    if (l.guardian.familyId && l.guardian.familyId !== targetFamilyId) {
      sourceIds.add(l.guardian.familyId);
    }
  }

  const movedGuardians = new Map<string, string>(); // guardianId → userId
  const movedStudents = new Map<string, string | null>(); // studentId → child code
  // A linked parent with no code at all simply joins; same for the child.
  for (const l of links) {
    if (!l.guardian.familyId) movedGuardians.set(l.guardian.id, l.guardian.userId);
  }
  if (!student.familyId) {
    // A child without a family normally has nothing yet: it joins and gets
    // its first child code. Whatever already hangs on it is not rewritten.
    if (student.darsStudentId != null) return blocked("dars-child");
    if (student._count.invoices > 0) return blocked("invoices");
    if (readKidCode(student.customAnswers)) return blocked("orphan-code");
  }

  const sources: Array<
    HouseholdRow & {
      familyId: string;
      code: string;
      createdAt: Date;
      guardianIds: string[];
      /** One entry per child of this code: the ids of that child's parents. */
      childParents: string[][];
    }
  > = [];
  for (const familyId of [...sourceIds].sort()) {
    const source = await client.family.findUnique({
      where: { id: familyId },
      select: {
        code: true,
        tenantId: true,
        createdAt: true,
        darsRootParentId: true,
        ...HOUSEHOLD_SELECT,
        guardians: { select: { id: true, userId: true } },
        students: {
          select: {
            id: true,
            createdAt: true,
            darsStudentId: true,
            customAnswers: true,
            guardianLinks: {
              select: {
                guardianId: true,
                isPrimary: true,
                guardian: { select: { familyId: true } },
              },
            },
            _count: { select: { invoices: true } },
          },
        },
      },
    });
    if (!source || source.tenantId !== student.tenantId) {
      return blocked("other-people");
    }
    // A code the Dars import owns would come back at the next import.
    if (source.darsRootParentId != null) return blocked("dars-child");
    // Only this child's own parents…
    if (source.guardians.some((g) => !linkedGuardianIds.has(g.id))) {
      return blocked("other-people");
    }
    for (const s of source.students) {
      // …only children of the parent principal…
      if (!s.guardianLinks.some((gl) => gl.guardianId === principal.id)) {
        return blocked("other-people");
      }
      // …whose own parent principal ends up under the same code too: a child
      // must never be filed under a code its principal does not carry.
      const strayPrincipal = s.guardianLinks.some((gl) => {
        if (!gl.isPrimary || gl.guardianId === principal.id) return false;
        const fam = gl.guardian.familyId;
        return fam
          ? fam !== targetFamilyId && !sourceIds.has(fam)
          : !linkedGuardianIds.has(gl.guardianId);
      });
      if (strayPrincipal) return blocked("other-people");
    }
    if (source.students.some((s) => s._count.invoices > 0)) {
      return blocked("invoices");
    }
    if (source.students.some((s) => s.darsStudentId != null)) {
      return blocked("dars-child");
    }

    sources.push({
      ...source,
      familyId,
      guardianIds: source.guardians.map((g) => g.id),
      childParents: source.students.map((s) =>
        s.guardianLinks.map((gl) => gl.guardianId),
      ),
    });
    for (const g of source.guardians) movedGuardians.set(g.id, g.userId);
    // Elder first: the children keep their order under the new code.
    const kids = [...source.students].sort(
      (a, b) =>
        kidRank(source.code, a.customAnswers) - kidRank(source.code, b.customAnswers) ||
        a.createdAt.getTime() - b.createdAt.getTime() ||
        a.id.localeCompare(b.id),
    );
    for (const s of kids) movedStudents.set(s.id, readKidCode(s.customAnswers));
  }
  // The child that had no family comes last: it never had a rank, the
  // children of the emptied codes keep theirs.
  if (!student.familyId) movedStudents.set(student.id, null);

  if (movedGuardians.size === 0 && movedStudents.size === 0) {
    return blocked("nothing-to-do");
  }

  const movingGuardianIds = [...movedGuardians.keys()];
  if (movingGuardianIds.length > 0) {
    // A parent who also has a child under a third code belongs to neither
    // family more than to the other: left alone, as when linking.
    const elsewhere = await client.studentGuardian.count({
      where: {
        guardianId: { in: movingGuardianIds },
        student: {
          familyId: { not: null, notIn: [targetFamilyId, ...sourceIds] },
          // A child of this same parent principal is this family's too,
          // wherever it sits: it is regrouped from its own page and does not
          // hold its parent back.
          NOT: {
            guardianLinks: { some: { guardianId: principal.id, isPrimary: true } },
          },
        },
      },
    });
    if (elsewhere > 0) return blocked("children-elsewhere");
    // A dossier in progress reads and writes the address and the consents of
    // its author's family: moving the author would swap them under their feet.
    const openDossiers = await client.application.count({
      where: {
        submittedByUserId: { in: [...movedGuardians.values()] },
        status: { in: [...OPEN_DOSSIER_STATUSES] },
      },
    });
    if (openDossiers > 0) return blocked("open-dossier");
  }

  // Last: what the codes know about the household must not contradict. A
  // value only one of them has is carried over; two different values would
  // mean dropping one, which is a person's decision.
  sources.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  const rows: HouseholdRow[] = [target, ...sources];
  const householdFill: HouseholdFill = {};
  // Which pieces of an address each household knows. A household is what
  // lives under one roof today: the principal's code with the parents already
  // under it, each emptied code with its own parents, each parent without code.
  const SETTLED = "settled";
  const pieces = new Map<string, Set<string>>();
  const addPiece = (household: string, piece: string) => {
    const known = pieces.get(household);
    if (known) known.add(piece);
    else pieces.set(household, new Set([piece]));
  };
  let addressDiffers = false;
  for (const k of ADDRESS_COLUMNS) {
    const values = rows.map((r) => r[k]).filter(isFilled);
    if (new Set(values.map(normalized)).size > 1) addressDiffers = true;
    const known = values[0];
    if (!isFilled(target[k]) && known !== undefined) householdFill[k] = known;
    if (ADDRESS_PIECES.has(k)) {
      if (isFilled(target[k])) addPiece(SETTLED, k);
      for (const src of sources) {
        if (isFilled(src[k])) addPiece(`code:${src.familyId}`, k);
      }
    }
  }
  let imageRightsDiffer = false;
  /** Image-rights answers the principal's code would receive from an emptied one. */
  const carriedConsents: ImageRightsColumn[] = [];
  for (const k of IMAGE_RIGHTS_COLUMNS) {
    const values = rows.map((r) => r[k]).filter((v): v is boolean => v != null);
    if (new Set(values).size > 1) imageRightsDiffer = true;
    const known = values[0];
    if (target[k] == null && known !== undefined) {
      householdFill[k] = known;
      carriedConsents.push(k);
    }
  }
  if (target.imageRightsAnsweredAt == null) {
    const at = sources.find((src) => src.imageRightsAnsweredAt != null);
    if (at?.imageRightsAnsweredAt) householdFill.imageRightsAnsweredAt = at.imageRightsAnsweredAt;
  }
  if (!imageRightsDiffer && carriedConsents.length > 0) {
    // Consent is given by a child's own parents. An answer held by one emptied
    // code must not become that of a child whose parents never gave it: a
    // child already under the principal's code, a child arriving from ANOTHER
    // emptied code that never answered, or the child that has no code yet.
    const settledChildren = await client.student.findMany({
      where: { familyId: targetFamilyId },
      select: { guardianLinks: { select: { guardianId: true } } },
    });
    const unanswered: string[][] = settledChildren.map((s) =>
      s.guardianLinks.map((gl) => gl.guardianId),
    );
    if (!student.familyId) unanswered.push(links.map((l) => l.guardian.id));
    for (const k of carriedConsents) {
      const givers = new Set<string>();
      const receivers = [...unanswered];
      for (const src of sources) {
        if (src[k] != null) for (const id of src.guardianIds) givers.add(id);
        else receivers.push(...src.childParents);
      }
      if (receivers.some((parents) => !parents.some((id) => givers.has(id)))) {
        imageRightsDiffer = true;
        break;
      }
    }
  }
  if (!addressDiffers && opts.answerFields?.length) {
    // The address details each parent holds a copy of. A parent who joins
    // must not bring a different one; copies that already differ inside the
    // principal's code are not this regrouping's business.
    const people = await client.guardian.findMany({
      where: {
        OR: [{ familyId: targetFamilyId }, { id: { in: movingGuardianIds } }],
      },
      select: { id: true, user: { select: { customAnswers: true } } },
    });
    const moving = new Set(movingGuardianIds);
    const householdOf = new Map<string, string>();
    for (const src of sources) {
      for (const id of src.guardianIds) householdOf.set(id, `code:${src.familyId}`);
    }
    for (const f of opts.answerFields) {
      const settled = new Set<string>();
      const all = new Set<string>();
      for (const p of people) {
        const v = answerOf(p.user.customAnswers, f);
        if (!v) continue;
        all.add(normalized(v));
        if (moving.has(p.id)) {
          addPiece(householdOf.get(p.id) ?? `parent:${p.id}`, `answer:${f.id}`);
        } else {
          settled.add(normalized(v));
          addPiece(SETTLED, `answer:${f.id}`);
        }
      }
      if (all.size > Math.max(1, settled.size)) {
        addressDiffers = true;
        break;
      }
    }
  }
  // Partial addresses with no piece in common (a street here, a building
  // there) cannot be told to be the same address: joining them would write
  // one that nobody gave. Every household that knows something must be tied
  // to the others through at least one piece they both know.
  if (!addressDiffers && pieces.size > 1) {
    const pending = [...pieces.values()];
    const reached = new Set<string>(pending.shift());
    for (let grew = true; grew && pending.length > 0; ) {
      grew = false;
      for (let i = pending.length - 1; i >= 0; i--) {
        const household = pending[i]!;
        if (![...household].some((piece) => reached.has(piece))) continue;
        for (const piece of household) reached.add(piece);
        pending.splice(i, 1);
        grew = true;
      }
    }
    if (pending.length > 0) addressDiffers = true;
  }
  if (addressDiffers || imageRightsDiffer) {
    return {
      ok: false,
      blocker: "household-data",
      household: {
        targetCode: target.code,
        differs:
          addressDiffers && imageRightsDiffer
            ? "both"
            : addressDiffers
              ? "address"
              : "imageRights",
      },
    };
  }

  return {
    ok: true,
    targetFamilyId,
    targetCode: target.code,
    emptiedCodes: sources.map((s) => s.code),
    emptiedFamilyIds: [...sourceIds],
    movedGuardians: [...movedGuardians].map(([guardianId, userId]) => ({
      guardianId,
      userId,
    })),
    movedStudents: [...movedStudents].map(([sid, currentChildCode]) => ({
      studentId: sid,
      currentChildCode,
    })),
    householdFill,
  };
}

/** Read-only: what `regroupFamily` would do for this child's family. */
export async function planFamilyRegroup(
  studentId: string,
  opts: RegroupOptions = {},
): Promise<RegroupPlan> {
  return computeRegroupPlan(unscopedDb(), studentId, opts);
}

export type RegroupResult =
  | { ok: false; blocker: RegroupBlocker }
  | {
      ok: true;
      targetCode: string;
      emptiedCodes: string[];
      movedGuardianUserIds: string[];
      /** New child code of every child that changed code. */
      recoded: Array<{ studentId: string; from: string | null; to: string }>;
    };

const sameCodes = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && [...a].sort().join("\n") === [...b].sort().join("\n");

/**
 * Bring a child's family under the family code of its parent principal (see
 * `computeRegroupPlan` for what qualifies). One transaction: the plan is
 * recomputed inside it, on locked family rows, so it acts on what is true at
 * that moment — or does nothing. With `expected`, it also does nothing unless
 * that plan is the one the admin was shown: the operation cannot be undone.
 *
 * Children that change code get a new child code built on the new family code
 * (they have no invoices and no imported code, by the plan's rules). Nothing a
 * code knew about the household is lost: the plan refuses codes that disagree,
 * and what only an emptied code knew is carried over to the principal's.
 */
export async function regroupFamily(
  studentId: string,
  opts: RegroupOptions & {
    expected?: {
      targetCode: string;
      emptiedCodes: readonly string[];
      /** Children announced as changing code. */
      recodedCount?: number;
    };
  } = {},
): Promise<RegroupResult> {
  const u = unscopedDb();
  const refuse = (plan: RegroupPlan & { ok: false }): RegroupResult => ({
    ok: false,
    blocker: plan.blocker,
  });
  const changed: RegroupResult = { ok: false, blocker: "changed" };

  // Planned a first time outside the transaction, only to know which family
  // rows to lock; everything written comes from the plan made under the locks.
  const first = await computeRegroupPlan(u, studentId, opts);
  if (!first.ok) return refuse(first);
  const lockIds = [first.targetFamilyId, ...first.emptiedFamilyIds].sort();

  return u.$transaction(
    async (tx) => {
      // Lock every family involved, in a fixed order, then plan again: nobody
      // can join these codes until the regrouping is committed.
      for (const id of lockIds) {
        await tx.$queryRaw`SELECT "id" FROM "Family" WHERE "id" = ${id} FOR UPDATE`;
      }
      const plan = await computeRegroupPlan(tx, studentId, opts);
      if (!plan.ok) return refuse(plan);
      // The second plan must stay inside what is locked…
      const locked = new Set(lockIds);
      if (
        !locked.has(plan.targetFamilyId) ||
        plan.emptiedFamilyIds.some((id) => !locked.has(id))
      ) {
        return changed;
      }
      // …and be the one that was confirmed on screen.
      if (
        opts.expected &&
        (plan.targetCode !== opts.expected.targetCode ||
          !sameCodes(plan.emptiedCodes, opts.expected.emptiedCodes) ||
          (opts.expected.recodedCount !== undefined &&
            plan.movedStudents.length !== opts.expected.recodedCount))
      ) {
        return changed;
      }

      if (Object.keys(plan.householdFill).length > 0) {
        await tx.family.update({
          where: { id: plan.targetFamilyId },
          data: plan.householdFill,
        });
      }

      // The locks are on family rows: they stop anyone from JOINING these
      // codes, not a code-less parent or child from being placed elsewhere in
      // the meantime, nor someone from leaving an emptied code. So each move
      // is conditional on what the plan saw, and a miss rolls everything back.
      const stillWherePlanned = {
        OR: [{ familyId: null }, { familyId: { in: plan.emptiedFamilyIds } }],
      };
      if (plan.movedGuardians.length > 0) {
        const movedNow = await tx.guardian.updateMany({
          where: {
            id: { in: plan.movedGuardians.map((g) => g.guardianId) },
            ...stillWherePlanned,
          },
          data: { familyId: plan.targetFamilyId },
        });
        if (movedNow.count !== plan.movedGuardians.length) {
          throw new Error("regroup: a parent moved meanwhile — rolled back");
        }
      }

      // Every parent of the regrouped family holds the same address details:
      // whoever lacks one receives the family's (the plan refused any pair of
      // different values, so there is one to give). The screens read them
      // from the family's first parent, père first — same order here.
      if (opts.answerFields?.length && plan.movedGuardians.length > 0) {
        const people = await tx.guardian.findMany({
          where: { familyId: plan.targetFamilyId },
          select: {
            id: true,
            relation: true,
            userId: true,
            user: { select: { customAnswers: true } },
          },
        });
        const rank = (r: string | null) => (r === "pere" ? 0 : r === "mere" ? 1 : 2);
        people.sort(
          (a, b) => rank(a.relation) - rank(b.relation) || a.id.localeCompare(b.id),
        );
        for (const p of people) {
          const raw = p.user.customAnswers;
          const mine: Record<string, unknown> =
            raw && typeof raw === "object" && !Array.isArray(raw)
              ? { ...(raw as Record<string, unknown>) }
              : {};
          let touched = false;
          for (const f of opts.answerFields) {
            if (answerOf(mine, f)) continue;
            const theirs = people
              .map((o) => answerOf(o.user.customAnswers, f))
              .find((v) => v !== "");
            if (!theirs) continue;
            mine[f.key] = theirs;
            if (f.id !== f.key) mine[f.id] = theirs;
            touched = true;
          }
          if (touched) {
            await tx.user.update({
              where: { id: p.userId },
              data: { customAnswers: mine as Prisma.InputJsonValue },
            });
          }
        }
      }

      // Children one by one: each new child code is the next free index under
      // the target code, counting the ones just assigned.
      const recoded: Array<{ studentId: string; from: string | null; to: string }> = [];
      const siblings: Array<{ customAnswers: unknown }> = await tx.student.findMany({
        where: { familyId: plan.targetFamilyId },
        select: { customAnswers: true },
      });
      for (const moved of plan.movedStudents) {
        const row = await tx.student.findUnique({
          where: { id: moved.studentId },
          select: { customAnswers: true },
        });
        const to = buildKidCode(
          plan.targetCode,
          nextKidIndex(plan.targetCode, siblings),
        );
        const next = withKidCode(row?.customAnswers, to);
        const movedNow = await tx.student.updateMany({
          where: { id: moved.studentId, ...stillWherePlanned },
          data: {
            familyId: plan.targetFamilyId,
            customAnswers: next as Prisma.InputJsonValue,
          },
        });
        if (movedNow.count !== 1) {
          throw new Error("regroup: a child moved meanwhile — rolled back");
        }
        siblings.push({ customAnswers: next });
        // (h) a child whose code happens to be the one it gets did not change.
        if (to !== moved.currentChildCode) {
          recoded.push({ studentId: moved.studentId, from: moved.currentChildCode, to });
        }
      }

      if (plan.emptiedFamilyIds.length > 0) {
        // Empty now, by the plan's rules; nothing else references a family.
        const left = await tx.family.findMany({
          where: { id: { in: plan.emptiedFamilyIds } },
          select: { id: true, _count: { select: { guardians: true, students: true } } },
        });
        const stillUsed = left.filter((f) => f._count.guardians > 0 || f._count.students > 0);
        if (stillUsed.length > 0) {
          throw new Error("regroup: a code to remove is not empty — rolled back");
        }
        await tx.family.deleteMany({ where: { id: { in: plan.emptiedFamilyIds } } });
      }

      return {
        ok: true as const,
        targetCode: plan.targetCode,
        emptiedCodes: plan.emptiedCodes,
        movedGuardianUserIds: plan.movedGuardians.map((g) => g.userId),
        recoded,
      };
    },
    // Some thirty statements one after the other: Prisma's default of 5 s is
    // too tight on a cold connection, and a timeout looks like a refusal.
    { timeout: 20_000, maxWait: 5_000 },
  );
}

// ───────────────────────── Changing a family code ─────────────────────────

/** Allowed shape of a family code typed by an admin (stored upper-case). */
const FAMILY_CODE_PATTERN = /^[A-Z0-9][A-Z0-9-]{0,15}$/;

/** Trim + upper-case: the way a typed family code is stored and compared. */
export function normalizeFamilyCode(raw: string): string {
  return raw.trim().toUpperCase();
}

export type RenameFamilyCodeRefusal =
  | "invalid"
  | "same"
  | "not-found"
  | "taken"
  | "child-code-taken"
  | "changed";

export type RenameFamilyCodePlan =
  | {
      ok: true;
      familyId: string;
      from: string;
      to: string;
      /** Children whose code is rewritten: same suffix, new family code. */
      recoded: Array<{ studentId: string; from: string; to: string }>;
      /** Children of the family whose code does not start with the family
       *  code (or have none): left as they are. */
      skipped: number;
      /** The family comes from the Dars import, which still knows the old code. */
      fromDars: boolean;
      /** The tenant's automatic counter must move past the new code. */
      bumpSequenceTo: number | null;
    }
  | { ok: false; error: RenameFamilyCodeRefusal; detail?: string };

async function computeRenamePlan(
  client: FamilyClient,
  tenantId: string,
  familyId: string,
  rawCode: string,
): Promise<RenameFamilyCodePlan> {
  const to = normalizeFamilyCode(rawCode);
  if (!FAMILY_CODE_PATTERN.test(to)) return { ok: false, error: "invalid" };
  const family = await client.family.findFirst({
    where: { id: familyId, tenantId },
    select: {
      code: true,
      darsRootParentId: true,
      students: { select: { id: true, customAnswers: true } },
    },
  });
  if (!family) return { ok: false, error: "not-found" };
  const from = family.code;
  // Same letters: nothing to do (and "s1234" → "S1234" is a real change).
  if (from === to) return { ok: false, error: "same" };

  const clash = await client.family.findFirst({
    where: {
      tenantId,
      NOT: { id: familyId },
      code: { equals: to, mode: "insensitive" },
    },
    select: { id: true },
  });
  if (clash) return { ok: false, error: "taken" };

  // Children: keep each one's suffix under the new code (6001 → 7001), so
  // the order and any gaps survive. A code that does not start with the
  // family code is not this rule's to rewrite.
  const recoded: Array<{ studentId: string; from: string; to: string }> = [];
  let skipped = 0;
  const lowerFrom = from.toLowerCase();
  for (const s of [...family.students].sort((a, b) => a.id.localeCompare(b.id))) {
    const kid = readKidCode(s.customAnswers);
    if (!kid || !kid.toLowerCase().startsWith(lowerFrom) || kid.length === from.length) {
      skipped++;
      continue;
    }
    const next = `${to}${kid.slice(from.length)}`;
    if (next !== kid) recoded.push({ studentId: s.id, from: kid, to: next });
  }
  if (recoded.length > 0) {
    // Child codes have no database constraint: make sure none of the new ones
    // is already carried by a child of another family (prefix overlaps such
    // as family 60's child 6011 and family 601's child 6011), or by a sibling
    // whose code is not rewritten (left over from an older family code).
    const wanted = new Set(recoded.map((r) => r.to.toLowerCase()));
    const recodedIds = new Set(recoded.map((r) => r.studentId));
    const keptSibling = family.students
      .filter((s) => !recodedIds.has(s.id))
      .map((s) => readKidCode(s.customAnswers))
      .find((c) => c && wanted.has(c.toLowerCase()));
    if (keptSibling) return { ok: false, error: "child-code-taken", detail: keptSibling };
    const ownIds = new Set(family.students.map((s) => s.id));
    const others = await client.student.findMany({
      where: { tenantId, NOT: { id: { in: [...ownIds] } } },
      select: { customAnswers: true },
    });
    const taken = others
      .map((o) => readKidCode(o.customAnswers))
      .find((c) => c && wanted.has(c.toLowerCase()));
    if (taken) return { ok: false, error: "child-code-taken", detail: taken };
  }

  // A code in the shape the tenant generates automatically (prefix + number)
  // at or past the counter would be handed out again to the next new family:
  // the counter moves past it.
  const tenant = await client.tenant.findUnique({
    where: { id: tenantId },
    select: { familyCodePrefix: true, familyCodeNextSequence: true },
  });
  let bumpSequenceTo: number | null = null;
  if (tenant) {
    const prefix = (tenant.familyCodePrefix ?? "F-").toUpperCase();
    const rest = to.startsWith(prefix) ? to.slice(prefix.length) : null;
    if (rest && /^\d{1,9}$/.test(rest)) {
      const n = Number(rest);
      if (n >= tenant.familyCodeNextSequence) bumpSequenceTo = n + 1;
    }
  }

  return {
    ok: true,
    familyId,
    from,
    to,
    recoded,
    skipped,
    fromDars: family.darsRootParentId != null,
    bumpSequenceTo,
  };
}

/** Read-only: what renaming this family's code would do. */
export async function planFamilyCodeRename(
  tenantId: string,
  familyId: string,
  rawCode: string,
): Promise<RenameFamilyCodePlan> {
  return computeRenamePlan(
    unscopedDb() as unknown as FamilyClient,
    tenantId,
    familyId,
    rawCode,
  );
}

/**
 * Give a family a new code and carry its children's codes along. Runs in one
 * transaction with the family and the tenant counter locked; refuses with
 * "changed" when the code is no longer the one the admin saw.
 */
export async function renameFamilyCode(
  tenantId: string,
  familyId: string,
  rawCode: string,
  expected: { from: string; recodedCount: number },
): Promise<RenameFamilyCodePlan> {
  const u = unscopedDb();
  return u.$transaction(
    async (tx) => {
      // Tenant first, as createFamily's counter update does: no new family
      // can take a code while this one is being renamed. NO KEY UPDATE is
      // what that UPDATE takes itself; it does not block the KEY SHARE locks
      // of foreign-key checks, so inserts elsewhere in the tenant go on.
      await tx.$queryRaw`SELECT "id" FROM "Tenant" WHERE "id" = ${tenantId} FOR NO KEY UPDATE`;
      await tx.$queryRaw`SELECT "id" FROM "Family" WHERE "id" = ${familyId} FOR UPDATE`;
      const plan = await computeRenamePlan(tx, tenantId, familyId, rawCode);
      if (!plan.ok) return plan;
      if (plan.from !== expected.from || plan.recoded.length !== expected.recodedCount) {
        return { ok: false, error: "changed" } as const;
      }
      await tx.family.update({ where: { id: familyId }, data: { code: plan.to } });
      for (const r of plan.recoded) {
        const row = await tx.student.findFirst({
          where: { id: r.studentId, familyId },
          select: { customAnswers: true },
        });
        if (!row || readKidCode(row.customAnswers) !== r.from) {
          throw new Error("renameFamilyCode: a child changed meanwhile — rolled back");
        }
        const done = await tx.student.updateMany({
          where: { id: r.studentId, familyId },
          data: { customAnswers: withKidCode(row.customAnswers, r.to) as Prisma.InputJsonValue },
        });
        if (done.count !== 1) {
          throw new Error("renameFamilyCode: a child moved meanwhile — rolled back");
        }
      }
      if (plan.bumpSequenceTo != null) {
        await tx.tenant.update({
          where: { id: tenantId },
          data: { familyCodeNextSequence: plan.bumpSequenceTo },
        });
      }
      return plan;
    },
    { timeout: 20_000, maxWait: 5_000 },
  );
}
