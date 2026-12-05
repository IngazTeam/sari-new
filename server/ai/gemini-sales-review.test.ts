import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { aiPriceCardInput } from '../../shared/ai-price-contract';
import { buildAiCapabilityManifest } from '../../shared/ai-capabilities';

const mock = vi.hoisted(() => ({ runtime: vi.fn(), budget: vi.fn(), gateway: vi.fn() }));
vi.mock('./zahypi-client', () => ({ resolveZahyPiRuntimeConfig: mock.runtime, requestZahyPiChat: mock.gateway,
  getOptionalZahyPiRequestContext: () => undefined }));
vi.mock('./budget-ledger', async original => ({ ...(await original<typeof import('./budget-ledger')>()), withAiBudget: mock.budget }));
import { callGPT4 } from './openai';

const messages = [{ role: 'user' as const, content: 'غالي' }];
const request = (taskType: string) => callGPT4(messages, { merchantId: 91, taskType, noRetry: true });
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('SARI_GEMINI_SALES_REVIEW', 'true');
  vi.stubEnv('GEMINI_API_KEY', 'fixture-google');
  vi.stubEnv('GEMINI_REVIEW_MODEL', 'gemini-fixture');
  mock.runtime.mockResolvedValue({ provider: 'openai', enabled: true });
  vi.stubEnv('OPENAI_API_KEY', 'fixture-openai');
  mock.budget.mockImplementation(async (_input, operation) => operation({ requestId: 'fixture-id' }));
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ choices: [{ message: { content: 'fixture response' } }],
    usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } })));
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

it('sends only critique to Google and binds provider, merchant, model and cost to that call', async () => {
  await request('sari.customer.intent');
  await request('sari.reply');
  await request('sari.response.critique');
  const calls = vi.mocked(fetch).mock.calls;
  expect(calls.map(([url]) => new URL(String(url)).host)).toEqual([
    'api.openai.com', 'api.openai.com', 'generativelanguage.googleapis.com',
  ]);
  expect(calls[2][1]).toMatchObject({ redirect: 'error', headers: { Authorization: 'Bearer fixture-google' } });
  expect(JSON.parse(String(calls[2][1]?.body))).toMatchObject({ model: 'gemini-fixture', messages });
  expect(mock.budget.mock.calls[2][0]).toMatchObject({ merchantId: 91, model: 'gemini-fixture', provider: 'gemini', taskType: 'sari.response.critique' });
  expect(calls[0][1]?.headers).toMatchObject({ Authorization: 'Bearer fixture-openai' });
  expect(calls[1][1]?.headers).toMatchObject({ Authorization: 'Bearer fixture-openai' });
  expect(mock.gateway).not.toHaveBeenCalled();
});
it.each(['GEMINI_API_KEY', 'GEMINI_REVIEW_MODEL'])('blocks missing %s before network or reservation', async key => {
  vi.stubEnv(key, '');
  await expect(request('sari.response.critique')).rejects.toThrow('incomplete');
  expect(fetch).not.toHaveBeenCalled();
  expect(mock.budget).not.toHaveBeenCalled();
});
it.each([{ provider: 'openai', enabled: false }, { provider: 'zahypi', enabled: true }])('honors the approved central route %j', async config => {
  mock.runtime.mockResolvedValue(config);
  await expect(request('sari.response.critique')).rejects.toThrow();
  expect(mock.gateway).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});
it('does not send the same review to a second provider on a Google error', async () => {
  vi.mocked(fetch).mockResolvedValue(new Response(null, { status: 503 }));
  await expect(request('sari.response.critique')).rejects.toThrow('503');
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(mock.gateway).not.toHaveBeenCalled();
});
it('honors an exhausted budget before transport', async () => {
  mock.budget.mockRejectedValue(Error('budget_exceeded'));
  await expect(request('sari.response.critique')).rejects.toThrow('budget_exceeded');
  expect(fetch).not.toHaveBeenCalled();
});
it('supports a separately priced reviewer and identifies it in the capability manifest', () => {
  expect(aiPriceCardInput.safeParse({ provider: 'gemini', model: 'gemini-fixture', enabled: true, version: 'fixture',
    inputUsdPerMillion: 1, outputUsdPerMillion: 1, flatUsd: 0, maxInputTokens: 20000 }).success).toBe(true);
  const manifest = buildAiCapabilityManifest({ enabled: true, textProvider: 'openai', textModel: 'fixture',
    openaiCredential: 'configured', zahypiCredential: 'missing', geminiReview: { model: 'gemini-fixture', hasKey: true } });
  expect(manifest.mode).toBe('openai_gemini');
  expect(manifest.rows).toContainEqual({ capability: 'salesReview', provider: 'gemini', model: 'gemini-fixture', state: 'configured' });
});

it('shows the same blocked text routes in the admin view as the runtime when a gateway conflicts', () => {
  const manifest = buildAiCapabilityManifest({ enabled: true, textProvider: 'zahypi', textModel: 'fixture',
    openaiCredential: 'configured', zahypiCredential: 'configured', geminiReview: { model: 'gemini-fixture', hasKey: true } });
  expect(manifest.mode).toBe('provider_conflict');
  expect(manifest.rows.filter(row => row.state === 'disabled').map(row => row.capability)).toEqual(['text', 'structured', 'salesReview']);
});
