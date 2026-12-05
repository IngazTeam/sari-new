import React, { useState } from "react";
import { useTranslation } from "react-i18next";
import { trpc } from "@/lib/trpc";
import { opportunityFitLabels } from "../OpportunityFitLabels";
import {
  fitReviewSchema,
  type FitReview,
} from "@shared/opportunity-qualification";

export function QualificationHistory({
  profileId,
  merchantId,
}: {
  profileId: number;
  merchantId: number;
}) {
  const { t, i18n } = useTranslation();
  const query = trpc.sariBrain.leadQualificationHistory.useQuery(
    { profileId },
    { retry: false }
  );
  const [editing, setEditing] = useState<number | null>(null);
  const [name, setName] = useState(""),
    [level, setLevel] = useState("");
  const [fitReview, setFitReview] = useState<FitReview>([]);
  const fitLabels = opportunityFitLabels(t);
  const statusLabels = {
    met: t("merchantUx.salesSector.fitMet"),
    unmet: t("merchantUx.salesSector.fitUnmet"),
    unknown: t("merchantUx.salesSector.fitUnknown"),
  };
  const save = trpc.sariBrain.reviewLeadOpportunity.useMutation({
    onSuccess: () => {
      setEditing(null);
      void query.refetch();
    },
  });
  const history =
    query.data?.merchantId === merchantId && query.data.profileId === profileId
      ? query.data.history
      : undefined;
  if (query.isError)
    return <p role="alert">{t("merchantUx.salesSector.qualificationError")}</p>;
  if (!history)
    return (
      <p role="status">{t("merchantUx.salesSector.qualificationLoading")}</p>
    );
  return (
    <>
      {!history.length && (
        <p>{t("merchantUx.salesSector.qualificationEmpty")}</p>
      )}
      <ol className="space-y-2">
        {history.map(entry => (
          <li key={entry.score.sourceMessageId}>
            <time dateTime={entry.recordedAt}>
              {new Date(entry.recordedAt).toLocaleDateString(i18n.language)}
            </time>
            <span>
              {" "}
              ·{" "}
              {Date.parse(entry.expiresAt) <= Date.now()
                ? t("merchantUx.salesSector.fitExpired", {
                    date: new Date(entry.expiresAt).toLocaleDateString(
                      i18n.language
                    ),
                  })
                : t("merchantUx.salesSector.fitExpires", {
                    date: new Date(entry.expiresAt).toLocaleDateString(
                      i18n.language
                    ),
                  })}
            </span>
            <span>
              {" "}
              ·{" "}
              {entry.score.state === "paused"
                ? t("merchantUx.salesSector.qualificationPaused")
                : entry.score.readiness === null
                  ? t("merchantUx.salesSector.qualificationUnknown")
                  : t("merchantUx.salesSector.qualificationReadiness", {
                      score: entry.score.readiness,
                    })}
            </span>
            {entry.score.interests.map(interest => (
              <div key={interest.need}>
                {interest.need} ({interest.level}/3)
              </div>
            ))}
            {entry.score.productFit?.map(product => {
              const criteria = product.criteria.map(criterion => {
                const override = entry.review?.fitReview.find(
                  r =>
                    r.productId === product.productId &&
                    r.kind === criterion.kind
                );
                return {
                  ...criterion,
                  status: override?.status ?? criterion.status,
                  note: override?.note,
                };
              });
              const price = product.priceEvidence;
              const money =
                price &&
                new Intl.NumberFormat(i18n.language, {
                  style: "currency",
                  currency: price.currency,
                });
              return (
                <div key={product.productId} className="mt-2">
                  <p>
                    {t("merchantUx.salesSector.fitSummary", {
                      product: product.name,
                      met: criteria.filter(c => c.status === "met").length,
                      total: criteria.length,
                    })}
                  </p>
                  {price && money && (
                    <p>
                      {t("merchantUx.salesSector.fitPrice", {
                        unit: money.format(price.unitMinor / 100),
                        limit: money.format(price.ceilingMinor / 100),
                      })}
                    </p>
                  )}
                  <ul>
                    {criteria.map(c => (
                      <li key={c.kind}>
                        {fitLabels[c.kind]} · {statusLabels[c.status]}
                        {c.note && <q className="ms-2">{c.note}</q>}
                      </li>
                    ))}
                  </ul>
                </div>
              );
            })}
            {entry.evidence.map((excerpt, index) => (
              <q className="block" key={index}>
                {excerpt}
              </q>
            ))}
            {entry.productIds.length > 0 && (
              <p>
                {t("merchantUx.salesSector.opportunityProducts", {
                  ids: entry.productIds.join(", "),
                })}
              </p>
            )}
            {entry.review && (
              <p>
                {entry.review.name} ·{" "}
                {entry.review.readiness === null
                  ? t("merchantUx.salesSector.qualificationUnknown")
                  : t("merchantUx.salesSector.qualificationReadiness", {
                      score: entry.review.readiness,
                    })}
              </p>
            )}
            {query.data?.canReview &&
              (editing === entry.score.sourceMessageId ? (
                <form
                  className="space-y-2"
                  onSubmit={event => {
                    event.preventDefault();
                    save.mutate({
                      profileId,
                      conversationId: entry.conversationId,
                      sourceMessageId: entry.score.sourceMessageId,
                      opportunityName: name.trim(),
                      readiness: level
                        ? (Number(level) as 25 | 50 | 75 | 100)
                        : null,
                      fitReview,
                      expectedRevision: entry.review?.revision ?? 0,
                    });
                  }}
                >
                  <label className="block">
                    {t("merchantUx.salesSector.opportunityName")}
                    <input
                      required
                      maxLength={100}
                      value={name}
                      onChange={e => setName(e.target.value)}
                    />
                  </label>
                  <label className="block">
                    {t("merchantUx.salesSector.opportunityStage")}
                    <select
                      value={level}
                      onChange={e => setLevel(e.target.value)}
                    >
                      <option value="">
                        {t("merchantUx.salesSector.qualificationUnknown")}
                      </option>
                      {[25, 50, 75, 100].map(n => (
                        <option key={n} value={n}>
                          {n}
                        </option>
                      ))}
                    </select>
                  </label>
                  {entry.score.productFit?.map(product =>
                    product.criteria.map(({ kind }) => {
                      if (kind === "budget") return null;
                      const matches = (row: FitReview[number]) =>
                        row.productId === product.productId &&
                        row.kind === kind;
                      const item = fitReview.find(matches);
                      return (
                        <fieldset key={product.productId + "-" + kind}>
                          <legend>
                            {product.name} · {fitLabels[kind]}
                          </legend>
                          <select
                            aria-label={fitLabels[kind]}
                            value={item?.status ?? "unknown"}
                            onChange={e => {
                              const status = e.target.value;
                              setFitReview(rows => {
                                const others = rows.filter(
                                  row => !matches(row)
                                );
                                return status === "met" || status === "unmet"
                                  ? [
                                      ...others,
                                      {
                                        productId: product.productId,
                                        kind,
                                        status,
                                        note: item?.note ?? "",
                                      },
                                    ]
                                  : others;
                              });
                            }}
                          >
                            {(["unknown", "met", "unmet"] as const).map(
                              value => (
                                <option key={value} value={value}>
                                  {statusLabels[value]}
                                </option>
                              )
                            )}
                          </select>
                          {item && (
                            <label className="block">
                              {t("merchantUx.salesSector.fitEvidence")}
                              <input
                                required
                                maxLength={240}
                                value={item.note}
                                onChange={e => {
                                  const note = e.target.value;
                                  setFitReview(rows =>
                                    rows.map(r =>
                                      matches(r) ? { ...r, note } : r
                                    )
                                  );
                                }}
                              />
                            </label>
                          )}
                        </fieldset>
                      );
                    })
                  )}
                  <button
                    type="submit"
                    disabled={
                      !name.trim() ||
                      !fitReviewSchema.safeParse(fitReview).success ||
                      save.isPending
                    }
                  >
                    {t("merchantUx.salesSector.save")}
                  </button>
                  {save.isError && (
                    <p role="alert">
                      {t("merchantUx.salesSector.qualificationError")}
                    </p>
                  )}
                </form>
              ) : (
                <button
                  type="button"
                  className="underline"
                  onClick={() => {
                    setEditing(entry.score.sourceMessageId);
                    setName(entry.review?.name ?? "");
                    setLevel(
                      String(
                        (entry.review
                          ? entry.review.readiness
                          : entry.score.readiness) ?? ""
                      )
                    );
                    setFitReview(entry.review?.fitReview ?? []);
                    save.reset();
                  }}
                >
                  {t("merchantUx.salesSector.opportunityReview")}
                </button>
              ))}
          </li>
        ))}
      </ol>
      {Boolean(query.data?.gifts.length) && (
        <div className="space-y-1">
          {query.data!.gifts.map(g => (
            <p key={g.id}>
              {t("merchantUx.salesSector.eligibleGift", {
                name: i18n.language?.startsWith("ar") ? g.nameAr : g.name,
                points: g.points,
              })}
            </p>
          ))}
          <a className="underline" href="/merchant/loyalty/rewards">
            {t("merchantUx.salesSector.reviewGifts")}
          </a>
        </div>
      )}
    </>
  );
}
