import { useTranslation } from "react-i18next";
import { trpc } from "@/lib/trpc";
import { Button } from "@/components/ui/button";

export function MarketBrief({ merchantId }: { merchantId: number }) {
  const { t } = useTranslation();
  const brief = trpc.sariBrain.latestMarketBrief.useQuery();
  const settings = trpc.sariBrain.getSalesSector.useQuery();
  const action = trpc.sariBrain.decideMarketBrief.useMutation({
    onSuccess: () => {
      void brief.refetch();
    },
  });
  if (!brief.data && !brief.isError) return null;
  const row = brief.data?.merchantId === merchantId ? brief.data : null;
  if (!row && !brief.isError) return null;
  return (
    <section className="min-w-0 space-y-3 rounded-xl border p-4">
      <h3 className="font-semibold">
        {t("merchantUx.salesSector.briefTitle")}
      </h3>
      {brief.isError || action.isError ? (
        <p role="alert">{t("merchantUx.salesSector.briefError")}</p>
      ) : null}
      {row && (
        <>
          <time dateTime={row.day}>{row.day}</time>
          {row.state === "ready" ? (
            <>
              <p>{row.recommendation}</p>
              {row.decision === "approved" &&
                settings.data?.merchantId === merchantId &&
                (row.campaignId && settings.data.canReadCampaignReports ? (
                  <a
                    className="inline-block underline"
                    href={`/merchant/campaigns/${row.campaignId}/report`}
                  >
                    {t("merchantUx.salesSector.briefReport")}
                  </a>
                ) : !row.campaignId && settings.data.canManageCampaigns ? (
                  <a
                    className="inline-block underline"
                    href={`/merchant/campaigns/new?marketBrief=${row.id}&title=${encodeURIComponent(t("merchantUx.salesSector.briefTitle") + " " + row.day)}`}
                  >
                    {t("merchantUx.salesSector.briefDraft")}
                  </a>
                ) : null)}
              <ul className="space-y-2">
                {row.findings.map((f, i) => (
                  <li key={i}>
                    {f.statement}{" "}
                    {f.sources
                      .filter(s => /^https:\/\//i.test(s.url))
                      .map(s => (
                        <a
                          className="me-2 underline"
                          key={s.url}
                          href={s.url}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          {s.title}
                        </a>
                      ))}
                  </li>
                ))}
              </ul>
              {row.decision === "proposed" && settings.data?.canManage ? (
                <div className="flex gap-2">
                  <Button
                    disabled={action.isPending}
                    onClick={() =>
                      action.mutate({
                        id: row.id,
                        decision: "approved",
                        revision: row.revision,
                      })
                    }
                  >
                    {t("merchantUx.salesSector.briefApprove")}
                  </Button>
                  <Button
                    variant="outline"
                    disabled={action.isPending}
                    onClick={() =>
                      action.mutate({
                        id: row.id,
                        decision: "dismissed",
                        revision: row.revision,
                      })
                    }
                  >
                    {t("merchantUx.salesSector.briefDismiss")}
                  </Button>
                </div>
              ) : (
                <p>
                  {row.decision === "approved"
                    ? t("merchantUx.salesSector.briefApproved")
                    : row.decision === "dismissed"
                      ? t("merchantUx.salesSector.briefDismissed")
                      : t("merchantUx.salesSector.briefPending")}
                </p>
              )}
            </>
          ) : (
            <p role="status">
              {row.state === "researching"
                ? t("merchantUx.salesSector.briefResearching")
                : t("merchantUx.salesSector.briefNoEvidence")}
            </p>
          )}
        </>
      )}
    </section>
  );
}
