import { beforeEach, describe, expect, it, vi } from 'vitest';
const llm = vi.hoisted(() => vi.fn());
vi.mock('./openai', () => ({ callGPT4: llm }));
import { validateResponse } from './response-validator';
beforeEach(() => { llm.mockReset(); });
describe('validator failure handling', () => {
  it('checks even a short assurance against the selected product, including qualified source claims', async () => {
    for (const description of ['', 'يدوم حتى ١٢ ساعة', 'لا يدوم ١٢ ساعة', 'للاستخدام اليومي']) {
      const result = await validateResponse({ response: 'العنبر يثبت ١٢ ساعة.', customerMessage: 'كم يدوم؟', intent: 'inquiring',
        productFacts: [{ name: 'العنبر', description }, { name: 'المسك', description: 'يدوم 12 ساعة' }] });
      expect(result.violations[0].rule).toBe('unsupported_specification');
      expect(result.correctedResponse).not.toMatch(/١٢|12/);
    }
    expect(llm).not.toHaveBeenCalled();
    llm.mockResolvedValue('{"violations":[]}');
    const supported = await validateResponse({ response: 'يدوم ١٢ ساعة.', customerMessage: 'كم يدوم؟', intent: 'inquiring',
      productFacts: [{ name: 'العنبر', description: 'يدوم 12 ساعة.' }] });
    expect(supported.passed).toBe(true);
    expect(llm).toHaveBeenCalledOnce();
  });
  it('does not return an unverified action when the correction provider fails', async () => {
    llm.mockRejectedValue(new Error('unavailable'));
    const result = await validateResponse({ response: 'تم إنشاء طلبك وتأكيد حجزك.', customerMessage: 'هل تم الطلب؟', intent: 'inquiring' });
    expect(result.passed).toBe(false); expect(result.correctedResponse).toContain('لم يتم تنفيذ');
  });
  it.each(['not json', '{invalid}', '{"wrong": []}', '{"violations": null}'])('does not treat invalid review output as a pass: %s', async output => {
    llm.mockResolvedValue(output);
    const result = await validateResponse({ response: 'هذه تفاصيل الخدمة المقترحة لتلبية احتياجك في التدريب.', customerMessage: 'ما تفاصيل الخدمة؟', intent: 'inquiring' });
    expect(result.passed).toBe(false); expect(result.correctedResponse).toContain('أتحقق');
  });
  it('rechecks a rewrite that repeats the forbidden action claim', async () => {
    llm.mockResolvedValue('تم إنشاء طلبك من جديد.');
    const result = await validateResponse({ response: 'تم إنشاء طلبك.', customerMessage: 'هل تم الطلب؟', intent: 'inquiring' });
    expect(result.correctedResponse).toContain('أتحقق');
  });
});
