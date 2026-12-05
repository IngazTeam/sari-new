/** Deployment-owned settings. Never expose the credential in capability or readiness output. */
export function geminiSalesReview() {
  if (process.env.SARI_GEMINI_SALES_REVIEW !== 'true') return null;
  const configured = process.env.GEMINI_REVIEW_MODEL?.trim() || '';
  const model = /^gemini-[a-zA-Z0-9._-]{1,115}$/.test(configured) ? configured : '';
  return { model, hasKey: Boolean(process.env.GEMINI_API_KEY?.trim()) };
}
