"use client";

import { useActionState, useState } from "react";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Input, Select, Textarea } from "@/components/ui/input";
import { Field } from "@/components/ui/field";
import { type FieldDef } from "@/lib/entity-fields";
import {
  PARENT_CREATE_BUILTIN_KEYS,
  type ParentCreateBuiltinKey,
  type ParentCreateConfig,
  parentCreateDefaultLabel,
} from "@/lib/parent-create-config";
import { RESPONSABLE_RELATIONS } from "@/lib/responsable-relations";
import { createParent, type ParentFormState } from "../_actions";

/**
 * The "Add a parent" form is now data-driven by Tenant.parentCreateFieldsConfig.
 * - email + password are always rendered (auth necessity).
 * - firstName, lastName, relation, locale are rendered only when the
 *   tenant's config doesn't set them to "hidden". Their `required`
 *   attribute mirrors the configured mode.
 * - Any custom fields are rendered after the standard block, with names
 *   prefixed by "f-" so the server action can pull them out and write
 *   them into User.customAnswers.
 */
export function CreateParentForm({
  config,
  labels,
  linkStudent,
  family,
}: {
  config: ParentCreateConfig;
  /**
   * The family flows of the Parents console:
   *  - `create`: "Créer une famille" — this parent carries the new family code;
   *  - `join`: "Ajouter un parent" from a family file — the parent joins it.
   * In both, the relation is always asked (père by default when creating) and
   * the e-mail and password may be left empty (a parent without a login).
   */
  family?:
    | { mode: "create"; note: string }
    | {
        mode: "join";
        familyId: string;
        /** Family file to come back to (a parent of that family). */
        from: string;
        defaultRelation: string;
        note: string;
      };
  /**
   * Set when the form is opened from a child's page: the new parent is
   * linked to that child and recorded under its family code. `note` says so.
   */
  linkStudent?: { id: string; note: string };
  /**
   * Override the default i18n labels for built-in fields. Pass the
   * tenant-configured labels (resolved from parentFieldsConfig's
   * userBoundTo fields) so this form matches the rest of the app
   * (Compte tab, EditParentForm, parent dossier, etc.).
   */
  labels?: {
    firstName?: string;
    lastName?: string;
    email?: string;
  };
}) {
  const t = useTranslations("parents");
  const tCommon = useTranslations("common");
  const tDossier = useTranslations("dossierForms");
  const [state, formAction, pending] = useActionState<ParentFormState, FormData>(
    createParent,
    {},
  );

  // In the family flows the relation decides père / mère: always asked.
  const req = (k: ParentCreateBuiltinKey) =>
    config.builtin[k] === "required" || (k === "relation" && !!family);
  const loginOptional = !!family;
  // A password needs an e-mail to sign in with: once one is typed, the
  // e-mail becomes required (checked here rather than after a round trip
  // that would clear the form).
  const [passwordTyped, setPasswordTyped] = useState(false);
  const emailRequired = !loginOptional || passwordTyped;
  const defaultRelation =
    family?.mode === "join" ? family.defaultRelation : family ? "pere" : "";
  const cancelHref =
    family?.mode === "join" ? `/admin/parents/${family.from}` : "/admin/parents";
  // Standard fields, in the admin-configured order, hidden ones dropped.
  const orderedBuiltin = [...PARENT_CREATE_BUILTIN_KEYS]
    .filter((k) => config.builtin[k] !== "hidden" || (k === "relation" && !!family))
    .sort(
      (a, b) =>
        (config.builtinMeta?.[a]?.order ?? PARENT_CREATE_BUILTIN_KEYS.indexOf(a)) -
        (config.builtinMeta?.[b]?.order ?? PARENT_CREATE_BUILTIN_KEYS.indexOf(b)),
    );

  // Built-in label: explicit create-form override → app-wide label → i18n.
  const defaultLabel = (k: ParentCreateBuiltinKey): string => {
    const base = parentCreateDefaultLabel(k, (s) => t(s as never));
    if (k === "firstName") return labels?.firstName ?? base;
    if (k === "lastName") return labels?.lastName ?? base;
    return base;
  };
  const labelFor = (k: ParentCreateBuiltinKey) =>
    config.builtinMeta?.[k]?.label || defaultLabel(k);

  function renderBuiltin(k: ParentCreateBuiltinKey) {
    if (k === "relation") {
      return (
        <Field key={k} label={labelFor(k)} htmlFor="relation" required={req(k)}>
          <Select
            id="relation"
            name="relation"
            required={req(k)}
            defaultValue={defaultRelation}
          >
            <option value="">—</option>
            {RESPONSABLE_RELATIONS.map((r) => (
              <option key={r} value={r}>
                {tDossier(`responsable.relations.${r}` as never)}
              </option>
            ))}
          </Select>
        </Field>
      );
    }
    if (k === "locale") {
      return (
        <Field key={k} label={labelFor(k)} htmlFor="locale" required={req(k)}>
          <Select id="locale" name="locale" defaultValue="fr">
            <option value="fr">Français</option>
            <option value="en">English</option>
            <option value="ar">العربية</option>
          </Select>
        </Field>
      );
    }
    // firstName / lastName
    return (
      <Field
        key={k}
        label={labelFor(k)}
        htmlFor={k}
        required={req(k)}
        error={state.errors?.[k]}
      >
        <Input id={k} name={k} required={req(k)} autoFocus={k === "firstName"} />
      </Field>
    );
  }

  const sortedFields = [...config.fields]
    .filter((f) => f.active !== false)
    .sort((a, b) => a.order - b.order);

  return (
    <form action={formAction} className="space-y-5">
      {linkStudent ? (
        <>
          <input type="hidden" name="studentId" value={linkStudent.id} />
          <p className="rounded-md bg-[color:var(--color-surface-sunken)] px-3 py-2 text-sm text-[color:var(--color-foreground-muted)]">
            {linkStudent.note}
          </p>
        </>
      ) : null}
      {family ? (
        <>
          <input type="hidden" name="mode" value={family.mode === "create" ? "family" : "join"} />
          {family.mode === "join" ? (
            <>
              <input type="hidden" name="familyId" value={family.familyId} />
              <input type="hidden" name="from" value={family.from} />
            </>
          ) : null}
          <p className="rounded-md bg-[color:var(--color-surface-sunken)] px-3 py-2 text-sm text-[color:var(--color-foreground-muted)]">
            {family.note}
          </p>
        </>
      ) : null}
      {orderedBuiltin.map(renderBuiltin)}

      <Field
        label={labels?.email ?? t("fieldEmail")}
        htmlFor="email"
        required={emailRequired}
        hint={loginOptional ? t("fieldEmailOptionalHint") : undefined}
        error={
          state.errors?.email === "exists"
            ? t("emailExists")
            : state.errors?.email === "neededForLogin"
              ? t("emailNeededForLogin")
              : state.errors?.email
        }
      >
        <Input id="email" name="email" type="email" required={emailRequired} />
      </Field>

      <Field
        label={t("fieldPassword")}
        htmlFor="password"
        required={!loginOptional}
        hint={loginOptional ? t("fieldPasswordOptionalHint") : t("fieldPasswordHint")}
        error={state.errors?.password}
      >
        <Input
          id="password"
          name="password"
          type="text"
          required={!loginOptional}
          minLength={8}
          onChange={(e) => setPasswordTyped(e.target.value !== "")}
        />
      </Field>

      {sortedFields.length > 0 ? (
        <div className="space-y-4 border-t border-[color:var(--color-border-subtle)] pt-5">
          {sortedFields.map((f) => (
            <CustomFieldInput key={f.id} field={f} error={state.errors?.[`f-${f.id}`]} />
          ))}
        </div>
      ) : null}

      {state.formError ? (
        <p className="text-sm text-red-600" role="alert">
          {state.formError === "no-family" ? t("familyNotFound") : state.formError}
        </p>
      ) : null}

      <div className="flex items-center justify-end gap-2 pt-2">
        <a
          href={cancelHref}
          className="inline-flex items-center rounded-md border border-[color:var(--border)] px-4 py-2 text-sm font-medium transition hover:bg-[color:var(--muted)]"
        >
          {tCommon("cancel")}
        </a>
        <Button type="submit" disabled={pending}>
          {pending ? tCommon("loading") : tCommon("create")}
        </Button>
      </div>
    </form>
  );
}

function CustomFieldInput({
  field,
  error,
}: {
  field: FieldDef;
  error?: string;
}) {
  const name = `f-${field.id}`;
  const common = {
    id: name,
    name,
    required: field.required,
  };

  let control: React.ReactNode;
  switch (field.type) {
    case "long_text":
      control = <Textarea {...common} rows={3} />;
      break;
    case "select":
      control = (
        <Select {...common} defaultValue="">
          <option value="" disabled>
            —
          </option>
          {(field.options ?? []).map((opt) => (
            <option key={opt} value={opt}>
              {opt}
            </option>
          ))}
        </Select>
      );
      break;
    case "yes_no":
      control = (
        <Select {...common} defaultValue="">
          <option value="" disabled>
            —
          </option>
          <option value="yes">Oui</option>
          <option value="no">Non</option>
        </Select>
      );
      break;
    case "date":
      control = <Input {...common} type="date" />;
      break;
    case "number":
      control = <Input {...common} type="number" inputMode="numeric" />;
      break;
    case "phone":
      control = <Input {...common} type="tel" inputMode="tel" />;
      break;
    case "email":
      control = <Input {...common} type="email" inputMode="email" />;
      break;
    case "short_text":
    default:
      control = <Input {...common} />;
  }

  return (
    <Field
      label={field.label || field.key}
      htmlFor={name}
      required={field.required}
      hint={field.hint}
      error={error}
    >
      {control}
    </Field>
  );
}
