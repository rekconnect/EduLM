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

/**
 * Assign a Dars-style child code (familyCode + 1-based sibling index) into the
 * student's customAnswers, unless it already has one. Idempotent and safe to
 * call after a student is placed in a family. Returns the resulting code.
 */
export async function assignKidCode(studentId: string): Promise<string | null> {
  const u = unscopedDb();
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
  if (existing) return existing; // never overwrite (imported or prior)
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

/** Family columns that hold what a household told the school. */
const HOUSEHOLD_COLUMNS = [
  "addressStreet",
  "addressHood",
  "addressPostal",
  "addressCity",
  "addressCountry",
  "imageRightsSite",
  "imageRightsBook",
  "imageRightsSocial",
  "imageRightsRadio",
] as const;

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
  /** The child has no parent principal, or that parent has no family code. */
  | "no-principal"
  /** The child and all its parents already sit under the principal's code. */
  | "nothing-to-do"
  /**
   * A code that would be emptied also holds someone who is not part of this
   * child's family: a parent who is not this child's, or a child who is not
   * the principal's. (A parent with children from two unions, for instance.)
   */
  | "other-people"
  /** A child that would change code already has invoices under its code. */
  | "invoices"
  /** A child that would change code carries a code imported from Dars. */
  | "dars-child"
  /** A parent that would change code has a dossier in progress. */
  | "open-dossier";

export type RegroupPlan =
  | { ok: false; blocker: RegroupBlocker }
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
    };

type FamilyClient = Prisma.TransactionClient;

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
 * every code to be emptied must hold nothing but this family (see
 * `RegroupBlocker`).
 */
async function computeRegroupPlan(
  client: FamilyClient,
  studentId: string,
): Promise<RegroupPlan> {
  const student = await client.student.findUnique({
    where: { id: studentId },
    select: {
      id: true,
      tenantId: true,
      familyId: true,
      customAnswers: true,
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
  if (!student) return { ok: false, blocker: "no-principal" };
  const links = student.guardianLinks.filter(
    (l) => l.guardian.tenantId === student.tenantId,
  );
  const principal = links.find((l) => l.isPrimary)?.guardian;
  if (!principal?.familyId) return { ok: false, blocker: "no-principal" };
  const targetFamilyId = principal.familyId;
  const target = await client.family.findUnique({
    where: { id: targetFamilyId },
    select: { code: true, tenantId: true },
  });
  if (!target || target.tenantId !== student.tenantId) {
    return { ok: false, blocker: "no-principal" };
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
  if (!student.familyId) movedStudents.set(student.id, readKidCode(student.customAnswers));

  const emptiedCodes: string[] = [];
  for (const familyId of sourceIds) {
    const source = await client.family.findUnique({
      where: { id: familyId },
      select: {
        code: true,
        tenantId: true,
        guardians: { select: { id: true, userId: true } },
        students: {
          select: {
            id: true,
            darsStudentId: true,
            customAnswers: true,
            guardianLinks: { select: { guardianId: true } },
            _count: { select: { invoices: true } },
          },
        },
      },
    });
    if (!source || source.tenantId !== student.tenantId) {
      return { ok: false, blocker: "other-people" };
    }
    // Only this child's own parents…
    if (source.guardians.some((g) => !linkedGuardianIds.has(g.id))) {
      return { ok: false, blocker: "other-people" };
    }
    // …and only children of the parent principal.
    if (
      source.students.some(
        (s) => !s.guardianLinks.some((gl) => gl.guardianId === principal.id),
      )
    ) {
      return { ok: false, blocker: "other-people" };
    }
    if (source.students.some((s) => s._count.invoices > 0)) {
      return { ok: false, blocker: "invoices" };
    }
    if (source.students.some((s) => s.darsStudentId != null)) {
      return { ok: false, blocker: "dars-child" };
    }
    const openDossiers = await client.application.count({
      where: {
        submittedByUserId: { in: source.guardians.map((g) => g.userId) },
        status: { in: [...OPEN_DOSSIER_STATUSES] },
      },
    });
    if (openDossiers > 0) return { ok: false, blocker: "open-dossier" };

    emptiedCodes.push(source.code);
    for (const g of source.guardians) movedGuardians.set(g.id, g.userId);
    for (const s of source.students) {
      movedStudents.set(s.id, readKidCode(s.customAnswers));
    }
  }

  if (movedGuardians.size === 0 && movedStudents.size === 0) {
    return { ok: false, blocker: "nothing-to-do" };
  }
  return {
    ok: true,
    targetFamilyId,
    targetCode: target.code,
    emptiedCodes,
    emptiedFamilyIds: [...sourceIds],
    movedGuardians: [...movedGuardians].map(([guardianId, userId]) => ({
      guardianId,
      userId,
    })),
    movedStudents: [...movedStudents].map(([sid, currentChildCode]) => ({
      studentId: sid,
      currentChildCode,
    })),
  };
}

/** Read-only: what `regroupFamily` would do for this child's family. */
export async function planFamilyRegroup(studentId: string): Promise<RegroupPlan> {
  return computeRegroupPlan(unscopedDb(), studentId);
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

/**
 * Bring a child's family under the family code of its parent principal (see
 * `computeRegroupPlan` for what qualifies). One transaction: the plan is
 * recomputed inside it, on locked family rows, so it acts on what is true at
 * that moment — or does nothing.
 *
 * Children that change code get a new child code built on the new family code
 * (they have no invoices and no imported code, by the plan's rules). The
 * principal's family keeps its address and image-rights answers; where it has
 * none, those of an emptied code are kept instead of being lost.
 */
export async function regroupFamily(studentId: string): Promise<RegroupResult> {
  const u = unscopedDb();
  return u.$transaction(async (tx) => {
    const first = await computeRegroupPlan(tx, studentId);
    if (!first.ok) return first;
    // Lock every family involved, in a fixed order, then plan again: nobody
    // can join or leave these codes until the regrouping is committed.
    const lockIds = [first.targetFamilyId, ...first.emptiedFamilyIds].sort();
    for (const id of lockIds) {
      await tx.$queryRaw`SELECT "id" FROM "Family" WHERE "id" = ${id} FOR UPDATE`;
    }
    const plan = await computeRegroupPlan(tx, studentId);
    if (!plan.ok) return plan;

    // Keep what the emptied codes knew about the household where the
    // principal's family knows nothing.
    if (plan.emptiedFamilyIds.length > 0) {
      const target = await tx.family.findUnique({ where: { id: plan.targetFamilyId } });
      const sources = await tx.family.findMany({
        where: { id: { in: plan.emptiedFamilyIds } },
        orderBy: { createdAt: "asc" },
      });
      if (target) {
        const fill: Record<string, string | boolean> = {};
        for (const k of HOUSEHOLD_COLUMNS) {
          if (target[k] != null) continue;
          const from = sources.find((s) => s[k] != null);
          const value = from?.[k];
          if (value != null) fill[k] = value;
        }
        if (Object.keys(fill).length > 0) {
          await tx.family.update({ where: { id: plan.targetFamilyId }, data: fill });
        }
      }
    }

    if (plan.movedGuardians.length > 0) {
      await tx.guardian.updateMany({
        where: { id: { in: plan.movedGuardians.map((g) => g.guardianId) } },
        data: { familyId: plan.targetFamilyId },
      });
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
      await tx.student.update({
        where: { id: moved.studentId },
        data: {
          familyId: plan.targetFamilyId,
          customAnswers: next as Prisma.InputJsonValue,
        },
      });
      siblings.push({ customAnswers: next });
      recoded.push({ studentId: moved.studentId, from: moved.currentChildCode, to });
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
  });
}
