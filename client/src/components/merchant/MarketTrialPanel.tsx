import { useState } from "react";
import { useTranslation } from "react-i18next";
import { trpc } from "@/lib/trpc";

export function MarketTrialPanel({
  actorId,
  campaignId,
  merchantId,
  canManage,
}: {
  actorId: number;
  campaignId: number;
  merchantId: number;
  canManage: boolean;
}) {
  const { t, i18n } = useTranslation();
  const query = trpc.campaigns.marketTrial.useQuery(
    { campaignId },
    { retry: false }
  );
  const [arm, setArm] = useState<"offer" | "control">("offer");
  const [currency, setCurrency] = useState(""),
    [amount, setAmount] = useState(""),
    [reference, setReference] = useState("");
  const save = trpc.campaigns.marketTrialCost.useMutation({
    retry: false,
    onSuccess: () => {
      setAmount("");
      setReference("");
      void query.refetch();
    },
  });
  if (query.isError)
    return <p role="alert">{t("merchantUx.salesSector.trialError")}</p>;
  if (query.isLoading)
    return (
      <p role="status">{t("merchantUx.salesSector.qualificationLoading")}</p>
    );
  const data = query.data;
  if (
    !data ||
    data.actorId !== actorId ||
    data.campaignId !== campaignId ||
    data.merchantId !== merchantId
  )
    return <p>{t("merchantUx.salesSector.trialAwaiting")}</p>;
  const number = (n: number) =>
    n.toLocaleString(i18n.language, { maximumFractionDigits: 2 });
  return (
    <section className="cw-list space-y-3">
      <h2>{t("merchantUx.salesSector.trialTitle")}</h2>
      <p>
        {t("merchantUx.salesSector.trialScope", {
          date: new Date(data.endsAt).toLocaleDateString(i18n.language),
        })}
      </p>
      {data.groups.map(g => (
        <div key={g.arm}>
          <h3>
            {g.arm === "offer"
              ? t("merchantUx.salesSector.trialOffer")
              : t("merchantUx.salesSector.trialControl")}
          </h3>
          <p>
            {t("merchantUx.salesSector.trialCounts", {
              buyers: number(g.buyers),
              assigned: number(g.assigned),
              scored: number(g.scored),
            })}
          </p>
          {g.amounts.map(a => (
            <p key={a.currency}>
              {t("merchantUx.salesSector.trialMoney", {
                currency: a.currency,
                revenue: number(a.netMinor),
                margin:
                  a.marginMinor === null
                    ? t("merchantUx.salesSector.trialUnknown")
                    : number(a.marginMinor),
              })}
            </p>
          ))}
        </div>
      ))}
      {data.observedDifferencePp !== null && (
        <p>
          {t("merchantUx.salesSector.trialDifference", {
            value: number(data.observedDifferencePp),
          })}
        </p>
      )}
      {data.marginDifferences.map(d => (
        <p key={d.currency}>
          {t("merchantUx.salesSector.trialMarginDifference", {
            value: number(d.minorPerAssigned),
            currency: d.currency,
          })}
        </p>
      ))}
      {data.unresolved && (
        <p>{t("merchantUx.salesSector.trialRefundPending")}</p>
      )}
      {canManage && data.closed && (
        <form
          className="space-y-2"
          onSubmit={e => {
            e.preventDefault();
            save.mutate({
              campaignId,
              arm,
              currency,
              costsMinor: Number(amount),
              evidence: reference.trim(),
            });
          }}
        >
          <details>
            <summary>{t("merchantUx.salesSector.trialRecordCosts")}</summary>
            <p>{t("merchantUx.salesSector.trialCostsHelp")}</p>
            <label className="block">
              {t("merchantUx.salesSector.trialGroup")}{" "}
              <select
                value={arm}
                onChange={e =>
                  setArm(e.target.value === "offer" ? "offer" : "control")
                }
              >
                <option value="offer">
                  {t("merchantUx.salesSector.trialOffer")}
                </option>
                <option value="control">
                  {t("merchantUx.salesSector.trialControl")}
                </option>
              </select>
            </label>
            <label className="block">
              {t("merchantUx.salesSector.trialCurrency")}{" "}
              <input
                required
                pattern="[A-Z]{3}"
                maxLength={3}
                value={currency}
                onChange={e => setCurrency(e.target.value.toUpperCase())}
              />
            </label>
            <label className="block">
              {t("merchantUx.salesSector.trialCosts")}{" "}
              <input
                required
                type="number"
                min={0}
                step={1}
                max={Number.MAX_SAFE_INTEGER}
                value={amount}
                onChange={e => setAmount(e.target.value)}
              />
            </label>
            <label className="block">
              {t("merchantUx.salesSector.trialEvidence")}{" "}
              <input
                required
                maxLength={255}
                value={reference}
                onChange={e => setReference(e.target.value)}
              />
            </label>
            <button
              type="submit"
              disabled={!reference.trim() || save.isPending}
            >
              {t("merchantUx.salesSector.save")}
            </button>
            {save.isError && (
              <p role="alert">{t("merchantUx.salesSector.trialError")}</p>
            )}
          </details>
        </form>
      )}
    </section>
  );
}
