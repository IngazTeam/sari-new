import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { trpc } from '@/lib/trpc';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import {
  Clock,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  TrendingUp,
  Check,
  X,
  Send,
  Crown,
} from 'lucide-react';

function formatDelay(seconds: number | null | undefined, isEn: boolean): string {
  if (seconds == null || !Number.isFinite(seconds)) return isEn ? '—' : 'غير متوفر';
  if (seconds < 60) return isEn ? `${seconds}s` : `${seconds} ث`;
  const mins = Math.round(seconds / 60);
  if (mins < 60) return isEn ? `${mins}m` : `${mins} د`;
  const hrs = (seconds / 3600).toFixed(1);
  return isEn ? `${hrs}h` : `${hrs} س`;
}

function formatPreferredHour(hour: number | null | undefined, isEn: boolean): string {
  if (hour == null || hour < 0 || hour > 23) return '—';
  const period = hour >= 12 ? (isEn ? 'PM' : 'م') : (isEn ? 'AM' : 'ص');
  const h12 = hour % 12 === 0 ? 12 : hour % 12;
  return `${h12}:00 ${period}`;
}

const SEGMENT_LABELS: Record<string, { ar: string; en: string }> = {
  hot_ready_to_buy: { ar: 'جاهز للشراء', en: 'Hot Ready to Buy' },
  vip_repeat: { ar: 'VIP متكرر', en: 'VIP Repeat' },
  high_intent_delayed: { ar: 'مهتم ومتأني', en: 'High Intent (Delayed)' },
  price_sensitive: { ar: 'حساس للسعر', en: 'Price Sensitive' },
  post_purchase_upsell: { ar: 'ترقية ما بعد الشراء', en: 'Post-Purchase Upsell' },
  dormant_winback: { ar: 'إعادة تنشيط', en: 'Dormant Win-Back' },
  new_lead: { ar: 'عميل جديد', en: 'New Lead' },
  opted_out: { ar: 'لا يريد رسائل ترويجية', en: 'Opted Out (Protected)' },
};

const ACTION_LABELS: Record<string, { ar: string; en: string }> = {
  do_not_disturb: { ar: 'عدم الإزعاج (احترام الرغبة)', en: 'Do Not Disturb' },
  send_vip_early_access: { ar: 'وصول مبكر VIP', en: 'Send VIP Early Access' },
  close_with_priority_offer: { ar: 'إغلاق بعرض أولوية', en: 'Close with Priority Offer' },
  send_value_bundle_discount: { ar: 'إرسال باقة قيمة موفرة', en: 'Send Value Bundle' },
  schedule_preferred_hour_followup: { ar: 'متابعة في ساعته المفضلة', en: 'Follow up at Preferred Hour' },
  request_feedback_and_upsell: { ar: 'قياس رضا + ترقية', en: 'Feedback & Upsell' },
  gentle_winback_checkin: { ar: 'اطمئنان دافئ بلا إلحاح', en: 'Gentle Check-In' },
  qualify_needs_and_recommend: { ar: 'استكشاف الاحتياج واقتراح الأنسب', en: 'Qualify & Recommend' },
};

const POWER_LABELS: Record<string, { ar: string; en: string }> = {
  vip: { ar: 'VIP', en: 'VIP' },
  premium: { ar: 'مرتفعة', en: 'Premium' },
  mid: { ar: 'متوسطة', en: 'Mid' },
  budget: { ar: 'اقتصادية', en: 'Budget' },
};

function QualificationHistory({profileId,merchantId}:{profileId:number;merchantId:number}) {
  const {t,i18n}=useTranslation();
  const query=trpc.sariBrain.leadQualificationHistory.useQuery({profileId},{retry:false});
  const [editing,setEditing]=useState<number|null>(null);
  const [name,setName]=useState(''),[level,setLevel]=useState('');
  const save=trpc.sariBrain.reviewLeadOpportunity.useMutation({onSuccess:()=>{setEditing(null);void query.refetch();}});
  const history=query.data?.merchantId===merchantId && query.data.profileId===profileId ? query.data.history : undefined;
  if (query.isError) return <p role="alert">{t('merchantUx.salesSector.qualificationError')}</p>;
  if (!history) return <p role="status">{t('merchantUx.salesSector.qualificationLoading')}</p>;
  return <>{!history.length && <p>{t('merchantUx.salesSector.qualificationEmpty')}</p>}
  <ol className="space-y-2">{history.map(entry=><li key={entry.score.sourceMessageId}>
    <time dateTime={entry.recordedAt}>{new Date(entry.recordedAt).toLocaleDateString(i18n.language)}</time>
    <span> · {entry.score.state==='paused'?t('merchantUx.salesSector.qualificationPaused'):
      entry.score.readiness===null?t('merchantUx.salesSector.qualificationUnknown'):t('merchantUx.salesSector.qualificationReadiness',{score:entry.score.readiness})}</span>
    {entry.score.interests.map(interest=><div key={interest.need}>{interest.need} ({interest.level}/3)</div>)}
    {entry.evidence.map((excerpt,index)=><q className="block" key={index}>{excerpt}</q>)}
    {entry.productIds.length>0 && <p>{t('merchantUx.salesSector.opportunityProducts',{ids:entry.productIds.join(', ')})}</p>}
    {entry.review && <p>{entry.review.name} · {entry.review.readiness===null?t('merchantUx.salesSector.qualificationUnknown'):t('merchantUx.salesSector.qualificationReadiness',{score:entry.review.readiness})}</p>}
    {query.data?.canReview && (editing===entry.score.sourceMessageId
      ? <form className="space-y-2" onSubmit={event=>{event.preventDefault();save.mutate({profileId,conversationId:entry.conversationId,sourceMessageId:entry.score.sourceMessageId,
          opportunityName:name.trim(),readiness:level ? Number(level) as 25|50|75|100 : null,expectedRevision:entry.review?.revision ?? 0});}}>
          <label className="block">{t('merchantUx.salesSector.opportunityName')}<input required maxLength={100} value={name} onChange={e=>setName(e.target.value)} /></label>
          <label className="block">{t('merchantUx.salesSector.opportunityStage')}<select value={level} onChange={e=>setLevel(e.target.value)}>
            <option value="">{t('merchantUx.salesSector.qualificationUnknown')}</option>{[25,50,75,100].map(n=><option key={n} value={n}>{n}</option>)}</select></label>
          <button type="submit" disabled={!name.trim()||save.isPending}>{t('merchantUx.salesSector.save')}</button>
          {save.isError && <p role="alert">{t('merchantUx.salesSector.qualificationError')}</p>}
        </form>
      : <button type="button" className="underline" onClick={()=>{setEditing(entry.score.sourceMessageId);setName(entry.review?.name ?? '');setLevel(String((entry.review?entry.review.readiness:entry.score.readiness) ?? ''));save.reset();}}>{t('merchantUx.salesSector.opportunityReview')}</button>)}
  </li>)}</ol>
  {Boolean(query.data?.gifts.length) && <div className="space-y-1">
    {query.data!.gifts.map(g=><p key={g.id}>{t('merchantUx.salesSector.eligibleGift',{name:i18n.language?.startsWith('ar')?g.nameAr:g.name,points:g.points})}</p>)}
    <a className="underline" href="/merchant/loyalty/rewards">{t('merchantUx.salesSector.reviewGifts')}</a>
  </div>}</>;
}

export function LeadIntelligencePanel() {
  const { i18n,t } = useTranslation();
  const [qualifying,setQualifying]=useState<number|null>(null);
  const isEn = Boolean(i18n.language?.startsWith('en'));

  type SegmentFilter =
    | 'ALL'
    | 'hot_ready_to_buy'
    | 'vip_repeat'
    | 'high_intent_delayed'
    | 'price_sensitive'
    | 'post_purchase_upsell'
    | 'dormant_winback'
    | 'new_lead'
    | 'opted_out';
  const [gradeFilter, setGradeFilter] = useState<'ALL' | 'A' | 'B' | 'C' | 'D'>('ALL');
  const [segmentFilter, setSegmentFilter] = useState<SegmentFilter>('ALL');
  const [powerFilter, setPowerFilter] = useState<'ALL' | 'budget' | 'mid' | 'premium' | 'vip'>('ALL');

  const queryInput = {
    ...(gradeFilter !== 'ALL' ? { leadGrade: gradeFilter } : {}),
    ...(segmentFilter !== 'ALL' ? { segmentTag: segmentFilter } : {}),
    ...(powerFilter !== 'ALL' ? { purchasingPower: powerFilter } : {}),
    limit: 50,
  };

  const overviewQuery = trpc.leadIntelligence.overview.useQuery(queryInput);
  const recalcMutation = trpc.leadIntelligence.recalculate.useMutation();
  const updateStatusMutation = trpc.leadIntelligence.updateProposalStatus.useMutation();

  const data = overviewQuery.data;

  const handleRecalculate = () => {
    recalcMutation.mutate(undefined, {
      onSuccess: (res) => {
        toast.success(
          isEn
            ? `Scored ${res.totalScored} leads and refreshed ${res.proposalCount} campaign proposals`
            : `تم تقييم ${res.totalScored} عميل وتحديث ${res.proposalCount} اقتراح حملة`,
        );
        overviewQuery.refetch();
      },
      onError: (err: any) => {
        toast.error(err?.message || (isEn ? 'Failed to refresh lead intelligence' : 'فشل تحديث الذكاء البيعي'));
      },
    });
  };

  const handleProposalStatus = (proposalId: number, status: 'approved' | 'dismissed') => {
    updateStatusMutation.mutate(
      { proposalId, status },
      {
        onSuccess: () => {
          toast.success(
            status === 'approved'
              ? isEn
                ? 'Offer proposal approved'
                : 'تم اعتماد اقتراح العرض'
              : isEn
                ? 'Proposal dismissed'
                : 'تم تجاهل الاقتراح',
          );
          overviewQuery.refetch();
        },
        onError: (err: any) => {
          toast.error(err?.message || (isEn ? 'Update failed' : 'تعذر تحديث الحالة'));
        },
      },
    );
  };

  const totalScored = data?.totalScored ?? 0;
  const vipShare = totalScored > 0
    ? Math.round(((data?.vipAndPremiumCount ?? 0) / totalScored) * 100)
    : 0;

  return (
    <section className="space-y-6 mt-8" dir={isEn ? 'ltr' : 'rtl'}>
      {/* Header */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-xl font-bold flex items-center gap-2">
            <Sparkles className="h-5 w-5 text-primary" />
            {isEn
              ? 'Super Sales Team — Lead Intelligence & Smart Campaigns'
              : 'ذكاء فريق المبيعات الخارق — تصنيف العملاء واقتراحات الحملات'}
          </h2>
          <p className="text-sm text-muted-foreground">
            {isEn
              ? 'Behavioral lead grading, customer response timing, purchasing power tiers, and consent-safe offer proposals'
              : 'تصنيف حرارة العملاء، زمن تأخير الرد، القدرة الشرائية، واقتراحات عروض ذكية دون إزعاج العملاء'}
          </p>
        </div>
        <Button onClick={handleRecalculate} disabled={recalcMutation.isPending} className="gap-2">
          <RefreshCw className={`h-4 w-4 ${recalcMutation.isPending ? 'animate-spin' : ''}`} />
          {recalcMutation.isPending
            ? isEn
              ? 'Recalculating...'
              : 'جاري التقييم...'
            : isEn
              ? 'Refresh Lead Scores & Proposals'
              : 'تحديث التقييم واقتراحات الحملات'}
        </Button>
      </div>

      {/* KPI Summary Cards */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-medium flex items-center justify-between">
              <span>{isEn ? 'Grade A (Ready to Buy)' : 'فئة A (جاهزون للشراء)'}</span>
              <TrendingUp className="h-4 w-4 text-emerald-600" />
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold text-emerald-600">{data?.gradeCounts.A ?? 0}</div>
            <p className="text-xs text-muted-foreground">
              {isEn ? `Out of ${totalScored} scored leads` : `من أصل ${totalScored} عميل مصنف`}
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-medium flex items-center justify-between">
              <span>{isEn ? 'Avg Customer Response Delay' : 'متوسط تأخير رد العميل'}</span>
              <Clock className="h-4 w-4 text-sky-600" />
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">{formatDelay(data?.avgResponseDelaySec, isEn)}</div>
            <p className="text-xs text-muted-foreground">
              {isEn ? 'Overnight gaps (>12h) excluded' : 'مستثنى منه فترات النوم (> 12 ساعة)'}
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-medium flex items-center justify-between">
              <span>{isEn ? 'VIP & Premium Share' : 'شريحة القدرة الشرائية العالية'}</span>
              <Crown className="h-4 w-4 text-amber-600" />
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">{vipShare}%</div>
            <p className="text-xs text-muted-foreground">
              {isEn
                ? `${data?.vipAndPremiumCount ?? 0} VIP / Premium leads`
                : `${data?.vipAndPremiumCount ?? 0} عميل VIP / مرتفع القدرة`}
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm font-medium flex items-center justify-between">
              <span>{isEn ? 'Opted-Out Protected' : 'محترمة رغبتهم بعدم الإزعاج'}</span>
              <ShieldCheck className="h-4 w-4 text-indigo-600" />
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">{data?.optedOutCount ?? 0}</div>
            <p className="text-xs text-muted-foreground">
              {isEn ? 'Excluded from promotional campaigns' : 'مستبعدون تلقائياً من الحملات الترويجية'}
            </p>
          </CardContent>
        </Card>
      </div>

      {/* Campaign & Offer Proposals Grid */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base">
            {isEn
              ? 'Smart Segment Offers & Upcoming Occasion Campaigns'
              : 'اقتراحات العروض والحملات الموسمية الذكية'}
          </CardTitle>
          <CardDescription>
            {isEn
              ? 'Targeted proposals based on customer segments and upcoming Saudi/Gulf occasions (opt-outs excluded)'
              : 'اقتراحات مخصصة حسب الشرائح والمناسبات القادمة مع استبعاد المنسحبين تلقائياً'}
          </CardDescription>
        </CardHeader>
        <CardContent>
          {!data?.proposals?.length ? (
            <div className="py-6 text-center text-sm text-muted-foreground">
              {isEn
                ? 'Click "Refresh Lead Scores & Proposals" to generate segment offers and occasion campaigns.'
                : 'اضغط «تحديث التقييم واقتراحات الحملات» لتوليد اقتراحات العروض والمناسبات.'}
            </div>
          ) : (
            <div className="grid gap-4 md:grid-cols-2">
              {data.proposals.map((p) => {
                const segLabel = SEGMENT_LABELS[p.segmentTag]?.[isEn ? 'en' : 'ar'] || p.segmentTag;
                const campaignUrl = `/merchant/campaigns/new?title=${encodeURIComponent(p.titleAr)}&message=${encodeURIComponent(p.suggestedMessageAr)}&segment=${encodeURIComponent(p.segmentTag)}`;
                return (
                  <div key={p.id} className="rounded-lg border p-4 space-y-3 bg-card">
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <h3 className="font-semibold text-sm">{isEn ? p.titleEn : p.titleAr}</h3>
                        <div className="flex flex-wrap gap-1.5 mt-1">
                          <Badge variant="secondary">{segLabel}</Badge>
                          <Badge variant="outline">
                            {p.targetCustomerCount} ({p.targetPercentage}%)
                          </Badge>
                          {p.occasionCode && <Badge variant="outline">{p.occasionCode}</Badge>}
                          <Badge
                            variant={
                              p.status === 'approved'
                                ? 'default'
                                : p.status === 'dismissed'
                                  ? 'outline'
                                  : 'secondary'
                            }
                          >
                            {p.status}
                          </Badge>
                        </div>
                      </div>
                    </div>

                    <p className="text-xs text-muted-foreground">{p.rationaleAr}</p>
                    <div className="rounded bg-muted/50 p-2.5 text-xs space-y-1">
                      <div className="font-medium">
                        {isEn ? 'Suggested Offer:' : 'العرض المقترح:'} {p.suggestedOfferAr}
                      </div>
                      <div className="text-muted-foreground">{p.suggestedMessageAr}</div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      {p.status !== 'approved' && (
                        <Button
                          size="sm"
                          onClick={() => handleProposalStatus(p.id, 'approved')}
                          disabled={updateStatusMutation.isPending}
                          className="gap-1"
                        >
                          <Check className="h-3.5 w-3.5" />
                          {isEn ? 'Approve' : 'اعتماد العرض'}
                        </Button>
                      )}
                      {p.status !== 'dismissed' && (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => handleProposalStatus(p.id, 'dismissed')}
                          disabled={updateStatusMutation.isPending}
                          className="gap-1"
                        >
                          <X className="h-3.5 w-3.5" />
                          {isEn ? 'Dismiss' : 'تجاهل'}
                        </Button>
                      )}
                      <Button size="sm" variant="secondary" asChild className="gap-1 ms-auto">
                        <a href={campaignUrl}>
                          <Send className="h-3.5 w-3.5" />
                          {isEn ? 'Launch Campaign' : 'إنشاء الحملة'}
                        </a>
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Scored Leads Directory Table */}
      <Card>
        <CardHeader className="space-y-3">
          <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
            <div>
              <CardTitle className="text-base">
                {isEn ? 'Scored Leads Directory' : 'دليل تقييم العملاء والقدرة الشرائية'}
              </CardTitle>
              <CardDescription>
                {isEn
                  ? 'Filter leads by Grade, Segment, or Purchasing Power'
                  : 'تصفية العملاء حسب الدرجة أو الشريحة أو القدرة الشرائية'}
              </CardDescription>
            </div>
            <div className="flex flex-wrap gap-2">
              <select
                aria-label="Grade Filter"
                className="h-9 rounded-md border bg-background px-2.5 text-xs"
                value={gradeFilter}
                onChange={(e) => setGradeFilter(e.target.value as any)}
              >
                <option value="ALL">{isEn ? 'All Grades' : 'كل الدرجات'}</option>
                <option value="A">Grade A</option>
                <option value="B">Grade B</option>
                <option value="C">Grade C</option>
                <option value="D">Grade D</option>
              </select>

              <select
                aria-label="Segment Filter"
                className="h-9 rounded-md border bg-background px-2.5 text-xs"
                value={segmentFilter}
                onChange={(e) => setSegmentFilter(e.target.value as SegmentFilter)}
              >
                <option value="ALL">{isEn ? 'All Segments' : 'كل الشرائح'}</option>
                {Object.entries(SEGMENT_LABELS).map(([key, labels]) => (
                  <option key={key} value={key}>
                    {isEn ? labels.en : labels.ar}
                  </option>
                ))}
              </select>

              <select
                aria-label="Purchasing Power Filter"
                className="h-9 rounded-md border bg-background px-2.5 text-xs"
                value={powerFilter}
                onChange={(e) => setPowerFilter(e.target.value as any)}
              >
                <option value="ALL">{isEn ? 'All Purchasing Power' : 'كل مستويات القدرة'}</option>
                {Object.entries(POWER_LABELS).map(([key, labels]) => (
                  <option key={key} value={key}>
                    {isEn ? labels.en : labels.ar}
                  </option>
                ))}
              </select>
            </div>
          </div>
        </CardHeader>
        <CardContent>
          {overviewQuery.isError ? (
            <div className="py-8 text-center space-y-3">
              <p className="text-sm text-destructive">
                {isEn ? 'Failed to load lead intelligence data.' : 'تعذر تحميل بيانات تقييم العملاء.'}
              </p>
              <Button size="sm" variant="outline" onClick={() => { void overviewQuery.refetch(); }}>
                {isEn ? 'Retry' : 'إعادة المحاولة'}
              </Button>
            </div>
          ) : overviewQuery.isLoading ? (
            <div className="py-8 text-center text-sm text-muted-foreground">
              {isEn ? 'Loading lead intelligence...' : 'جاري تحميل تقييم العملاء...'}
            </div>
          ) : !data?.leads?.length ? (
            <div className="py-8 text-center text-sm text-muted-foreground">
              {isEn ? 'No scored leads match the selected filters.' : 'لا توجد نتائج مطابقة للفلاتر المحددة.'}
            </div>
          ) : (
            <div className="overflow-x-auto rounded-lg border">
              <table className="w-full text-xs">
                <thead className="bg-muted/50 text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2.5 text-start font-medium">{isEn ? 'Customer' : 'العميل'}</th>
                    <th className="px-3 py-2.5 text-start font-medium">{isEn ? 'Grade & Score' : 'التصنيف والدرجة'}</th>
                    <th className="px-3 py-2.5 text-start font-medium">{isEn ? 'Signals (Int / Rec / Prop)' : 'المؤشرات (اهتمام / حداثة / شراء)'}</th>
                    <th className="px-3 py-2.5 text-start font-medium">{isEn ? 'Power' : 'القدرة'}</th>
                    <th className="px-3 py-2.5 text-start font-medium">{isEn ? 'Timing' : 'التوقيت المفضل'}</th>
                    <th className="px-3 py-2.5 text-start font-medium">{isEn ? 'Segment & Next Action' : 'الشريحة والتوصية'}</th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {data.leads.map((lead) => {
                    const seg = SEGMENT_LABELS[lead.segmentTag]?.[isEn ? 'en' : 'ar'] || lead.segmentTag;
                    const power = POWER_LABELS[lead.purchasingPower]?.[isEn ? 'en' : 'ar'] || lead.purchasingPower;
                    const action =
                      (lead.nextBestAction && ACTION_LABELS[lead.nextBestAction]?.[isEn ? 'en' : 'ar'])
                      || lead.nextBestAction
                      || '—';

                    return (
                      <tr key={lead.id} className="hover:bg-muted/20">
                        <td className="px-3 py-2.5">
                          <div className="font-medium">{lead.displayName || lead.customerPhoneMasked}</div>
                          <div className="text-muted-foreground font-mono" dir="ltr">{lead.customerPhoneMasked}</div>
                          <button type="button" className="mt-1 underline" aria-expanded={qualifying===lead.id}
                            onClick={()=>setQualifying(qualifying===lead.id?null:lead.id)}>{t('merchantUx.salesSector.qualificationHistory')}</button>
                          {qualifying===lead.id && <QualificationHistory profileId={lead.id} merchantId={data.merchantId}/>}
                        </td>
                        <td className="px-3 py-2.5">
                          <div className="flex items-center gap-1.5">
                            <Badge variant={lead.leadGrade === 'A' ? 'default' : 'secondary'}>
                              {lead.leadGrade}
                            </Badge>
                            <span className="font-semibold">{lead.leadScore}/100</span>
                          </div>
                        </td>
                        <td className="px-3 py-2.5 min-w-[160px] space-y-1">
                          <div className="flex items-center gap-2">
                            <span className="w-8 text-muted-foreground">{lead.interestScore}%</span>
                            <div className="h-1.5 flex-1 rounded bg-muted overflow-hidden">
                              <div className="h-full bg-sky-500" style={{ width: `${lead.interestScore}%` }} />
                            </div>
                          </div>
                          <div className="flex items-center gap-2">
                            <span className="w-8 text-muted-foreground">{lead.recencyScore}%</span>
                            <div className="h-1.5 flex-1 rounded bg-muted overflow-hidden">
                              <div className="h-full bg-amber-500" style={{ width: `${lead.recencyScore}%` }} />
                            </div>
                          </div>
                          <div className="flex items-center gap-2">
                            <span className="w-8 text-muted-foreground">{lead.purchasePropensity}%</span>
                            <div className="h-1.5 flex-1 rounded bg-muted overflow-hidden">
                              <div className="h-full bg-emerald-500" style={{ width: `${lead.purchasePropensity}%` }} />
                            </div>
                          </div>
                        </td>
                        <td className="px-3 py-2.5">
                          <Badge variant={lead.purchasingPower === 'vip' ? 'default' : 'outline'}>
                            {power}
                          </Badge>
                        </td>
                        <td className="px-3 py-2.5">
                          <div>{formatDelay(lead.avgResponseDelaySec, isEn)}</div>
                          <div className="text-muted-foreground">
                            {formatPreferredHour(lead.preferredContactHour, isEn)}
                          </div>
                        </td>
                        <td className="px-3 py-2.5">
                          <div className="font-medium">{seg}</div>
                          <div className="text-muted-foreground">{action}</div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>
    </section>
  );
}
