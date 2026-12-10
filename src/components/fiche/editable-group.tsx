"use client";

import { Fragment, useState, useTransition } from "react";
import { Pencil, Check, X, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Input, Select, Textarea } from "@/components/ui/input";
import {
  evaluateDisableIf,
  evaluateShowIf,
  withSubheadings,
  type FieldDef,
} from "@/lib/entity-fields";
import { CLASS_FIELD_KEY } from "@/lib/class-field";

type ClassOption = { id: string; name: string };

const YESNO = (v: string) =>
  v === "yes" || v === "Oui" || v === "true"
    ? "Oui"
    : v === "no" || v === "Non" || v === "false"
      ? "Non"
      : v;

function EditField({
  field,
  value,
  onChange,
  classOptions,
  disabled = false,
}: {
  field: FieldDef;
  value: string;
  onChange: (v: string) => void;
  classOptions?: ClassOption[];
  /** Greyed out by the field's disableIf rule: shown, not editable. */
  disabled?: boolean;
}) {
  const common = {
    id: `e-${field.key}`,
    value,
    disabled,
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) =>
      onChange(e.target.value),
  };
  let control: React.ReactNode;
  if (field.key === CLASS_FIELD_KEY && classOptions) {
    // The pupil's class in the active year: a real placement, not free text.
    control = (
      <Select {...common}>
        <option value="">—</option>
        {classOptions.map((c) => (
          <option key={c.id} value={c.id}>
            {c.name}
          </option>
        ))}
      </Select>
    );
    return (
      <label className="block space-y-1">
        <span className="text-xs text-[color:var(--color-foreground-muted)]">{field.label}</span>
        {control}
      </label>
    );
  }
  switch (field.type) {
    case "select":
      control = (
        <Select {...common}>
          <option value="">—</option>
          {(field.options ?? []).map((o) => (
            <option key={o} value={o}>
              {o}
            </option>
          ))}
        </Select>
      );
      break;
    case "yes_no":
      control = (
        <Select {...common}>
          <option value="">—</option>
          <option value="yes">Oui</option>
          <option value="no">Non</option>
        </Select>
      );
      break;
    case "long_text":
      control = <Textarea {...common} rows={2} />;
      break;
    case "date":
      control = <Input {...common} type="date" />;
      break;
    case "email":
      control = <Input {...common} type="email" />;
      break;
    case "phone":
      control = <Input {...common} type="tel" />;
      break;
    case "number":
      control = <Input {...common} type="number" inputMode="decimal" />;
      break;
    default:
      control = <Input {...common} type="text" />;
  }
  return (
    <label className="block space-y-1">
      <span className="text-xs text-[color:var(--color-foreground-muted)]">{field.label}</span>
      {control}
    </label>
  );
}

/**
 * One editable category block: a small title + its own pencil. Click to
 * edit just this block's fields in place; Save routes via the supplied
 * server action. Used for every category on a parent, the address, and
 * each child — and on the student detail fiche.
 */
export function EditableGroup({
  title,
  fields,
  initialValues,
  displayValues,
  onSave,
  rtl = false,
  classOptions,
}: {
  title: string;
  fields: FieldDef[];
  /** Classes of the active year. When given, the "Classe" field (key
   *  CLASS_FIELD_KEY) is a picker whose value is a class id. */
  classOptions?: ClassOption[];
  /** The record's OWN values — seed the edit inputs and get saved as-is. */
  initialValues: Record<string, string>;
  /**
   * Read-mode display values, when they differ from what's edited/saved — e.g.
   * a student field inheriting the father's communauté. Falls back to the own
   * value when a key is empty, so editing (and saving) still operates on the
   * record's OWN value and never materialises an inherited fallback.
   */
  displayValues?: Record<string, string>;
  onSave: (values: Record<string, string>) => Promise<{ ok: boolean; error?: string }>;
  rtl?: boolean;
}) {
  const seed = () =>
    Object.fromEntries(fields.map((f) => [f.key, initialValues[f.key] ?? ""]));
  const [editing, setEditing] = useState(false);
  const [values, setValues] = useState<Record<string, string>>(seed);
  const [pending, start] = useTransition();

  if (fields.length === 0) return null;

  const set = (k: string, v: string) => setValues((p) => ({ ...p, [k]: v }));

  // Honor conditional visibility (showIf / hideIf). Recomputes from `values`,
  // so toggling e.g. Transport = Non hides Aller/Retour live while editing.
  // Answers are keyed by field key; rules point at a field id. Dars fields
  // have id === key, fields made in Settings may not: alias both, so a rule
  // on a field of this group resolves either way.
  const ruleValues: Record<string, string> = { ...values };
  for (const f of fields) {
    if (f.id !== f.key && !(f.id in ruleValues)) ruleValues[f.id] = values[f.key] ?? "";
  }
  const visible = fields.filter((f) => evaluateShowIf(f, ruleValues));

  function save() {
    start(async () => {
      const r = await onSave(values);
      if (r.ok) {
        toast.success("Enregistré");
        setEditing(false);
      } else {
        toast.error("Échec de l'enregistrement");
      }
    });
  }
  function cancel() {
    setValues(seed());
    setEditing(false);
  }

  const readRows = visible
    .map((f) => {
      // Own value wins; fall back to the inherited display value when empty.
      const own = values[f.key];
      const raw =
        f.key === CLASS_FIELD_KEY && classOptions
          ? (classOptions.find((c) => c.id === own)?.name ?? displayValues?.[f.key] ?? "")
          : own || displayValues?.[f.key] || "";
      return {
        label: f.label,
        value: f.type === "yes_no" ? YESNO(raw) : raw,
        subheading: f.subheading,
      };
    })
    .filter((r) => r.value && r.value.trim().length > 0);

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <h4 className="text-[0.7rem] font-semibold uppercase tracking-wider text-[color:var(--color-foreground-subtle)]">
          {title}
        </h4>
        {editing ? (
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={cancel}
              disabled={pending}
              aria-label="Annuler"
              className="inline-flex size-6 items-center justify-center rounded text-[color:var(--color-foreground-muted)] transition-colors duration-150 ease-out hover:bg-[color:var(--color-surface-hover)] hover:text-[color:var(--color-foreground)]"
            >
              <X className="size-3.5" aria-hidden />
            </button>
            <button
              type="button"
              onClick={save}
              disabled={pending}
              className="inline-flex h-6 items-center gap-1 rounded bg-[color:var(--color-brand-600)] px-2 text-xs font-medium text-[color:var(--color-foreground-onbrand)] transition-colors duration-150 ease-out hover:bg-[color:var(--color-brand-700)] disabled:opacity-60"
            >
              {pending ? <Loader2 className="size-3 animate-spin" aria-hidden /> : <Check className="size-3" aria-hidden />}
              OK
            </button>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => setEditing(true)}
            aria-label={`Modifier ${title}`}
            className="inline-flex size-6 items-center justify-center rounded text-[color:var(--color-foreground-subtle)] transition-colors duration-150 ease-out hover:bg-[color:var(--color-surface-hover)] hover:text-[color:var(--color-foreground)]"
          >
            <Pencil className="size-3" aria-hidden />
          </button>
        )}
      </div>

      {editing ? (
        <div dir={rtl ? "rtl" : undefined} className="grid gap-3 sm:grid-cols-2">
          {withSubheadings(visible).map(({ field: f, heading }) => (
            <Fragment key={f.key}>
              {heading ? <GroupSubheading text={heading} /> : null}
              <EditField
                field={f}
                value={values[f.key] ?? ""}
                onChange={(v) => set(f.key, v)}
                classOptions={classOptions}
                disabled={evaluateDisableIf(f, ruleValues)}
              />
            </Fragment>
          ))}
        </div>
      ) : readRows.length === 0 ? (
        <p className="text-sm text-[color:var(--color-foreground-subtle)]">—</p>
      ) : (
        <dl dir={rtl ? "rtl" : undefined} className="grid gap-x-6 gap-y-2.5 sm:grid-cols-2">
          {withSubheadings(readRows).map(({ field: r, heading }) => (
            <Fragment key={r.label}>
              {heading ? (
                // Inside a <dl> a heading must still be a dt group.
                <div className="sm:col-span-2">
                  <dt className={SUBHEADING_CLASS}>
                    <bdi>{heading}</bdi>
                  </dt>
                </div>
              ) : null}
              <div className="min-w-0">
                <dt className="text-xs text-[color:var(--color-foreground-muted)]">{r.label}</dt>
                <dd className="truncate text-sm font-medium text-[color:var(--color-foreground)]">{r.value}</dd>
              </div>
            </Fragment>
          ))}
        </dl>
      )}
    </div>
  );
}

const SUBHEADING_CLASS =
  "border-b border-[color:var(--color-border-subtle)] pb-1 pt-1 text-xs font-semibold text-[color:var(--color-foreground)]";

/** Sub-title inside a block (full row; aligned with the block, <bdi> keeps the
 *  text's own direction; no letter spacing, which breaks Arabic joining). */
function GroupSubheading({ text }: { text: string }) {
  return (
    <div className={`${SUBHEADING_CLASS} sm:col-span-2`}>
      <bdi>{text}</bdi>
    </div>
  );
}
