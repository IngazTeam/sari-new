import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { trpc } from '@/lib/trpc';
import { Button } from '@/components/ui/button';
import { salesVoiceDialect } from '@shared/sales-sector-playbooks';
import { defaultQualificationPolicy, fitCriterion, qualificationPolicy, type FitCriterion } from '@shared/opportunity-qualification';
import { opportunityFitLabels } from './OpportunityFitLabels';

export function SalesSectorSettings() {
  const { t } = useTranslation();
  const query = trpc.sariBrain.getSalesSector.useQuery();
  const [selected, setSelected] = useState('general');
  const [activity, setActivity] = useState('');
  const [question, setQuestion] = useState('');
  const [voice, setVoice] = useState('');
  const [city, setCity] = useState('');
  const [country, setCountry] = useState('');
  const [category, setCategory] = useState('');
  const [cycle, setCycle] = useState('');
  const [validDays, setValidDays] = useState(String(defaultQualificationPolicy.days));
  const [required, setRequired] = useState<FitCriterion[]>([]);
  const mutation = trpc.sariBrain.updateSalesSector.useMutation({ onSuccess: () => { void query.refetch(); } });
  useEffect(() => { if (query.data) {
    setSelected(query.data.playbook.id);
    setActivity(query.data.detail?.activity ?? '');
    setQuestion(query.data.detail?.question ?? '');
    setVoice(query.data.voiceDialect ?? '');
    setCity(query.data.detail?.market?.city ?? '');
    setCountry(query.data.detail?.market?.country ?? '');
    setCategory(query.data.detail?.replenishment?.category ?? '');
    setCycle(String(query.data.detail?.replenishment?.days ?? ''));
    const policy = query.data.detail?.qualificationPolicy ?? defaultQualificationPolicy;
    setValidDays(String(policy.days));
    setRequired(policy.required);
  } }, [query.data?.merchantId, query.data?.revision]);
  const market = city.trim() && country.trim() ? {city:city.trim(),country:country.trim()} : undefined;
  const replenishment = category.trim() && cycle ? { category: category.trim(), days: Number(cycle) } : undefined;
  const invalidCycle = Boolean(category.trim()) !== Boolean(cycle) || Boolean(replenishment && (!Number.isInteger(replenishment.days) || replenishment.days < 1 || replenishment.days > 1095));
  const fitLabels = opportunityFitLabels(t);
  const proposedPolicy = qualificationPolicy.safeParse({ days: Number(validDays), required });
  const savedPolicy = query.data?.detail?.qualificationPolicy ?? defaultQualificationPolicy;
  const customPolicy = Number(validDays) !== defaultQualificationPolicy.days || required.length > 0;
  const detail = activity.trim() && question.trim() ? { activity: activity.trim(), question: question.trim(), market, replenishment,
    qualificationPolicy: (customPolicy || query.data?.detail?.qualificationPolicy) && proposedPolicy.success ? proposedPolicy.data : undefined } : null;
  const dirty = selected !== query.data?.playbook.id || activity.trim() !== (query.data?.detail?.activity ?? '')
    || Number(validDays) !== savedPolicy.days || fitCriterion.options.some(key => required.includes(key) !== savedPolicy.required.includes(key))
    || question.trim() !== (query.data?.detail?.question ?? '') || voice !== (query.data?.voiceDialect ?? '')
    || city.trim() !== (query.data?.detail?.market?.city ?? '') || country.trim() !== (query.data?.detail?.market?.country ?? '')
    || category.trim() !== (query.data?.detail?.replenishment?.category ?? '') || cycle !== String(query.data?.detail?.replenishment?.days ?? '');
  const names: Record<string, string> = { general: t('merchantUx.salesSector.general'), training: t('merchantUx.salesSector.training'),
    recruitment: t('merchantUx.salesSector.recruitment'), store: t('merchantUx.salesSector.store') };
  return <section className="min-w-0 space-y-4 rounded-xl border p-4" aria-labelledby="sales-sector-title">
    <h3 id="sales-sector-title" className="font-semibold">{t('merchantUx.salesSector.title')}</h3>
    <p className="text-sm leading-relaxed text-muted-foreground">{t('merchantUx.salesSector.description')}</p>
    {query.isLoading ? <p role="status">{t('merchantUx.salesSector.loading')}</p> : query.isError ? <div role="alert">
      <p>{t('merchantUx.salesSector.loadFailed')}</p><Button className="mt-2 min-h-11" onClick={() => query.refetch()}>{t('merchantUx.salesSector.refresh')}</Button>
    </div> : query.data && <>
      <label htmlFor="sales-sector-select" className="block space-y-2 text-sm"><span>{t('merchantUx.salesSector.select')}</span>
        <select id="sales-sector-select" className="min-h-11 w-full rounded-md border bg-background px-3"
          value={selected} disabled={!query.data.canManage || mutation.isPending} onChange={event => { setSelected(event.target.value); mutation.reset(); }}>
          {query.data.available.map(p => <option value={p.id} key={p.id}>{names[p.id] || p.id}</option>)}
        </select>
      </label>
      <label className="block space-y-2 text-sm"><span>{t('merchantUx.salesSector.activity')}</span>
        <input className="min-h-11 w-full rounded-md border bg-background px-3" maxLength={100} value={activity}
          disabled={!query.data.canManage || mutation.isPending} onChange={e => { setActivity(e.target.value); mutation.reset(); }} /></label>
      <label className="block space-y-2 text-sm"><span>{t('merchantUx.salesSector.question')}</span>
        <input className="min-h-11 w-full rounded-md border bg-background px-3" maxLength={200} value={question}
          disabled={!query.data.canManage || mutation.isPending} onChange={e => { setQuestion(e.target.value); mutation.reset(); }} /></label>
      <p className="text-sm">{t('merchantUx.salesSector.scope')}</p>
      <label className="block text-sm">{t('merchantUx.salesSector.replenishmentCategory')}<input className="min-h-11 w-full rounded-md border bg-background px-3"
        disabled={!query.data.canManage || mutation.isPending} maxLength={100} value={category} onChange={e => setCategory(e.target.value)} /></label>
      <label className="block text-sm">{t('merchantUx.salesSector.replenishmentDays')}<input className="min-h-11 w-full rounded-md border bg-background px-3"
        type="number" min={1} max={1095} disabled={!query.data.canManage || mutation.isPending} value={cycle} onChange={e => setCycle(e.target.value)} /></label>
      <label className="block text-sm">{t('merchantUx.salesSector.fitValidity')}
        <input type="number" min={1} max={365} className="min-h-11 w-full rounded-md border bg-background px-3"
          value={validDays} disabled={!query.data.canManage || mutation.isPending} onChange={e => setValidDays(e.target.value)} /></label>
      <fieldset disabled={!query.data.canManage || mutation.isPending}><legend>{t('merchantUx.salesSector.fitRequired')}</legend>
        {fitCriterion.options.map(key => <label key={key} className="me-4 inline-flex min-h-11 items-center gap-1">
          <input type="checkbox" checked={required.includes(key)} onChange={e => setRequired(e.target.checked
            ? [...required, key] : required.filter(item => item !== key))} />{fitLabels[key]}</label>)}
      </fieldset>
      <p className="text-sm">{t('merchantUx.salesSector.marketConsent')}</p>
      <label className="block text-sm">{t('merchantUx.salesSector.marketCity')}<input className="min-h-11 w-full rounded-md border bg-background px-3"
        disabled={!query.data.canManage || mutation.isPending} maxLength={64} value={city} onChange={e=>{setCity(e.target.value); mutation.reset();}} /></label>
      <label className="block text-sm">{t('merchantUx.salesSector.marketCountry')}<input className="min-h-11 w-full rounded-md border bg-background px-3"
        disabled={!query.data.canManage || mutation.isPending} maxLength={64} value={country} onChange={e=>{setCountry(e.target.value); mutation.reset();}} /></label>
      <label className="block space-y-2 text-sm"><span>{t('merchantUx.salesSector.voiceDialect')}</span>
        <select className="min-h-11 w-full rounded-md border bg-background px-3" value={voice} disabled={!query.data.canManage || mutation.isPending}
          onChange={e => { setVoice(e.target.value); mutation.reset(); }}>
          <option value="">{t('merchantUx.salesSector.textOnly')}</option>
          <option value="ksa">{t('merchantUx.salesSector.saudi')}</option><option value="gulf">{t('merchantUx.salesSector.gulf')}</option>
          <option value="egypt">{t('merchantUx.salesSector.egyptian')}</option><option value="shami">{t('merchantUx.salesSector.levantine')}</option>
          <option value="msa">{t('merchantUx.salesSector.standardArabic')}</option>
        </select></label>
      <details className="rounded-md border p-3">
        <summary className="flex min-h-11 cursor-pointer items-center text-sm">{t('merchantUx.salesSector.currentGuide')}</summary>
        <p className="mt-2 font-medium">{names[query.data.playbook.id] || query.data.playbook.id}</p>
        <ul className="list-inside list-disc space-y-2 py-3 text-sm leading-relaxed">
          {query.data.playbook.qualification.map(q => <li key={q.field}>{q.question}</li>)}
          {query.data.playbook.recommendation.map((r, i) => <li key={i}>{r}</li>)}
        </ul>
      </details>
      {query.data.canManage ? <Button className="h-auto min-h-11 whitespace-normal" disabled={!dirty || invalidCycle || !proposedPolicy.success || Boolean(activity.trim()) !== Boolean(question.trim()) || Boolean(city.trim()) !== Boolean(country.trim()) || Boolean((customPolicy || replenishment || market) && !detail) || mutation.isPending}
        onClick={() => mutation.mutate({ playbookId: selected, expectedRevision: query.data.revision, detail, voiceDialect: voice ? salesVoiceDialect.parse(voice) : null })}>
        {mutation.isPending ? t('merchantUx.salesSector.saving') : t('merchantUx.salesSector.save')}
      </Button> : <p className="text-sm">{t('merchantUx.salesSector.readOnly')}</p>}
      {mutation.isError && <div role="alert"><p className="text-sm text-destructive">{t('merchantUx.salesSector.failed')}</p>
        <Button variant="outline" className="mt-2 min-h-11" onClick={() => query.refetch()}>{t('merchantUx.salesSector.refresh')}</Button></div>}
      {mutation.isSuccess && <p role="status" className="text-sm">{t('merchantUx.salesSector.saved')}</p>}
    </>}
  </section>;
}
