"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { useTranslations } from "next-intl";
import { unstable_rethrow, useRouter } from "next/navigation";
import { Loader2, Search, UserPlus } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  attachParentToFamily,
  searchParentsForFamily,
  type FamilyCandidate,
} from "../_actions";

/**
 * "This parent already has an account": search the school's parents and attach
 * one to the family being completed. The server refuses (and says why) when
 * moving that parent would misfile something.
 */
export function AttachExistingParent({
  familyId,
  familyCode,
  relation,
  from,
}: {
  familyId: string;
  familyCode: string;
  /** Relation given to a parent who has none recorded (père / mère). */
  relation: string;
  /** Family file to go back to. */
  from: string;
}) {
  const t = useTranslations("parents");
  const router = useRouter();
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<FamilyCandidate[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [pending, startTransition] = useTransition();
  const seq = useRef(0);

  useEffect(() => {
    const q = query.trim();
    if (q.length < 2) {
      setResults(null);
      setSearching(false);
      return;
    }
    const mine = ++seq.current;
    setSearching(true);
    const timer = setTimeout(async () => {
      try {
        const rows = await searchParentsForFamily(familyId, q);
        if (mine === seq.current) setResults(rows);
      } catch {
        if (mine === seq.current) setResults([]);
      } finally {
        if (mine === seq.current) setSearching(false);
      }
    }, 250);
    return () => clearTimeout(timer);
  }, [query, familyId]);

  const refusal = (error: string) => {
    switch (error) {
      case "shared-code":
        return t("attachRefusedShared");
      case "children-elsewhere":
        return t("attachRefusedChildren");
      case "open-dossier":
        return t("attachRefusedDossier");
      case "household-data":
        return t("attachRefusedHousehold");
      default:
        return t("attachError");
    }
  };

  function attach(c: FamilyCandidate) {
    if (pending) return;
    if (
      !window.confirm(
        t("attachConfirm", { name: c.name, code: familyCode, from: c.code ?? "—" }),
      )
    ) {
      return;
    }
    startTransition(async () => {
      try {
        const res = await attachParentToFamily(familyId, c.userId, relation);
        if (!res.ok) {
          toast.error(refusal(res.error), { duration: 10000 });
          return;
        }
        toast.success(
          t("attachDone", { name: c.name, code: res.code, children: res.linkedChildren }),
        );
        router.push(`/admin/parents/${from}`);
      } catch (err) {
        unstable_rethrow(err);
        toast.error(t("attachError"), { duration: 10000 });
      }
    });
  }

  return (
    <div className="space-y-3">
      <label className="block space-y-1">
        <span className="text-sm font-medium text-[color:var(--color-foreground)]">
          {t("attachSearchLabel")}
        </span>
        <div className="relative">
          <Search
            className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-[color:var(--color-foreground-subtle)]"
            aria-hidden
          />
          <Input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("attachSearchPlaceholder")}
            className="ps-9"
            autoComplete="off"
            disabled={pending}
          />
        </div>
      </label>

      {searching ? (
        <p className="flex items-center gap-2 text-sm text-[color:var(--color-foreground-muted)]">
          <Loader2 className="size-4 animate-spin" aria-hidden />
          {t("attachSearching")}
        </p>
      ) : results && results.length === 0 ? (
        <p className="text-sm text-[color:var(--color-foreground-muted)]">{t("attachNoResult")}</p>
      ) : results ? (
        <ul className="divide-y divide-[color:var(--color-border-subtle)] rounded-md border border-[color:var(--color-border-subtle)]">
          {results.map((c) => (
            <li key={c.userId} className="flex items-center justify-between gap-3 px-3 py-2">
              <div className="min-w-0">
                <p className="truncate text-sm font-medium text-[color:var(--color-foreground)]">
                  {c.name}
                </p>
                <p className="truncate text-xs text-[color:var(--color-foreground-muted)]">
                  {[
                    c.email || t("noEmail"),
                    c.code ? t("attachCodeLabel", { code: c.code }) : null,
                    t("attachChildrenLabel", { count: c.children }),
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </p>
              </div>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                className="shrink-0 gap-1.5"
                disabled={pending}
                onClick={() => attach(c)}
              >
                {pending ? (
                  <Loader2 className="size-3.5 animate-spin" aria-hidden />
                ) : (
                  <UserPlus className="size-3.5" aria-hidden />
                )}
                {t("attachAction")}
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
