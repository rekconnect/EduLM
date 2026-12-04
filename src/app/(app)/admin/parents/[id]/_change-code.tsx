"use client";

import { useState, useTransition } from "react";
import { useTranslations } from "next-intl";
import { unstable_rethrow } from "next/navigation";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { changeFamilyCode, previewFamilyCodeChange } from "../_actions";

/**
 * Change the code of the family this parent belongs to. Shows first what will
 * change (the children's codes follow, same suffix) and asks; the server then
 * refuses if the family changed in between.
 */
export function ChangeFamilyCodeForm({
  parentId,
  code,
}: {
  parentId: string;
  /** The family code today. */
  code: string;
}) {
  const t = useTranslations("parents");
  const [value, setValue] = useState(code);
  const [pending, startTransition] = useTransition();

  const refusal = (error?: string, to?: string, detail?: string) => {
    switch (error) {
      case "invalid":
        return t("changeCodeInvalid");
      case "same":
        return t("changeCodeSame");
      case "taken":
        return t("changeCodeTaken", { to: to ?? value.trim().toUpperCase() });
      case "child-code-taken":
        return t("changeCodeChildTaken", { detail: detail ?? "" });
      case "changed":
        return t("changeCodeChanged");
      default:
        return t("changeCodeError");
    }
  };

  function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (pending) return;
    const typed = value;
    startTransition(async () => {
      try {
        const plan = await previewFamilyCodeChange(parentId, typed);
        if (!plan.ok) {
          toast.error(refusal(plan.error, plan.to, plan.detail), { duration: 10000 });
          return;
        }
        const recoded = plan.recoded ?? [];
        const message = t("changeCodeConfirm", {
          from: plan.from ?? code,
          to: plan.to ?? typed,
          recodedCount: recoded.length,
          // Bidi isolates keep "6001 → 7001" in order inside Arabic text.
          list: recoded.map((r) => `⁦${r.from} → ${r.to}⁩`).join(", "),
          skipped: plan.skipped ?? 0,
          dars: plan.fromDars ? "yes" : "no",
        });
        if (!window.confirm(message)) return;
        const done = await changeFamilyCode(parentId, typed, {
          from: plan.from ?? code,
          recodedCount: recoded.length,
        });
        if (done.ok) {
          setValue(done.to ?? typed);
          toast.success(t("changeCodeDone", { from: done.from ?? code, to: done.to ?? typed }));
        } else {
          toast.error(refusal(done.error, done.to, done.detail), { duration: 10000 });
        }
      } catch (err) {
        unstable_rethrow(err);
        toast.error(t("changeCodeError"), { duration: 10000 });
      }
    });
  }

  return (
    <form onSubmit={onSubmit} className="flex flex-wrap items-end gap-2">
      <label className="block min-w-[10rem] flex-1 space-y-1">
        <span className="text-xs text-[color:var(--color-foreground-muted)]">
          {t("changeCodeLabel")}
        </span>
        <Input
          value={value}
          onChange={(e) => setValue(e.target.value)}
          maxLength={16}
          autoComplete="off"
          spellCheck={false}
          dir="ltr"
          disabled={pending}
        />
      </label>
      <Button
        type="submit"
        size="sm"
        variant="secondary"
        disabled={pending || value.trim() === "" || value.trim() === code}
        className="gap-2"
      >
        {pending ? <Loader2 className="size-4 animate-spin" aria-hidden /> : null}
        {t("changeCodeAction")}
      </Button>
    </form>
  );
}
