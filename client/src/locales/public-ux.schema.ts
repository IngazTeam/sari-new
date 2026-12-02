export const pricingCopyKeys = [
  'heroTitle', 'heroDescription', 'loading', 'errorTitle', 'errorDescription',
  'retry', 'retrying', 'contactSales', 'emptyTitle', 'emptyDescription',
  'billingMonthly', 'billingYearly', 'yearlySavingsBadge',
  'monthly', 'yearly', 'recommendedBadge',
  'customerLimit', 'customerUnlimited', 'conversationLimit', 'conversationUnlimited',
  'whatsappLimit', 'whatsappUnlimited', 'voiceLimit', 'voiceUnlimited',
  'choosePlan', 'startFreeTrial', 'trialNoCardHint', 'directSubscribe',
  'roiBadge', 'roiTitle', 'roiDescription', 'roiHighlight1', 'roiHighlight2', 'roiHighlight3',
  'vatNotice',
  'faqTitle', 'faqSubtitle', 'faqTrialQuestion', 'faqTrialAnswer',
  'faqSourceQuestion', 'faqSourceAnswer', 'faqCancelQuestion', 'faqCancelAnswer',
  'faqTaxQuestion', 'faqTaxAnswer', 'ctaTitle', 'ctaDescription', 'ctaButton',
] as const;

export const supportCopyKeys = [
  'heroTitle', 'heroDescription', 'statusTitle', 'statusDescription',
  'statusChecking', 'statusOperational', 'statusDegraded', 'statusUnknown',
  'statusCheckedAt', 'statusRetry', 'channelsTitle', 'channelsDescription',
  'emailTitle', 'emailDescription', 'emailAction', 'helpTitle',
  'helpDescription', 'helpAction', 'hoursTitle', 'hoursDescription',
  'slaNotice', 'formTitle', 'formDescription', 'nameLabel', 'namePlaceholder',
  'emailLabel', 'emailPlaceholder', 'subjectLabel', 'subjectPlaceholder',
  'messageLabel', 'messagePlaceholder', 'privacyNotice', 'privacyLink',
  'submit', 'submitting', 'successTitle', 'successDescription', 'referenceLabel',
  'errorTitle', 'errorDescription', 'rateLimitError', 'emailFallback',
  'resourcesTitle', 'resourcesDescription', 'pricingTitle', 'pricingDescription',
  'pricingAction', 'faqTitle', 'faqDescription', 'faqStartQuestion',
  'faqStartAnswer', 'faqResponseQuestion', 'faqResponseAnswer',
  'faqWhatsappQuestion', 'faqWhatsappAnswer', 'faqSecurityQuestion',
  'faqSecurityAnswer',
] as const;

export const navigationCopyKeys = [
  'languageLabel', 'switchLanguage', 'menuOpen', 'menuClose',
  'mobileMenu', 'industries',
] as const;

export const notFoundCopyKeys = [
  'pageTitle', 'metaDescription', 'title', 'description', 'home', 'support',
] as const;

type CopySection<Keys extends readonly string[]> = Record<Keys[number], string>;

export type PublicUxCopy = {
  pricing: CopySection<typeof pricingCopyKeys>;
  support: CopySection<typeof supportCopyKeys>;
  navigation: CopySection<typeof navigationCopyKeys>;
  notFound: CopySection<typeof notFoundCopyKeys>;
};

export function flattenPublicUxKeys(copy: PublicUxCopy): string[] {
  return Object.entries(copy).flatMap(([section, values]) =>
    Object.keys(values).map((key) => `${section}.${key}`),
  ).sort();
}
