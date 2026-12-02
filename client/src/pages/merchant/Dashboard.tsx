import { dashboardHomeLabels } from "@/lib/dashboard-labels";
import { useEffect, useRef, useState } from "react";
import { DashboardSources } from "@/components/merchant/DashboardSources";
import { normalizeBusinessType } from "@/components/merchant/navigation";
import { useTranslation } from "react-i18next";
import { Link, useSearch, useLocation } from "wouter";
import {
  ArrowLeft,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Circle,
  Plus,
} from "lucide-react";
import { trpc } from "@/lib/trpc";
import { DashboardAnalytics } from "@/components/merchant/DashboardAnalytics";
import { AssistantScheduleStatus } from "@/components/merchant/AssistantScheduleStatus";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { DashboardSkeleton } from "@/components/DashboardSkeleton";
import { TrialBanner } from "@/components/TrialBanner";
import { LearningEvidenceCard } from "@/components/LearningEvidenceCard";
import { QueryStateCard } from "@/components/QueryStateCard";
const freshRead = {
  staleTime: 0,
  refetchOnMount: "always" as const,
  retry: false,
};
function useLabels() {
  const { t, i18n } = useTranslation();
  return {
    label: dashboardHomeLabels(t),
    i18n,
  };
}
function PanelError({ retry }: { retry: () => void }) {
  const { label } = useLabels();
  return (
    <div role="alert" className="mw-query-error">
      <p>{label("failed")}</p>
      <Button type="button" variant="outline" onClick={retry}>
        {label("retry")}
      </Button>
    </div>
  );
}
export default function MerchantDashboard() {
  const { label } = useLabels();
  const merchant = trpc.merchants.getCurrent.useQuery(undefined, freshRead);
  if (merchant.isLoading || merchant.isFetching) return <DashboardSkeleton />;
  if (merchant.isError || !merchant.data)
    return (
      <QueryStateCard
        kind="error"
        title={label("storeFailed")}
        description={label("storeHelp")}
        retryLabel={label("retry")}
        onRetry={() => void merchant.refetch()}
      />
    );
  return <DashboardContent key={merchant.data.id} merchant={merchant.data} />;
}
function DashboardContent({
  merchant,
}: {
  merchant: {
    id: number;
    businessName: string;
    businessType?: string | null;
    autoReplyEnabled?: number | boolean | null;
  };
}) {
  const { label, i18n } = useLabels(),
    search = useSearch(),
    [, navigate] = useLocation();
  const requestedDays = Number(new URLSearchParams(search).get("days"));
  const days: 7 | 30 | 90 =
    requestedDays === 30 || requestedDays === 90 ? requestedDays : 7;
  const setDays = (value: string) => {
    const params = new URLSearchParams(search);
    params.set("days", value);
    navigate("/merchant/dashboard?" + params.toString());
  };
  const [quickOpen, setQuickOpen] = useState(false),
    [detailsOpen, setDetailsOpen] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const onboarding = trpc.merchants.getOnboardingStatus.useQuery(
    undefined,
    freshRead
  );
  const summary = trpc.dashboard.workspace.useQuery({ days }, freshRead);
  const recent = trpc.conversations.listRecent.useQuery(
    { limit: 5 },
    freshRead
  );
  const count = trpc.conversations.count.useQuery(undefined, freshRead);
  const campaigns = trpc.campaigns.getStats.useQuery(undefined, freshRead);
  const businessType = normalizeBusinessType(merchant.businessType);
  const showStoreReviews = businessType !== "services";
  const reviews = trpc.reviews.getStats.useQuery(
    { merchantId: merchant.id },
    { ...freshRead, enabled: showStoreReviews }
  );
  const response = trpc.botSettings.shouldRespond.useQuery(
    undefined,
    freshRead
  );
  const onboardingStatus =
    !onboarding.isError && !onboarding.isFetching ? onboarding.data : undefined;
  const setupCompleted = onboardingStatus?.setupCompleted === true;
  const channelReady = onboardingStatus?.channelState === "connected";
  const catalogReady =
    setupCompleted ||
    (!summary.isError &&
      !summary.isFetching &&
      (summary.data?.products?.length ?? 0) > 0) ||
    (typeof onboardingStatus?.currentStep === "number" &&
      onboardingStatus.currentStep >= 4);
  const autoReplyReady =
    merchant.autoReplyEnabled !== undefined && merchant.autoReplyEnabled !== null
      ? Boolean(merchant.autoReplyEnabled)
      : Boolean(
          !response.isError &&
            !response.isFetching &&
            response.data &&
            (response.data.shouldRespond ||
              response.data.reason !== "Auto-reply is disabled")
        );
  const [testedMarked, setTestedMarked] = useState(() => {
    try {
      return (
        typeof window !== "undefined" &&
        window.sessionStorage.getItem(`sari:checklist:tested:${merchant.id}`) ===
          "1"
      );
    } catch {
      return false;
    }
  });
  const testedSariReady =
    testedMarked ||
    (setupCompleted &&
      channelReady &&
      autoReplyReady &&
      !count.isError &&
      typeof count.data === "number" &&
      count.data > 0);
  const checklistSteps = [
    {
      id: "catalog",
      href:
        businessType === "services"
          ? "/merchant/services"
          : "/merchant/products",
      label:
        businessType === "services"
          ? label("checklistStepCatalogServices")
          : label("checklistStepCatalogStore"),
      done: catalogReady,
    },
    {
      id: "whatsapp",
      href: "/merchant/whatsapp-instances",
      label: label("checklistStepWhatsapp"),
      done: channelReady,
    },
    {
      id: "autoReply",
      href: "/merchant/bot-settings",
      label: label("checklistStepAutoReply"),
      done: autoReplyReady,
    },
    {
      id: "testSari",
      href: "/merchant/test-sari",
      label: label("checklistStepTestSari"),
      done: testedSariReady,
      onClick: () => {
        setTestedMarked(true);
        try {
          window.sessionStorage.setItem(
            `sari:checklist:tested:${merchant.id}`,
            "1"
          );
        } catch {
          // Storage may be disabled in private browsing
        }
      },
    },
  ];
  const checklistDoneCount = checklistSteps.filter(step => step.done).length;
  const checklistAllDone = checklistDoneCount === checklistSteps.length;
  const [checklistExpanded, setChecklistExpanded] = useState(true);
  useEffect(() => {
    if (checklistAllDone) {
      setChecklistExpanded(false);
    }
  }, [checklistAllDone]);
  const quickActions =
    businessType === "store"
      ? ([
          ["/merchant/products", "manageProducts"],
          ["/merchant/platform-integrations", "storeIntegrations"],
          ["/merchant/campaigns/new", "newCampaign"],
          ["/merchant/payment-settings", "paymentSettings"],
        ] as const)
      : businessType === "services"
        ? ([
            ["/merchant/services/new", "newService"],
            ["/merchant/bookings", "manageBookings"],
            ["/merchant/calendar", "viewCalendar"],
            ["/merchant/whatsapp-instances", "whatsappChannel"],
          ] as const)
        : ([
            ["/merchant/products", "manageProducts"],
            ["/merchant/services/new", "newService"],
            ["/merchant/whatsapp-instances", "whatsappChannel"],
            ["/merchant/payment-settings", "paymentSettings"],
            ["/merchant/campaigns/new", "newCampaign"],
          ] as const);
  const locale = i18n.language.startsWith("ar") ? "ar-SA" : "en-GB",
    Arrow = i18n.dir() === "rtl" ? ArrowLeft : ArrowRight;
  const integer = (value: unknown) =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0
      ? value.toLocaleString(locale)
      : label("unavailable");
  const campaignsReady =
    !campaigns.isError && !campaigns.isFetching && campaigns.data;
  const reviewsReady = !reviews.isError && !reviews.isFetching && reviews.data;
  const reviewAverage =
    reviewsReady &&
    reviewsReady.totalReviews > 0 &&
    Number.isFinite(reviewsReady.averageRating) &&
    reviewsReady.averageRating >= 0 &&
    reviewsReady.averageRating <= 5
      ? reviewsReady.averageRating.toLocaleString(locale, {
          minimumFractionDigits: 1,
          maximumFractionDigits: 1,
        })
      : label("unavailable");
  return (
    <div className="mw-home" dir={i18n.dir()}>
      <header className="mw-page-heading">
        <div>
          <p className="mw-eyebrow">
            {new Date().toLocaleDateString(locale, {
              calendar: "gregory",
              weekday: "long",
              day: "numeric",
              month: "long",
              year: "numeric",
            })}
          </p>
          <h1>{label("welcome", { name: merchant.businessName })}</h1>
          <p>{label("intro")}</p>
        </div>
        <div className="mw-page-actions">
          <label htmlFor="dashboard-period" className="sr-only">
            {label("period")}
          </label>
          <select
            id="dashboard-period"
            value={days}
            onChange={e => setDays(e.target.value)}
          >
            {([7, 30, 90] as const).map(d => (
              <option key={d} value={d}>
                {label(d === 7 ? "week" : "days", { count: d })}
              </option>
            ))}
          </select>
          <Button ref={opener} onClick={() => setQuickOpen(true)}>
            <Plus aria-hidden="true" />
            {label("quick")}
          </Button>
        </div>
      </header>
      <TrialBanner />
      {onboarding.isFetching ? (
        <p role="status">{label("checkingSetup")}</p>
      ) : onboarding.isError || !onboardingStatus ? (
        <PanelError retry={() => void onboarding.refetch()} />
      ) : (
        !setupCompleted && (
          <section role="status" className="mw-attention">
            <div>
              <h2>{label("setup")}</h2>
              <p>{label("setupHelp")}</p>
            </div>
            <Link href="/merchant/setup-wizard" className="mw-link">
              {label("finishSetup")}
              <Arrow aria-hidden="true" />
            </Link>
          </section>
        )
      )}
      <section
        className="mw-panel space-y-4"
        aria-label={label("checklistTitle")}
      >
        <div className="mw-panel-header">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2>{label("checklistTitle")}</h2>
              <span className="rounded-full bg-muted px-2.5 py-0.5 text-xs font-semibold">
                {checklistAllDone
                  ? label("checklistComplete")
                  : label("checklistProgress", {
                      done: checklistDoneCount,
                      total: checklistSteps.length,
                    })}
              </span>
            </div>
            <p>{label("checklistSubtitle")}</p>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-expanded={checklistExpanded}
            onClick={() => setChecklistExpanded(open => !open)}
          >
            {checklistExpanded
              ? label("checklistHide")
              : label("checklistShow")}
            {checklistExpanded ? (
              <ChevronUp aria-hidden="true" className="h-4 w-4" />
            ) : (
              <ChevronDown aria-hidden="true" className="h-4 w-4" />
            )}
          </Button>
        </div>
        <div
          className="h-2 w-full overflow-hidden rounded-full bg-muted"
          role="progressbar"
          aria-valuenow={checklistDoneCount}
          aria-valuemin={0}
          aria-valuemax={checklistSteps.length}
          aria-label={label("checklistTitle")}
        >
          <div
            className="h-full rounded-full bg-primary transition-all duration-300"
            style={{
              width: `${(checklistDoneCount / checklistSteps.length) * 100}%`,
            }}
          />
        </div>
        {checklistExpanded && (
          <div className="grid gap-2.5 sm:grid-cols-2">
            {checklistSteps.map(step => (
              <Link
                key={step.id}
                href={step.href}
                onClick={step.onClick}
                className="flex items-center justify-between gap-3 rounded-xl border bg-background/60 p-3.5 text-sm transition-colors hover:border-primary/40 hover:bg-muted/40"
              >
                <span className="flex items-center gap-2.5">
                  {step.done ? (
                    <CheckCircle2
                      aria-hidden="true"
                      className="h-5 w-5 shrink-0 text-emerald-600"
                    />
                  ) : (
                    <Circle
                      aria-hidden="true"
                      className="h-5 w-5 shrink-0 text-muted-foreground"
                    />
                  )}
                  <span className={step.done ? "font-medium" : "font-semibold"}>
                    {step.label}
                  </span>
                </span>
                <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <span>
                    {step.done
                      ? label("checklistDone")
                      : label("checklistPending")}
                  </span>
                  <Arrow aria-hidden="true" className="h-3.5 w-3.5" />
                </span>
              </Link>
            ))}
          </div>
        )}
      </section>
      <section className="mw-attention" aria-label={label("next")}>
        <div>
          <h2>{label("next")}</h2>
          <p>{label("nextHelp")}</p>
        </div>
        <div className="mw-task-links">
          {(
            [
              ["/merchant/conversations?needs_human=1", "human"],
              businessType === "services"
                ? (["/merchant/services", "servicesCatalog"] as const)
                : (["/merchant/products", "catalog"] as const),
              ["/merchant/campaigns", "campaigns"],
            ] as const
          ).map(([path, text]) => (
            <Link href={path} key={path}>
              {label(text)}
              <Arrow aria-hidden="true" />
            </Link>
          ))}
        </div>
      </section>
      <section className="mw-panel">
        <div className="mw-panel-header">
          <div>
            <h2>{label("brain")}</h2>
            <p>{label("brainHelp")}</p>
          </div>
        </div>
        <div className="mw-home-brain-links">
          {(
            [
              ["overview", "results", "resultsHelp"],
              ["sources", "files", "filesHelp"],
              ["knowledge&pane=conflicts", "gaps", "gapsHelp"],
              ["sales", "sales", "salesHelp"],
            ] as const
          ).map(([view, title, help]) => (
            <Link key={view} href={"/merchant/sari-brain?view=" + view}>
              <strong>{label(title)}</strong>
              <span>{label(help)}</span>
              <Arrow aria-hidden="true" />
            </Link>
          ))}
        </div>
      </section>
      <DashboardAnalytics
        merchantId={merchant.id}
        days={days}
        data={summary.data}
        loading={summary.isFetching}
        failed={summary.isError}
        onRetry={() => void summary.refetch()}
      />
      <div className="mw-home-grid">
        <section className="mw-panel space-y-4">
          <div className="mw-panel-header">
            <div>
              <h2>{label("assistant")}</h2>
              <p>{label("assistantHelp")}</p>
            </div>
            <Link href="/merchant/bot-settings" className="mw-link">
              {label("settings")}
            </Link>
          </div>
          <p role="status">
            {onboarding.isFetching
              ? label("checkingChannel")
              : !onboardingStatus
                ? label("unknownChannel")
                : channelReady
                  ? label("connected")
                  : label("notConnected")}
          </p>
          <AssistantScheduleStatus
            merchantId={merchant.id}
            data={response.data}
            loading={response.isFetching}
            failed={response.isError}
            onRefresh={() => void response.refetch()}
          />
          {count.isFetching ? (
            <p role="status">{label("loading")}</p>
          ) : count.isError || count.data === undefined ? (
            <PanelError retry={() => void count.refetch()} />
          ) : (
            <p>{label("conversationsCount", { count: integer(count.data) })}</p>
          )}
          <Button asChild>
            <Link href="/merchant/test-sari">{label("test")}</Link>
          </Button>
        </section>
        <section className="mw-panel">
          <div className="mw-panel-header">
            <div>
              <h2>{label("recent")}</h2>
              <p>{label("recentHelp")}</p>
            </div>
            <Link href="/merchant/conversations" className="mw-link">
              {label("allConversations")}
              <Arrow aria-hidden="true" />
            </Link>
          </div>
          {recent.isFetching ? (
            <p role="status">{label("loading")}</p>
          ) : recent.isError || !recent.data ? (
            <PanelError retry={() => void recent.refetch()} />
          ) : recent.data.length ? (
            <div className="mw-home-list">
              {recent.data.map(c => (
                <Link
                  key={c.id}
                  href={`/merchant/conversations?phone=${encodeURIComponent(c.customerPhone)}`}
                >
                  <div>
                    <p>{c.customerName || c.customerPhone}</p>
                    <small dir="ltr">{c.customerPhone}</small>
                  </div>
                  <span className="text-xs text-muted-foreground">
                    {label(
                      c.status === "active"
                        ? "active"
                        : c.status === "closed"
                          ? "closed"
                          : c.status === "archived"
                            ? "archived"
                            : "unknownStatus"
                    )}
                  </span>
                  <Arrow aria-hidden="true" className="h-4 w-4" />
                </Link>
              ))}
            </div>
          ) : (
            <div className="mw-empty-inline">
              <p>{label("noConversations")}</p>
              <Link className="mw-link" href="/merchant/whatsapp-instances">
                {label("connect")}
              </Link>
            </div>
          )}
        </section>
      </div>
      <section className="mw-panel">
        <div className="mw-panel-header">
          <div>
            <h2>{label("relationships")}</h2>
            <p>{label("relationshipsHelp")}</p>
          </div>
        </div>
        <div className="mw-home-list">
          <Link href="/merchant/campaigns">
            <div>
              <p>{label("yourCampaigns")}</p>
              <small>{label("campaignsScope")}</small>
            </div>
            <strong>
              {campaigns.isFetching
                ? label("loading")
                : campaignsReady
                  ? integer(campaignsReady.totalCampaigns)
                  : label("unavailable")}
            </strong>
          </Link>
          {showStoreReviews && (
            <Link href="/merchant/reviews">
              <div>
                <p>{label("reviews")}</p>
                <small>
                  {reviews.isFetching
                    ? label("loading")
                    : reviewsReady
                      ? reviewsReady.totalReviews
                        ? label("reviewsCount", {
                            count: integer(reviewsReady.totalReviews),
                          })
                        : label("noReviews")
                      : label("unavailable")}
                </small>
              </div>
              <strong>
                {reviews.isFetching ? label("loading") : reviewAverage}
              </strong>
            </Link>
          )}
        </div>
        {(campaigns.isError || (showStoreReviews && reviews.isError)) && (
          <PanelError
            retry={() => {
              void campaigns.refetch();
              if (showStoreReviews) void reviews.refetch();
            }}
          />
        )}
      </section>
      <details
        className="mw-panel"
        open={detailsOpen}
        onToggle={e => setDetailsOpen(e.currentTarget.open)}
      >
        <summary className="mw-detail-summary">{label("details")}</summary>
        {detailsOpen && <DashboardDetails merchantId={merchant.id} />}
      </details>
      <Dialog open={quickOpen} onOpenChange={setQuickOpen}>
        <DialogContent
          dir={i18n.dir()}
          closeLabel={label("close")}
          onCloseAutoFocus={e => {
            e.preventDefault();
            opener.current?.focus();
          }}
        >
          <DialogHeader>
            <DialogTitle>{label("quickTitle")}</DialogTitle>
            <DialogDescription>{label("quickHelp")}</DialogDescription>
          </DialogHeader>
          <div className="grid gap-3">
            {quickActions.map(([path, text]) => (
              <Button asChild variant="outline" key={path}>
                <Link href={path} onClick={() => setQuickOpen(false)}>
                  {label(text)}
                  <Arrow aria-hidden="true" />
                </Link>
              </Button>
            ))}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
function DashboardDetails({ merchantId }: { merchantId: number }) {
  const { label, i18n } = useLabels();
  const language = i18n.language.startsWith("ar") ? "ar" : "en";
  const [requestedLanguage, setRequestedLanguage] = useState<string | null>(
    null
  );
  const requested = requestedLanguage === language;
  const sync = trpc.dashboard.sources.useQuery(undefined, freshRead);
  // Generating suggestions may call a provider. Never start it merely by opening the dashboard.
  const insights = trpc.dashboard.getAiInsights.useQuery(
    { language },
    {
      enabled: false,
      retry: false,
      refetchOnWindowFocus: false,
    }
  );
  const generate = () => {
    setRequestedLanguage(language);
    void insights.refetch();
  };
  return (
    <div className="mt-5 space-y-5">
      <LearningEvidenceCard />
      <DashboardSources
        merchantId={merchantId}
        data={sync.data}
        loading={sync.isFetching}
        failed={sync.isError}
        onRefresh={() => void sync.refetch()}
      />
      <section className="space-y-3">
        <h2 className="font-semibold">{label("suggestions")}</h2>
        <p className="text-sm text-muted-foreground">
          {label("suggestionsHelp")}
        </p>
        <p className="text-xs text-muted-foreground">
          {label("suggestionsCache")}
        </p>
        <Button
          variant="outline"
          onClick={generate}
          disabled={insights.isFetching}
        >
          {label(insights.isFetching ? "generating" : "generate")}
        </Button>
        {requested &&
          (insights.isFetching ? (
            <p role="status">{label("generating")}</p>
          ) : insights.isError || !insights.data ? (
            <PanelError retry={generate} />
          ) : insights.data.length ? (
            <div className="mw-tools-grid">
              {insights.data.map((insight, index) => (
                <article className="rounded-lg border p-4" key={index}>
                  <h3 className="text-sm font-semibold">{insight.title}</h3>
                  <p className="my-3 text-xs leading-6 text-muted-foreground">
                    {insight.body}
                  </p>
                  {insight.action?.href?.startsWith("/merchant/") &&
                    !/[\\\s]/.test(insight.action.href) && (
                      <Link className="mw-link" href={insight.action.href}>
                        {insight.action.label || label("more")}
                      </Link>
                    )}
                </article>
              ))}
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">
              {label("noSuggestions")}
            </p>
          ))}
      </section>
    </div>
  );
}
