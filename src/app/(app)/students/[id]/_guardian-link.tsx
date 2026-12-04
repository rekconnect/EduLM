"use client";

import { useState, useTransition } from "react";
import { useTranslations } from "next-intl";
import Link from "next/link";
import { unstable_rethrow } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/input";
import {
  linkGuardianToStudent,
  regroupStudentFamily,
  unlinkGuardianFromStudent,
} from "@/app/(app)/admin/parents/_actions";

export type ParentOption = { id: string; name: string | null; email: string };
export type GuardianRow = {
  guardianId: string;
  parentUserId: string;
  name: string | null;
  email: string;
  isPrimary: boolean;
  /** Non-empty parent fiche details (label already localized/config-driven). */
  details: Array<{ label: string; value: string }>;
};

export function GuardianManager({
  studentId,
  guardians,
  availableParents,
  canEdit,
  regroup = null,
  regroupBlocked = null,
}: {
  studentId: string;
  guardians: GuardianRow[];
  availableParents: ParentOption[];
  canEdit: boolean;
  /**
   * Set when the child and its parents sit under several family codes and can
   * be brought under the parent principal's code without losing anything.
   * `recodedCount` = children whose child code changes with it.
   */
  regroup?: { targetCode: string; emptiedCodes: string[]; recodedCount: number } | null;
  /**
   * Set when they could be regrouped under `targetCode` if only the codes
   * agreed about the household: what differs has to be settled by hand first.
   */
  regroupBlocked?: {
    targetCode: string;
    differs: "address" | "imageRights" | "both";
  } | null;
}) {
  const t = useTranslations("parents");
  const tCommon = useTranslations("common");
  const tStudents = useTranslations("students");
  const tErrors = useTranslations("errors");
  const [pending, startTransition] = useTransition();
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState("");
  const [primary, setPrimary] = useState(false);
  const [regrouping, startRegroup] = useTransition();

  function onRegroup() {
    if (!regroup || regrouping) return;
    const question = t("regroupConfirm", {
      code: regroup.targetCode,
      removed: regroup.emptiedCodes.join(", "),
      removedCount: regroup.emptiedCodes.length,
      recoded: regroup.recodedCount,
    });
    if (!window.confirm(question)) return;
    startRegroup(async () => {
      let result: Awaited<ReturnType<typeof regroupStudentFamily>>;
      try {
        // What was just confirmed goes with the request: the server refuses
        // to do anything else (the page may be stale, and there is no undo).
        result = await regroupStudentFamily(studentId, {
          targetCode: regroup.targetCode,
          emptiedCodes: regroup.emptiedCodes,
          recodedCount: regroup.recodedCount,
        });
      } catch (err) {
        // A redirect (session expired…) is Next's business, not an error.
        unstable_rethrow(err);
        // A technical failure, not a refusal: nothing about the family changed.
        toast.error(tErrors("generic"), { duration: 10000 });
        return;
      }
      if (!result.ok) {
        toast.error(t("regroupFailed"), { duration: 10000 });
        return;
      }
      const code = result.targetCode ?? regroup.targetCode;
      const recoded = result.recoded ?? [];
      toast.success(
        recoded.length > 0
          ? t("regroupDoneRecoded", {
              code,
              count: recoded.length,
              // Each pair is isolated as left-to-right (U+2066 … U+2069): in
              // an Arabic sentence two digit-only codes would otherwise swap
              // places around the arrow.
              list: recoded
                .map((r) => (r.from ? `\u2066${r.from} → ${r.to}\u2069` : r.to))
                .join(", "),
            })
          : t("regroupDone", { code }),
        { duration: 15000 },
      );
    });
  }

  function onLink(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!selected) return;
    const fd = new FormData();
    fd.set("studentId", studentId);
    fd.set("parentUserId", selected);
    if (primary) fd.set("isPrimary", "on");
    startTransition(async () => {
      let result: Awaited<ReturnType<typeof linkGuardianToStudent>>;
      try {
        result = await linkGuardianToStudent(fd);
      } catch {
        result = { ok: false, placement: null };
      }
      if (!result.ok) {
        toast.error(t("linkFailed"));
        return;
      }
      // Linking can also change the family code a parent is recorded under:
      // say so, it is not visible on this screen otherwise.
      const pl = result.placement;
      if (pl?.kind === "moved") {
        toast.success(
          pl.removedCode
            ? t("linkMovedRemoved", { code: pl.code, removed: pl.removedCode })
            : t("linkMoved", { code: pl.code }),
          { duration: 10000 },
        );
      } else if (pl?.kind === "kept" && pl.parentCode) {
        toast.info(
          t("linkKept", { parentCode: pl.parentCode, childCode: pl.childCode }),
          { duration: 10000 },
        );
      } else if (pl?.kind === "child-placed") {
        toast.success(t("linkChildPlaced", { code: pl.code }), { duration: 10000 });
      } else {
        toast.success(t("linkDone"));
      }
      setOpen(false);
      setSelected("");
      setPrimary(false);
    });
  }

  return (
    <div className="space-y-3">
      {canEdit && regroup ? (
        <div
          role="note"
          className="flex flex-wrap items-center justify-between gap-3 rounded-md bg-[color:var(--color-warning-soft)] px-3 py-2.5 text-sm text-[color:var(--color-warning-soft-fg)]"
        >
          <p className="min-w-0 flex-1">
            {regroup.emptiedCodes.length > 0
              ? t("regroupNotice", {
                  code: regroup.targetCode,
                  removed: regroup.emptiedCodes.join(", "),
                  count: regroup.emptiedCodes.length,
                })
              : t("regroupNoticeNoRemoval", { code: regroup.targetCode })}
          </p>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={regrouping}
            onClick={onRegroup}
          >
            {regrouping ? tCommon("loading") : t("regroupAction", { code: regroup.targetCode })}
          </Button>
        </div>
      ) : canEdit && regroupBlocked ? (
        <p
          role="note"
          className="rounded-md bg-[color:var(--muted)] px-3 py-2.5 text-sm text-[color:var(--muted-fg)]"
        >
          {t("regroupBlockedHousehold", {
            code: regroupBlocked.targetCode,
            what: regroupBlocked.differs,
          })}
        </p>
      ) : null}
      {guardians.length === 0 ? (
        <p className="text-sm text-[color:var(--muted-fg)]">{tStudents("noGuardians")}</p>
      ) : (
        <ul className="space-y-2 text-sm">
          {guardians.map((g) => {
            const boundUnlink = unlinkGuardianFromStudent.bind(null, studentId, g.parentUserId);
            return (
              <li
                key={g.guardianId}
                className="border-b border-[color:var(--border)] pb-3 last:border-0"
              >
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <Link
                      href={`/admin/parents/${g.parentUserId}`}
                      className="font-medium hover:underline"
                    >
                      {g.name ?? g.email}
                    </Link>
                    <span className="text-[color:var(--muted-fg)]">{g.email}</span>
                    {g.isPrimary ? (
                      <span className="inline-flex rounded-full bg-[color:var(--primary)]/10 px-2 py-0.5 text-xs text-[color:var(--primary)]">
                        {t("primaryBadge")}
                      </span>
                    ) : null}
                  </div>
                  {canEdit ? (
                    <form action={boundUnlink}>
                      <Button size="sm" variant="ghost" type="submit">
                        {t("unlinkAction")}
                      </Button>
                    </form>
                  ) : null}
                </div>
                {g.details.length > 0 ? (
                  <dl className="mt-2 grid grid-cols-1 gap-x-6 gap-y-1 sm:grid-cols-2 lg:grid-cols-3">
                    {g.details.map((d) => (
                      <div key={d.label} className="flex min-w-0 gap-1.5 text-xs">
                        <dt className="shrink-0 text-[color:var(--muted-fg)]">{d.label} :</dt>
                        <dd className="truncate text-[color:var(--color-foreground)]" title={d.value}>
                          {d.value}
                        </dd>
                      </div>
                    ))}
                  </dl>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}

      {canEdit ? (
        open ? (
          <form
            onSubmit={onLink}
            className="space-y-3 rounded-md border border-[color:var(--border)] bg-[color:var(--muted)] p-4"
          >
            <Select
              value={selected}
              onChange={(e) => setSelected(e.target.value)}
              required
            >
              <option value="" disabled>
                {t("selectParent")}
              </option>
              {availableParents.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name ? `${p.name} — ${p.email}` : p.email}
                </option>
              ))}
            </Select>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={primary}
                onChange={(e) => setPrimary(e.target.checked)}
              />
              <span>{t("makePrimary")}</span>
            </label>
            <div className="flex items-center justify-end gap-2">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => {
                  setOpen(false);
                  setSelected("");
                }}
              >
                {tCommon("cancel")}
              </Button>
              <Button type="submit" size="sm" disabled={pending || !selected}>
                {pending ? tCommon("loading") : tCommon("save")}
              </Button>
            </div>
          </form>
        ) : (
          <div className="flex items-center gap-2 pt-1">
            <Button type="button" size="sm" variant="secondary" onClick={() => setOpen(true)}>
              + {t("addExistingGuardian")}
            </Button>
            <Link
              href={`/admin/parents/new?studentId=${encodeURIComponent(studentId)}`}
              className="text-sm text-[color:var(--primary)] hover:underline"
            >
              {t("createNewParent")}
            </Link>
          </div>
        )
      ) : null}
    </div>
  );
}
