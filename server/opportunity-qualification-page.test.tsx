// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import ar from "../client/src/locales/merchant-ux.ar";
import en from "../client/src/locales/merchant-ux.en";
import { QualificationHistory } from "../client/src/components/merchant/QualificationHistory";

const view = vi.hoisted(() => ({
  language: "en",
  canReview: true,
  merchant: 4,
  save: vi.fn(),
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    i18n: { language: view.language },
    t: (key: string, values: Record<string, unknown> = {}) => {
      const copy = view.language === "ar" ? ar.salesSector : en.salesSector;
      const template = copy[key.split(".").at(-1) as keyof typeof copy];
      return template.replace(/{{(\w+)}}/g, (_, k) => String(values[k]));
    },
  }),
}));
vi.mock("@/lib/trpc", () => ({
  trpc: {
    sariBrain: {
      leadQualificationHistory: {
        useQuery: () => ({
          data: {
            merchantId: view.merchant,
            profileId: 5,
            canReview: view.canReview,
            gifts: [],
            history: [
              {
                recordedAt: "2020-01-01",
                expiresAt: "2020-01-31",
                conversationId: 8,
                score: {
                  readiness: 75,
                  state: "active",
                  interests: [],
                  sourceMessageId: 9,
                  productFit: [
                    {
                      productId: 7,
                      name: "Track 7",
                      priceEvidence: {
                        currency: "SAR",
                        unitMinor: 27500,
                        ceilingMinor: 30000,
                      },
                      criteria: [
                        { kind: "budget", status: "met" },
                        { kind: "rights", status: "unknown" },
                        { kind: "timing", status: "unknown" },
                      ],
                    },
                  ],
                },
                evidence: [],
                productIds: [7],
                review: {
                  name: "Radio",
                  revision: 3,
                  readiness: 75,
                  fitReview: [
                    {
                      productId: 7,
                      kind: "rights",
                      status: "unmet",
                      note: "Radio excluded",
                    },
                  ],
                },
              },
            ],
          },
        }),
      },
      reviewLeadOpportunity: {
        useMutation: () => ({ mutate: view.save, reset: () => {} }),
      },
    },
  },
}));

let root: Root, container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  root = createRoot(container);
  view.canReview = true;
  view.merchant = 4;
  view.save.mockReset();
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});
const render = () =>
  act(() => root.render(<QualificationHistory merchantId={4} profileId={5} />));
it.each(["ar", "en"])(
  "renders dated, criterion-specific evidence and saves a scoped review (%s)",
  async language => {
    view.language = language;
    await render();
    const copy = language === "ar" ? ar.salesSector : en.salesSector;
    expect(container.textContent).toContain(copy.fitExpired.split("{{")[0]);
    expect(container.textContent).toContain(
      copy.fitSummary
        .replace("{{product}}", "Track 7")
        .replace("{{met}}", "1")
        .replace("{{total}}", "3")
    );
    expect(container.textContent).toContain(copy.fitUnmet);
    expect(container.textContent).toContain(copy.fitUnknown);
    expect(container.textContent).toContain("Radio excluded");
    await act(() => container.querySelector("button")!.click());
    const rights = Array.from(container.querySelectorAll("select")).find(
      el => el.getAttribute("aria-label") === copy.fitRights
    )!;
    await act(() => {
      rights.value = "unknown";
      rights.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(() => {
      container
        .querySelector("form")!
        .dispatchEvent(
          new Event("submit", { bubbles: true, cancelable: true })
        );
    });
    expect(view.save).toHaveBeenCalledWith({
      profileId: 5,
      conversationId: 8,
      sourceMessageId: 9,
      opportunityName: "Radio",
      readiness: 75,
      expectedRevision: 3,
      fitReview: [],
    });
  }
);
it("shows only the owning store and hides editing without review permission", async () => {
  view.language = "en";
  view.canReview = false;
  await render();
  expect(container.textContent).toContain("Track 7");
  expect(container.querySelector("button")).toBeNull();
  view.merchant = 6;
  await render();
  expect(container.textContent).not.toContain("Track 7");
});
