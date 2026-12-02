import { useState } from 'react';
import Navbar from '@/components/Navbar';
import { SeoHead, useSeoConfig } from '@/components/SeoHead';
import Footer from '@/components/Footer';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Link } from 'wouter';
import {
  CheckCircle2,
  ArrowRight,
  Loader2,
  Sparkles,
  ShieldCheck,
  Clock,
  TrendingUp,
} from 'lucide-react';
import { trpc } from '@/lib/trpc';
import { useTranslation } from 'react-i18next';
import { QueryStateCard } from '@/components/QueryStateCard';

export default function Pricing() {
  const { t, i18n } = useTranslation();
  const [billingCycle, setBillingCycle] = useState<'monthly' | 'yearly'>('monthly');
  // Fetch plans from database
  const { data: plans, isLoading, isFetching, error, refetch } = trpc.subscriptionPlans.listPlans.useQuery();
  const isArabic = (i18n.resolvedLanguage ?? i18n.language ?? '').startsWith('ar');
  const unlimitedThreshold = 100000;
  const parsePositiveNumber = (val: unknown): number | null => {
    const parsed = Number.parseFloat(String(val ?? ''));
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  };
  const hasYearlyPlans = Boolean(plans?.some(plan => parsePositiveNumber(plan.yearlyPrice) !== null));
  const maxYearlySavingsPercent = (plans ?? []).reduce((best, plan) => {
    const monthly = parsePositiveNumber(plan.monthlyPrice);
    const yearly = parsePositiveNumber(plan.yearlyPrice);
    if (!monthly || !yearly) return best;
    const pct = Math.round((1 - yearly / (monthly * 12)) * 100);
    return pct > best && pct < 100 ? pct : best;
  }, 0);
  const activeCycle = hasYearlyPlans ? billingCycle : 'monthly';

  const faqs = [
    {
      question: t('publicUx.pricing.faqTrialQuestion'),
      answer: t('publicUx.pricing.faqTrialAnswer'),
    },
    {
      question: t('publicUx.pricing.faqSourceQuestion'),
      answer: t('publicUx.pricing.faqSourceAnswer'),
    },
    {
      question: t('publicUx.pricing.faqCancelQuestion'),
      answer: t('publicUx.pricing.faqCancelAnswer'),
    },
    {
      question: t('publicUx.pricing.faqTaxQuestion'),
      answer: t('publicUx.pricing.faqTaxAnswer'),
    },
  ];

  // Parse features from JSON string
  const parseFeatures = (featuresStr: string | null): string[] => {
    if (!featuresStr) return [];
    try {
      const parsed = JSON.parse(featuresStr);
      return Array.isArray(parsed)
        ? parsed
            .filter((feature): feature is string => typeof feature === 'string')
            .map((feature) => feature.trim())
            .filter(Boolean)
            .slice(0, 50)
        : [];
    } catch {
      return [];
    }
  };

  return (
    <div className="min-h-screen flex flex-col">
      <SeoHead {...useSeoConfig('pricing')} />
      <Navbar />

      {/* Hero Section */}
      <section className="relative overflow-hidden bg-gradient-to-b from-blue-50 to-white dark:from-gray-900 dark:to-background">
        <div className="absolute inset-0 bg-grid-slate-100 [mask-image:linear-gradient(0deg,white,rgba(255,255,255,0.6))] dark:bg-grid-slate-700/25" />
        <div className="container relative py-20 md:py-32">
          <div className="text-center max-w-3xl mx-auto space-y-6">
            <h1 className="text-4xl md:text-6xl font-bold">
              <span className="text-primary">{t('publicUx.pricing.heroTitle')}</span>
            </h1>
            <p className="text-xl text-muted-foreground">
              {t('publicUx.pricing.heroDescription')}
            </p>
          </div>
        </div>
      </section>

      {/* Pricing Cards */}
      <section className="py-20">
        <div className="container">
          {/* Loading State */}
          {isLoading && (
            <div className="flex justify-center items-center py-20" role="status" aria-live="polite">
              <Loader2 className="w-8 h-8 animate-spin text-primary" aria-hidden="true" />
              <span className="ms-3 text-lg text-muted-foreground">{t('publicUx.pricing.loading')}</span>
            </div>
          )}

          {/* Error State */}
          {error && (
            <QueryStateCard
              kind="error"
              title={t('publicUx.pricing.errorTitle')}
              description={t('publicUx.pricing.errorDescription')}
              retryLabel={isFetching ? t('publicUx.pricing.retrying') : t('publicUx.pricing.retry')}
              onRetry={() => void refetch()}
              action={(
                <Button asChild variant="outline">
                  <Link href="/company/contact">{t('publicUx.pricing.contactSales')}</Link>
                </Button>
              )}
            />
          )}

          {/* Plans Grid */}
          {!isLoading && !error && plans && plans.length > 0 && (
            <>
              {/* Monthly / Yearly Billing Toggle */}
              {hasYearlyPlans && (
                <div className="flex flex-col items-center gap-3 mb-12">
                  <div
                    className="inline-flex items-center rounded-full border bg-muted/60 p-1 gap-1"
                    role="group"
                    aria-label={t('publicUx.pricing.heroTitle')}
                  >
                    <button
                      type="button"
                      aria-pressed={activeCycle === 'monthly'}
                      onClick={() => setBillingCycle('monthly')}
                      className={`rounded-full px-5 py-2 text-sm font-medium transition-all ${
                        activeCycle === 'monthly'
                          ? 'bg-background text-foreground shadow-sm'
                          : 'text-muted-foreground hover:text-foreground'
                      }`}
                    >
                      {t('publicUx.pricing.billingMonthly')}
                    </button>
                    <button
                      type="button"
                      aria-pressed={activeCycle === 'yearly'}
                      onClick={() => setBillingCycle('yearly')}
                      className={`inline-flex items-center gap-2 rounded-full px-5 py-2 text-sm font-medium transition-all ${
                        activeCycle === 'yearly'
                          ? 'bg-background text-foreground shadow-sm'
                          : 'text-muted-foreground hover:text-foreground'
                      }`}
                    >
                      <span>{t('publicUx.pricing.billingYearly')}</span>
                      {maxYearlySavingsPercent > 0 && (
                        <Badge variant="secondary" className="text-xs font-semibold">
                          {t('publicUx.pricing.yearlySavingsBadge', { percent: maxYearlySavingsPercent })}
                        </Badge>
                      )}
                    </button>
                  </div>
                </div>
              )}

              <div className="grid md:grid-cols-3 gap-8 items-stretch">
                {plans.map((plan, index) => {
                  const features = parseFeatures(plan.features);
                  const planName = isArabic ? plan.name : (plan.nameEn || plan.name);
                  const planDescription = isArabic
                    ? plan.description
                    : (plan.descriptionEn || plan.description);
                  const isRecommended =
                    Boolean((plan as { isPopular?: boolean }).isPopular) ||
                    (plans.length >= 3 && index === 1);
                  const hasValidYearly = parsePositiveNumber(plan.yearlyPrice) !== null;
                  const effectiveCycle = activeCycle === 'yearly' && hasValidYearly ? 'yearly' : 'monthly';
                  const isUnlimitedCustomers =
                    plan.maxCustomers < 0 || plan.maxCustomers >= unlimitedThreshold;
                  const isUnlimitedConversations =
                    plan.conversationLimit < 0 || plan.conversationLimit >= unlimitedThreshold;
                  const isUnlimitedWhatsApp =
                    plan.maxWhatsAppNumbers < 0 || plan.maxWhatsAppNumbers >= unlimitedThreshold;
                  const isUnlimitedVoice =
                    plan.voiceMessageLimit < 0 || plan.voiceMessageLimit >= unlimitedThreshold;

                  return (
                    <Card
                      key={plan.id}
                      className={`relative flex flex-col transition-all ${
                        isRecommended
                          ? 'border-2 border-primary ring-2 ring-primary/15 shadow-lg md:-translate-y-1'
                          : 'border-2 border-border hover:border-primary/30 dark:hover:border-blue-800'
                      }`}
                    >
                      {isRecommended && (
                        <div className="absolute -top-3.5 inset-x-0 flex justify-center">
                          <Badge className="px-3 py-1 text-xs font-semibold shadow-sm gap-1">
                            <Sparkles className="w-3.5 h-3.5" aria-hidden="true" />
                            {t('publicUx.pricing.recommendedBadge')}
                          </Badge>
                        </div>
                      )}

                      <CardHeader className="text-center space-y-4 pt-8">
                        <div>
                          <h3 className="text-2xl font-bold">{planName}</h3>
                        </div>
                        <div>
                          <div className="flex items-baseline justify-center gap-2">
                            <span className="text-5xl font-bold">
                              {effectiveCycle === 'monthly' ? (
                                <>{plan.monthlyPrice}</>
                              ) : (
                                <>{plan.yearlyPrice}</>
                              )}
                            </span>
                            <span className="text-muted-foreground">{plan.currency}</span>
                          </div>
                          <p className="text-sm text-muted-foreground mt-1">
                            {effectiveCycle === 'monthly'
                              ? t('publicUx.pricing.monthly')
                              : t('publicUx.pricing.yearly')}
                          </p>
                        </div>
                        {planDescription && (
                          <p className="text-sm text-muted-foreground">{planDescription}</p>
                        )}
                      </CardHeader>

                      <CardContent className="flex-1 flex flex-col justify-between space-y-6">
                        <ul className="space-y-3">
                          <li className="flex items-start gap-2">
                            <CheckCircle2 className="w-5 h-5 text-green-600 flex-shrink-0 mt-0.5" aria-hidden="true" />
                            <span className="text-sm">
                              {isUnlimitedCustomers
                                ? t('publicUx.pricing.customerUnlimited')
                                : t('publicUx.pricing.customerLimit', { count: plan.maxCustomers })}
                            </span>
                          </li>
                          <li className="flex items-start gap-2">
                            <CheckCircle2 className="w-5 h-5 text-green-600 flex-shrink-0 mt-0.5" aria-hidden="true" />
                            <span className="text-sm">
                              {isUnlimitedConversations
                                ? t('publicUx.pricing.conversationUnlimited')
                                : t('publicUx.pricing.conversationLimit', { count: plan.conversationLimit })}
                            </span>
                          </li>
                          <li className="flex items-start gap-2">
                            <CheckCircle2 className="w-5 h-5 text-green-600 flex-shrink-0 mt-0.5" aria-hidden="true" />
                            <span className="text-sm">
                              {isUnlimitedWhatsApp
                                ? t('publicUx.pricing.whatsappUnlimited')
                                : t('publicUx.pricing.whatsappLimit', { count: plan.maxWhatsAppNumbers })}
                            </span>
                          </li>
                          <li className="flex items-start gap-2">
                            <CheckCircle2 className="w-5 h-5 text-green-600 flex-shrink-0 mt-0.5" aria-hidden="true" />
                            <span className="text-sm">
                              {isUnlimitedVoice
                                ? t('publicUx.pricing.voiceUnlimited')
                                : t('publicUx.pricing.voiceLimit', { count: plan.voiceMessageLimit })}
                            </span>
                          </li>

                          {/* Display features from database */}
                          {features.map((feature, idx) => (
                            <li key={idx} className="flex items-start gap-2">
                              <CheckCircle2 className="w-5 h-5 text-green-600 flex-shrink-0 mt-0.5" aria-hidden="true" />
                              <span className="text-sm">{feature}</span>
                            </li>
                          ))}
                        </ul>

                        <div className="space-y-2.5 pt-2">
                          <Button
                            asChild
                            className="w-full"
                            variant={isRecommended ? 'default' : 'outline'}
                            size="lg"
                          >
                            <Link href={`/signup?plan=${plan.id}&billingCycle=${effectiveCycle}`}>
                              {t('publicUx.pricing.startFreeTrial')}
                              <ArrowRight className="ms-2 w-4 h-4 rtl:rotate-180" aria-hidden="true" />
                            </Link>
                          </Button>
                          <p className="text-center text-xs text-muted-foreground">
                            {t('publicUx.pricing.trialNoCardHint')}
                          </p>
                          <div className="text-center">
                            <Link
                              href={`/subscribe/${plan.id}?billingCycle=${effectiveCycle}`}
                              className="text-xs font-medium text-muted-foreground underline underline-offset-4 hover:text-primary"
                            >
                              {t('publicUx.pricing.directSubscribe')} ({t('publicUx.pricing.choosePlan', { name: planName })})
                            </Link>
                          </div>
                        </div>
                      </CardContent>
                    </Card>
                  );
                })}
              </div>

              {/* ROI Value Anchor Banner */}
              <div className="mt-14 rounded-2xl border bg-muted/40 p-6 md:p-8">
                <div className="grid gap-6 md:grid-cols-12 items-center">
                  <div className="md:col-span-7 space-y-2.5">
                    <Badge variant="outline" className="text-xs font-semibold">
                      {t('publicUx.pricing.roiBadge')}
                    </Badge>
                    <h2 className="text-2xl font-bold">{t('publicUx.pricing.roiTitle')}</h2>
                    <p className="text-sm text-muted-foreground leading-relaxed">
                      {t('publicUx.pricing.roiDescription')}
                    </p>
                  </div>
                  <div className="md:col-span-5 grid gap-3">
                    <div className="flex items-center gap-2.5 text-sm">
                      <Clock className="w-4 h-4 text-primary shrink-0" aria-hidden="true" />
                      <span>{t('publicUx.pricing.roiHighlight1')}</span>
                    </div>
                    <div className="flex items-center gap-2.5 text-sm">
                      <ShieldCheck className="w-4 h-4 text-primary shrink-0" aria-hidden="true" />
                      <span>{t('publicUx.pricing.roiHighlight2')}</span>
                    </div>
                    <div className="flex items-center gap-2.5 text-sm">
                      <TrendingUp className="w-4 h-4 text-primary shrink-0" aria-hidden="true" />
                      <span>{t('publicUx.pricing.roiHighlight3')}</span>
                    </div>
                  </div>
                </div>
              </div>

              <div className="text-center mt-8">
                <p className="text-sm text-muted-foreground">
                  {t('publicUx.pricing.vatNotice')}
                </p>
              </div>
            </>
          )}

          {/* No Plans State */}
          {!isLoading && !error && (!plans || plans.length === 0) && (
            <QueryStateCard
              kind="empty"
              title={t('publicUx.pricing.emptyTitle')}
              description={t('publicUx.pricing.emptyDescription')}
              action={(
                <Button asChild variant="outline">
                  <Link href="/company/contact">{t('publicUx.pricing.contactSales')}</Link>
                </Button>
              )}
            />
          )}
        </div>
      </section>

      {/* FAQ Section */}
      <section className="py-20 bg-muted/30">
        <div className="container">
          <div className="text-center max-w-3xl mx-auto mb-16">
            <h2 className="text-3xl md:text-4xl font-bold mb-4">
              {t('publicUx.pricing.faqTitle')}
            </h2>
            <p className="text-lg text-muted-foreground">
              {t('publicUx.pricing.faqSubtitle')}
            </p>
          </div>

          <div className="max-w-3xl mx-auto space-y-4">
            {faqs.map((faq) => (
              <Card key={faq.question}>
                <CardContent className="p-6 space-y-2">
                  <h3 className="font-semibold text-lg">{faq.question}</h3>
                  <p className="text-muted-foreground">{faq.answer}</p>
                </CardContent>
              </Card>
            ))}
          </div>
        </div>
      </section>

      {/* CTA Section */}
      <section className="py-20 bg-primary text-white">
        <div className="container text-center space-y-8">
          <h2 className="text-3xl md:text-5xl font-bold">
            {t('publicUx.pricing.ctaTitle')}
          </h2>
          <p className="text-xl text-white/90 max-w-2xl mx-auto">
            {t('publicUx.pricing.ctaDescription')}
          </p>
          <Button asChild size="lg" variant="secondary" className="text-lg h-14 px-8">
            <Link href="/signup">
              {t('publicUx.pricing.ctaButton')}
              <ArrowRight className="ms-2 w-5 h-5 rtl:rotate-180" aria-hidden="true" />
            </Link>
          </Button>
        </div>
      </section>

      <Footer />
    </div>
  );
}
