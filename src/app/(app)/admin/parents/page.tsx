import Link from "next/link";
import { getTranslations } from "next-intl/server";
import { Prisma, UserStatus } from "@prisma/client";
import { Plus, Users, UsersRound } from "lucide-react";
import { PageHeader } from "@/components/shell/page-header";
import { LinkButton } from "@/components/ui/button";
import { Table, THead, TR, TH, TD } from "@/components/ui/table";
import { SortableTH, type SortDir } from "@/components/ui/sortable-th";
import { FilterPill } from "@/components/ui/filter-pill";
import { Pagination } from "@/components/ui/pagination";
import { UnverifiedEmailBadge } from "@/components/ui/unverified-email-badge";
import { YearPicker, UrlSelect } from "@/components/shell/year-picker";
import {
  BulkHeaderCheckbox,
  BulkRowCheckbox,
  BulkSelectionProvider,
} from "@/components/bulk-selection";
import { db } from "@/lib/db";
import { hasModule, requireModuleAccess } from "@/lib/permissions";
import { isPlaceholderEmail } from "@/lib/placeholder-email";
import { runWithTenant } from "@/lib/tenant-context";
import { cn } from "@/lib/utils";
import { displayName } from "@/lib/names";
import { ParentsSearchBox } from "./_search-box";
import { ParentRowActions } from "./_row-actions";
import { ParentsBulkToolbar } from "./_bulk-toolbar";
import { ACTIVE_PARENT_WHERE, PENDING_PARENT_WHERE } from "./_pending";

const BASE = "/admin/parents";

// ApplicationStatus → key in the `admissions` namespace (same explicit map as
// /admissions-admin — the enum name and the key don't always line up).
const APP_STATUS_KEY: Record<string, string> = {
  DRAFT: "statusDraft",
  SUBMITTED: "statusSubmitted",
  UNDER_REVIEW: "statusUnderReview",
  INTERVIEW_SCHEDULED: "statusInterview",
  ACCEPTED: "statusAccepted",
  WAITLISTED: "statusWaitlisted",
  DECLINED: "statusDeclined",
  WITHDRAWN: "statusWithdrawn",
};

const STATUS_KEY: Record<string, string> = {
  ACTIVE: "statusActive",
  INVITED: "statusInvited",
  DISABLED: "statusDisabled",
};

const STATUS_TONE: Record<string, string> = {
  ACTIVE:
    "bg-[color:var(--color-success-soft)] text-[color:var(--color-success-soft-fg)]",
  INVITED:
    "bg-[color:var(--color-warning-soft)] text-[color:var(--color-warning-soft-fg)]",
  DISABLED:
    "bg-[color:var(--color-surface-sunken)] text-[color:var(--color-foreground-muted)]",
};

const STATUSES: UserStatus[] = ["ACTIVE", "INVITED", "DISABLED"];

const SORTABLE_COLUMNS = [
  "name",
  "email",
  "children",
  "dossiers",
  "status",
  "createdAt",
] as const;
type SortKey = (typeof SORTABLE_COLUMNS)[number];

function orderByFor(
  sort: SortKey,
  dir: SortDir,
): Prisma.UserOrderByWithRelationInput {
  switch (sort) {
    case "email":
      return { email: dir };
    case "status":
      return { status: dir };
    case "createdAt":
      return { createdAt: dir };
    case "children":
      return { guardianProfile: { childLinks: { _count: dir } } };
    case "dossiers":
      return { submittedApps: { _count: dir } };
    case "name":
    default:
      return { name: dir };
  }
}

// Four mutually-exclusive buckets. "pending" = live account the school has
// not confirmed yet (no Dars id, no child linked — see ./_pending.ts);
// "active" is the confirmed remainder. Archived / deleted keep everything.
const VIEWS = ["active", "pending", "archived", "deleted"] as const;
type View = (typeof VIEWS)[number];

function parseView(raw: string | undefined): View {
  return (VIEWS as readonly string[]).includes(raw ?? "")
    ? (raw as View)
    : "active";
}

export default async function ParentsListPage({
  searchParams,
}: {
  searchParams: Promise<{
    q?: string;
    status?: string;
    sort?: string;
    dir?: string;
    view?: string;
    yearId?: string;
    scope?: string;
    page?: string;
  }>;
}) {
  const {
    q = "",
    status,
    sort,
    dir,
    view,
    yearId: yearIdParam,
    scope = "year",
    page: pageParam,
  } = await searchParams;
  const currentView: View = parseView(view);
  const { user, access } = await requireModuleAccess("eleves", "read");
  const canWrite = hasModule(access, "eleves", "write");
  const tenantId = user.tenantId;
  if (!tenantId) return null;

  return runWithTenant({ tenantId, slug: null }, async () => {
    const t = await getTranslations("parents");
    const tAdm = await getTranslations("admissions");
    const query = q.trim();
    const isPendingView = currentView === "pending";

    const sortKey: SortKey = (SORTABLE_COLUMNS as readonly string[]).includes(
      sort ?? "",
    )
      ? (sort as SortKey)
      : "name";
    const sortDir: SortDir = dir === "desc" ? "desc" : "asc";

    const statusFilter: UserStatus | undefined = (STATUSES as string[]).includes(
      status ?? "",
    )
      ? (status as UserStatus)
      : undefined;

    // Academic-year scope (mirrors the students page): show the families with
    // a child enrolled in the chosen year. scope=all lifts the year filter.
    const years = await db.academicYear.findMany({
      orderBy: { startDate: "desc" },
      select: { id: true, label: true, isActive: true },
    });
    const activeYear = years.find((y) => y.isActive) ?? years[0];
    const selectedYearId =
      yearIdParam && years.some((y) => y.id === yearIdParam)
        ? yearIdParam
        : activeYear?.id;
    const selectedYear = years.find((y) => y.id === selectedYearId);
    // Pending accounts have no child by definition, so the "families of the
    // year" scope can never match them — it is neither shown nor applied there.
    const restrictToYear = !isPendingView && scope !== "all" && years.length > 0;

    // Four mutually-exclusive lifecycle buckets. Status filter still
    // applies on top — e.g. "Archived parents who are also DISABLED".
    // Active / pending carry an OR (confirmed vs not), so the year scope
    // and the search go through AND to avoid clobbering it.
    const lifecycleWhere: Prisma.UserWhereInput =
      currentView === "active"
        ? ACTIVE_PARENT_WHERE
        : currentView === "pending"
          ? PENDING_PARENT_WHERE
          : currentView === "archived"
            ? { role: "PARENT", archived: true, deletedAt: null }
            : { role: "PARENT", deletedAt: { not: null } };

    const whereClause: Prisma.UserWhereInput = {
      ...lifecycleWhere,
      ...(statusFilter ? { status: statusFilter } : {}),
      AND: [
        ...(restrictToYear && selectedYearId
          ? [
              {
                guardianProfile: {
                  childLinks: {
                    some: {
                      student: {
                        enrollments: {
                          some: { academicYearId: selectedYearId },
                        },
                      },
                    },
                  },
                },
              } satisfies Prisma.UserWhereInput,
            ]
          : []),
        ...(query
          ? [
              {
                OR: [
                  { email: { contains: query, mode: "insensitive" } },
                  { name: { contains: query, mode: "insensitive" } },
                  { firstName: { contains: query, mode: "insensitive" } },
                  { lastName: { contains: query, mode: "insensitive" } },
                  {
                    guardianProfile: {
                      childLinks: {
                        some: {
                          student: {
                            OR: [
                              {
                                firstName: {
                                  contains: query,
                                  mode: "insensitive",
                                },
                              },
                              {
                                lastName: {
                                  contains: query,
                                  mode: "insensitive",
                                },
                              },
                            ],
                          },
                        },
                      },
                    },
                  },
                  {
                    guardianProfile: {
                      relation: { contains: query, mode: "insensitive" },
                    },
                  },
                  // By family code ("R0032", or just "r00"): every parent
                  // recorded under a matching code.
                  {
                    guardianProfile: {
                      family: { code: { contains: query, mode: "insensitive" } },
                    },
                  },
                ],
              } satisfies Prisma.UserWhereInput,
            ]
          : []),
      ],
    };

    // Pagination — 50 rows per page, the rest spill onto next pages.
    const PAGE_SIZE = 50;
    const totalMatching = await db.user.count({ where: whereClause });
    const pageCount = Math.max(1, Math.ceil(totalMatching / PAGE_SIZE));
    // The year view only lists families with a child enrolled in a class of
    // that year. A search can also match parents outside it — a family just
    // created, a child not placed in a class yet — who would otherwise look
    // missing: count them so the page can say where they are. The year
    // condition is the first entry of AND when it is applied (see above).
    const hiddenByYear =
      query && restrictToYear && selectedYearId
        ? Math.max(
            0,
            (await db.user.count({
              where: {
                ...whereClause,
                AND: (whereClause.AND as Prisma.UserWhereInput[]).slice(1),
              },
            })) - totalMatching,
          )
        : 0;
    const pageNum = (() => {
      const n = Number(pageParam);
      return Number.isInteger(n) && n > 0 ? Math.min(n, pageCount) : 1;
    })();

    const parents = await db.user.findMany({
      where: whereClause,
      orderBy: orderByFor(sortKey, sortDir),
      skip: (pageNum - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      select: {
        id: true,
        name: true,
        firstName: true,
        lastName: true,
        email: true,
        emailVerified: true,
        status: true,
        createdAt: true,
        archived: true,
        deletedAt: true,
        guardianProfile: {
          select: {
            familyId: true,
            family: { select: { code: true } },
            // Every link (a parent has a handful at most): the row counts the
            // children currently enrolled, and tells those of this account's
            // own family code from those it is linked to under another code.
            childLinks: {
              select: {
                student: {
                  select: {
                    firstName: true,
                    lastName: true,
                    familyId: true,
                    status: true,
                  },
                },
              },
            },
          },
        },
        // Dossiers column of the pending view: total + latest status, pulled
        // with the page query (one batched relation load, no per-row query).
        _count: { select: { submittedApps: true } },
        submittedApps: {
          select: { status: true },
          orderBy: { createdAt: "desc" },
          take: 1,
        },
      },
    });

    // Counts for the view tabs. Status + query filters intentionally
    // ignored so each tab shows the lifecycle-bucket total, not the
    // intersection — otherwise an admin filtering by query sees "0" on
    // every tab and can't tell where their search target lives.
    const [activeCount, pendingCount, archivedCount, deletedCount] =
      await Promise.all([
        db.user.count({ where: ACTIVE_PARENT_WHERE }),
        db.user.count({ where: PENDING_PARENT_WHERE }),
        db.user.count({
          where: { role: "PARENT", archived: true, deletedAt: null },
        }),
        db.user.count({
          where: { role: "PARENT", deletedAt: { not: null } },
        }),
      ]);

    const count = totalMatching;
    const countLabel = query
      ? t("countWithQuery", { count, query })
      : t("countAll", { count });

    // Preserve other params when navigating via sort/filter links. `page` is
    // intentionally NOT preserved on sort/filter/view changes so they reset to
    // page 1; pagination links use `pagePreserve` (which keeps every filter).
    const viewParam = currentView === "active" ? undefined : currentView;
    const yearParam = selectedYearId;
    const scopeParam = scope === "all" ? "all" : undefined;
    const preserve: Record<string, string | undefined> = {
      q: query || undefined,
      status: statusFilter,
      sort: sortKey,
      dir: sortDir,
      view: viewParam,
      yearId: yearParam,
      scope: scopeParam,
    };
    const filterPreserve: Record<string, string | undefined> = {
      q: preserve.q,
      sort: preserve.sort,
      dir: preserve.dir,
      view: preserve.view,
      yearId: yearParam,
      scope: scopeParam,
    };
    const viewPreserve: Record<string, string | undefined> = {
      q: preserve.q,
      sort: preserve.sort,
      dir: preserve.dir,
      yearId: yearParam,
      scope: scopeParam,
    };
    const pagePreserve: Record<string, string | undefined> = {
      q: preserve.q,
      status: statusFilter,
      sort: sortKey,
      dir: sortDir,
      view: viewParam,
      yearId: yearParam,
      scope: scopeParam,
    };
    const allVisibleIds = parents.map((p) => p.id);

    return (
        <main className="mx-auto max-w-6xl space-y-6 px-6 py-10">
          <PageHeader
            title={t("title")}
            description={t("lead")}
            action={
              canWrite ? (
                <div className="flex flex-wrap items-center gap-2">
                  <LinkButton
                    href="/admin/parents/new?family=1"
                    size="sm"
                    variant="secondary"
                    className="gap-1.5"
                  >
                    <UsersRound className="size-4" aria-hidden />
                    {t("createFamilyCta")}
                  </LinkButton>
                  <LinkButton href="/admin/parents/new" size="sm" className="gap-1.5">
                    <Plus className="size-4" aria-hidden />
                    {t("createCta")}
                  </LinkButton>
                </div>
              ) : undefined
            }
          />

          {/* View tabs — Active / Pending / Archived / Deleted */}
          <div className="flex flex-wrap items-center gap-2 border-b border-[color:var(--color-border-subtle)] pb-3">
            <ViewTab
              href={hrefWith(BASE, { ...viewPreserve, view: undefined })}
              label={t("viewActive")}
              count={activeCount}
              active={currentView === "active"}
            />
            <ViewTab
              href={hrefWith(BASE, { ...viewPreserve, view: "pending" })}
              label={t("viewPending")}
              count={pendingCount}
              active={isPendingView}
            />
            <ViewTab
              href={hrefWith(BASE, { ...viewPreserve, view: "archived" })}
              label={t("viewArchived")}
              count={archivedCount}
              active={currentView === "archived"}
            />
            <ViewTab
              href={hrefWith(BASE, { ...viewPreserve, view: "deleted" })}
              label={t("viewDeleted")}
              count={deletedCount}
              active={currentView === "deleted"}
            />
          </div>

          {isPendingView ? (
            <p className="max-w-3xl text-sm text-[color:var(--color-foreground-muted)]">
              {t("pendingLead")}
            </p>
          ) : null}

          {/* Search + filters on one row — same layout as /students. */}
          <div className="grid gap-3 sm:grid-cols-[1fr_auto_auto]">
            <ParentsSearchBox />
            {years.length > 0 && !isPendingView ? (
              <>
                <YearPicker years={years} selectedId={selectedYearId ?? ""} />
                <UrlSelect
                  name="scope"
                  value={restrictToYear ? "year" : "all"}
                  options={[
                    { value: "year", label: "Familles de l'année" },
                    { value: "all", label: "Tous les parents" },
                  ]}
                />
              </>
            ) : null}
          </div>
          <p
            aria-live="polite"
            className="text-xs text-[color:var(--color-foreground-muted)]"
          >
            {countLabel}
          </p>

          {restrictToYear && selectedYear ? (
            <p className="text-xs text-[color:var(--color-foreground-muted)]">
              <span className="font-medium text-[color:var(--color-foreground)]">
                {totalMatching}
              </span>{" "}
              · Familles avec un enfant inscrit en {selectedYear.label}
              {!selectedYear.isActive ? " · année non active" : ""}
            </p>
          ) : null}

          {hiddenByYear > 0 ? (
            <p
              role="status"
              className="rounded-md bg-[color:var(--color-warning-soft)] px-3 py-2 text-sm text-[color:var(--color-warning-soft-fg)]"
            >
              {t("searchOutsideYear", {
                count: hiddenByYear,
                year: selectedYear?.label ?? "",
              })}{" "}
              <Link
                href={hrefWith(BASE, { ...preserve, scope: "all" })}
                className="font-medium underline underline-offset-2"
              >
                {t("searchOutsideYearAction")}
              </Link>
            </p>
          ) : null}

          {/* Status filter pills */}
          <div className="flex flex-wrap items-center gap-2">
            <FilterPill
              href={hrefWith(BASE, { ...filterPreserve, status: undefined })}
              label={t("filterAll")}
              active={!statusFilter}
            />
            {STATUSES.map((s) => (
              <FilterPill
                key={s}
                href={hrefWith(BASE, { ...filterPreserve, status: s })}
                label={t(STATUS_KEY[s] ?? "statusActive")}
                active={statusFilter === s}
                tone={STATUS_TONE[s]}
              />
            ))}
          </div>

          {count === 0 ? (
            <div className="flex flex-col items-center rounded-lg border border-dashed border-[color:var(--color-border-strong)] bg-[color:var(--color-surface-raised)] py-12 text-center">
              <div className="mb-3 flex size-12 items-center justify-center rounded-full bg-[color:var(--color-brand-50)] text-[color:var(--color-brand-600)]">
                <Users className="size-6" aria-hidden />
              </div>
              <p className="max-w-xs text-sm text-[color:var(--color-foreground-muted)]">
                {query || statusFilter
                  ? t("emptySearch")
                  : isPendingView
                    ? t("emptyPending")
                    : currentView === "archived"
                      ? t("emptyArchived")
                      : currentView === "deleted"
                        ? t("emptyDeleted")
                        : t("empty")}
              </p>
              {canWrite && !query && !statusFilter && currentView === "active" ? (
                <div className="mt-5 flex flex-wrap justify-center gap-2">
                  <LinkButton
                    href="/admin/parents/new?family=1"
                    size="sm"
                    variant="secondary"
                    className="gap-1.5"
                  >
                    <UsersRound className="size-4" aria-hidden />
                    {t("createFamilyCta")}
                  </LinkButton>
                  <LinkButton href="/admin/parents/new" size="sm" className="gap-1.5">
                    <Plus className="size-4" aria-hidden />
                    {t("createCta")}
                  </LinkButton>
                </div>
              ) : null}
            </div>
          ) : (
            <BulkSelectionProvider allIds={allVisibleIds}>
              <ParentsBulkToolbar view={currentView} />
            <Table>
              <THead>
                <tr>
                  <TH className="w-[1%] pe-0">
                    <BulkHeaderCheckbox ariaLabel={t("bulkSelectAllLabel")} />
                  </TH>
                  <SortableTH
                    label={t("colName")}
                    column="name"
                    currentSort={sortKey}
                    currentDir={sortDir}
                    baseUrl={BASE}
                    preserve={preserve}
                  />
                  <SortableTH
                    label={t("colEmail")}
                    column="email"
                    currentSort={sortKey}
                    currentDir={sortDir}
                    baseUrl={BASE}
                    preserve={preserve}
                  />
                  {isPendingView ? (
                    <SortableTH
                      label={t("colDossiers")}
                      column="dossiers"
                      currentSort={sortKey}
                      currentDir={sortDir}
                      baseUrl={BASE}
                      preserve={preserve}
                      align="end"
                    />
                  ) : (
                    <>
                      <SortableTH
                        label={t("colChildren")}
                        column="children"
                        currentSort={sortKey}
                        currentDir={sortDir}
                        baseUrl={BASE}
                        preserve={preserve}
                        align="end"
                      />
                      <SortableTH
                        label={t("colStatus")}
                        column="status"
                        currentSort={sortKey}
                        currentDir={sortDir}
                        baseUrl={BASE}
                        preserve={preserve}
                      />
                    </>
                  )}
                  <SortableTH
                    label={t("colCreated")}
                    column="createdAt"
                    currentSort={sortKey}
                    currentDir={sortDir}
                    baseUrl={BASE}
                    preserve={preserve}
                  />
                  <TH className="text-end" />
                </tr>
              </THead>
              <tbody>
                {parents.map((p) => {
                  // A parent with children from two unions is linked to
                  // children of two family codes. The count shows those of
                  // this account's own code; the others are flagged apart,
                  // so the figure matches what the parent's page lists.
                  // Children who left the school are not counted here:
                  // the parent's page lists them under "Historique".
                  const links = (p.guardianProfile?.childLinks ?? []).filter(
                    (l) => l.student.status === "ENROLLED",
                  );
                  const ownCode = p.guardianProfile?.familyId ?? null;
                  const ownLinks = links.filter(
                    (l) => l.student.familyId === ownCode,
                  );
                  const otherLinks = links.filter(
                    (l) => l.student.familyId !== ownCode,
                  );
                  const previewLinks = [...ownLinks, ...otherLinks].slice(0, 3);
                  const childPreview = previewLinks
                    .map((l) => `${l.student.firstName} ${l.student.lastName}`)
                    .join(", ");
                  const totalKids = links.length;
                  const shownKids = previewLinks.length;
                  const ownKids = ownLinks.length;
                  const otherKids = otherLinks.length;
                  const isDeleted = p.deletedAt !== null;
                  const isArchived = p.archived;
                  const totalApps = p._count.submittedApps;
                  const latestStatus = p.submittedApps[0]?.status;
                  const latestStatusKey = latestStatus
                    ? APP_STATUS_KEY[latestStatus]
                    : undefined;
                  const latestStatusLabel = latestStatus
                    ? latestStatusKey
                      ? tAdm(latestStatusKey)
                      : latestStatus
                    : null;
                  return (
                    <TR
                      key={p.id}
                      className={
                        isDeleted
                          ? "opacity-50"
                          : isArchived
                            ? "opacity-60"
                            : undefined
                      }
                    >
                      <TD className="pe-0">
                        <BulkRowCheckbox
                          id={p.id}
                          ariaLabel={t("bulkSelectRow", {
                            name: displayName(p) || p.email,
                          })}
                        />
                      </TD>
                      <TD>
                        <Link
                          href={`/admin/parents/${p.id}`}
                          className="group flex items-center gap-3"
                        >
                          <ParentInitials name={displayName(p)} email={p.email} />
                          <div className="min-w-0">
                            <div className="flex items-center gap-2">
                              <span className="truncate font-medium text-[color:var(--color-foreground)] transition-colors group-hover:text-[color:var(--color-brand-600)]">
                                {displayName(p) || "—"}
                              </span>
                              {isDeleted ? (
                                <span className="inline-flex shrink-0 items-center rounded-full bg-[color:var(--color-danger)]/10 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wider text-[color:var(--color-danger)]">
                                  {t("deletedBadge")}
                                </span>
                              ) : isArchived ? (
                                <span className="inline-flex shrink-0 items-center rounded-full bg-[color:var(--color-surface-sunken)] px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wider text-[color:var(--color-foreground-muted)]">
                                  {t("archivedBadge")}
                                </span>
                              ) : null}
                              {p.guardianProfile?.family?.code ? (
                                <span
                                  className="inline-flex shrink-0 items-center rounded-full bg-[color:var(--color-surface-sunken)] px-1.5 py-0.5 font-mono text-[10px] text-[color:var(--color-foreground-muted)]"
                                  title="Code famille"
                                >
                                  {p.guardianProfile.family.code}
                                </span>
                              ) : null}
                            </div>
                            {childPreview ? (
                              <div className="mt-0.5 truncate text-xs text-[color:var(--color-foreground-muted)]">
                                {childPreview}
                                {totalKids > shownKids
                                  ? ` +${totalKids - shownKids}`
                                  : ""}
                              </div>
                            ) : null}
                          </div>
                        </Link>
                      </TD>
                      <TD className="text-[color:var(--color-foreground-muted)]">
                        <div className="flex flex-wrap items-center gap-2">
                          <span>{isPlaceholderEmail(p.email) ? t("noEmail") : p.email}</span>
                          {isPendingView && p.emailVerified === null ? (
                            <UnverifiedEmailBadge
                              label={t("emailUnverified")}
                              title={t("emailUnverifiedHint", { email: p.email })}
                            />
                          ) : null}
                        </div>
                      </TD>
                      {isPendingView ? (
                        <TD className="text-end tabular-nums">
                          <div className="flex flex-col items-end gap-0.5">
                            {totalApps > 0 ? (
                              <span className="inline-flex min-w-[24px] items-center justify-center rounded-full bg-[color:var(--color-brand-50)] px-2 py-0.5 text-xs font-semibold text-[color:var(--color-brand-700)]">
                                {totalApps}
                              </span>
                            ) : (
                              <span className="text-[color:var(--color-foreground-subtle)]">
                                0
                              </span>
                            )}
                            {latestStatusLabel ? (
                              <span className="text-[11px] text-[color:var(--color-foreground-muted)]">
                                {latestStatusLabel}
                              </span>
                            ) : null}
                          </div>
                        </TD>
                      ) : (
                        <>
                          <TD className="text-end tabular-nums">
                            <div className="flex flex-col items-end gap-0.5">
                              {ownKids > 0 ? (
                                <span className="inline-flex min-w-[24px] items-center justify-center rounded-full bg-[color:var(--color-brand-50)] px-2 py-0.5 text-xs font-semibold text-[color:var(--color-brand-700)]">
                                  {ownKids}
                                </span>
                              ) : (
                                <span className="text-[color:var(--color-foreground-subtle)]">
                                  0
                                </span>
                              )}
                              {otherKids > 0 ? (
                                <span className="whitespace-nowrap text-[11px] text-[color:var(--color-foreground-muted)]">
                                  {t("childrenOtherCode", { count: otherKids })}
                                </span>
                              ) : null}
                            </div>
                          </TD>
                          <TD>
                            <span
                              className={cn(
                                "inline-flex rounded-full px-2 py-0.5 text-xs font-medium",
                                STATUS_TONE[p.status],
                              )}
                            >
                              {t(STATUS_KEY[p.status] ?? "statusActive")}
                            </span>
                          </TD>
                        </>
                      )}
                      <TD className="tabular-nums text-[color:var(--color-foreground-muted)]">
                        {p.createdAt.toISOString().slice(0, 10)}
                      </TD>
                      <TD className="text-end">
                        <ParentRowActions
                          parentUserId={p.id}
                          parentLabel={displayName(p) || p.email}
                          archived={isArchived}
                          deleted={isDeleted}
                          pendingAccount={isPendingView}
                        />
                      </TD>
                    </TR>
                  );
                })}
              </tbody>
            </Table>
            <Pagination
              basePath={BASE}
              params={pagePreserve}
              page={pageNum}
              pageCount={pageCount}
              total={totalMatching}
              pageSize={PAGE_SIZE}
            />
            </BulkSelectionProvider>
          )}
        </main>
    );
  });
}

function ViewTab({
  href,
  label,
  count,
  active,
}: {
  href: string;
  label: string;
  count: number;
  active: boolean;
}) {
  return (
    <Link
      href={href}
      aria-current={active ? "page" : undefined}
      className={
        active
          ? "relative inline-flex items-center gap-2 rounded-md px-3 py-1.5 text-sm font-medium text-[color:var(--color-foreground)] transition-colors"
          : "inline-flex items-center gap-2 rounded-md px-3 py-1.5 text-sm font-medium text-[color:var(--color-foreground-muted)] transition-colors hover:bg-[color:var(--color-surface-sunken)] hover:text-[color:var(--color-foreground)]"
      }
    >
      <span>{label}</span>
      <span
        className={
          active
            ? "inline-flex min-w-[20px] items-center justify-center rounded-full bg-[color:var(--color-brand-50)] px-1.5 py-0.5 text-[10px] font-semibold tabular-nums text-[color:var(--color-brand-700)]"
            : "inline-flex min-w-[20px] items-center justify-center rounded-full bg-[color:var(--color-surface-sunken)] px-1.5 py-0.5 text-[10px] font-semibold tabular-nums text-[color:var(--color-foreground-muted)]"
        }
      >
        {count}
      </span>
      {active ? (
        <span
          aria-hidden
          className="absolute -bottom-3 left-0 right-0 h-0.5 rounded-full bg-[color:var(--color-brand-600)]"
        />
      ) : null}
    </Link>
  );
}

function hrefWith(
  base: string,
  params: Record<string, string | undefined>,
): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v != null && v !== "") sp.set(k, v);
  }
  const qs = sp.toString();
  return qs ? `${base}?${qs}` : base;
}

function ParentInitials({
  name,
  email,
}: {
  name: string | null;
  email: string;
}) {
  const source = name?.trim() || email;
  const parts = source.split(/[\s@.]+/).filter(Boolean);
  const initials = (
    parts[0]?.charAt(0) + (parts[1]?.charAt(0) ?? "")
  ).toUpperCase();
  return (
    <div
      aria-hidden
      className="flex size-8 shrink-0 items-center justify-center rounded-md bg-[color:var(--color-brand-50)] text-xs font-semibold text-[color:var(--color-brand-700)]"
    >
      {initials || "·"}
    </div>
  );
}

