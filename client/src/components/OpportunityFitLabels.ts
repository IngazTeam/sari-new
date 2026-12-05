import type { TFunction } from "i18next";
import type { FitCriterion } from "@shared/opportunity-qualification";

export function opportunityFitLabels(
  t: TFunction
): Record<FitCriterion, string> {
  return {
    budget: t("merchantUx.salesSector.fitBudget"),
    compatibility: t("merchantUx.salesSector.fitCompatibility"),
    destination: t("merchantUx.salesSector.fitDestination"),
    timing: t("merchantUx.salesSector.fitTiming"),
    rights: t("merchantUx.salesSector.fitRights"),
  };
}
