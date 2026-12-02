import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  axiosPost: vi.fn(),
  axiosGet: vi.fn(),
}));

vi.mock('axios', () => ({
  default: {
    post: mocks.axiosPost,
    get: mocks.axiosGet,
  },
}));

import {
  GreenApiWhatsAppProvider,
  MetaCloudWhatsAppProvider,
  MockWhatsAppProvider,
  getWhatsAppProvider,
} from './providers';
import {
  normalizeGreenApiInboundEvent,
  normalizeMetaCloudInboundEvent,
} from './inbound-normalizer';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.axiosPost.mockResolvedValue({ status: 200, data: { messages: [{ id: 'wamid.out.1' }], idMessage: 'green.out.1' } });
  mocks.axiosGet.mockResolvedValue({ status: 200, data: { stateInstance: 'authorized' } });
});

describe('Phase 5.1 — WhatsAppProvider capabilities, Meta quote/typing/read, and Green typing/read', () => {
  it('exposes accurate capability matrices for green_api, meta_cloud, and mock providers', () => {
    const green = getWhatsAppProvider('green_api');
    const meta = getWhatsAppProvider('meta_cloud');
    const mock = getWhatsAppProvider('mock');

    expect(green).toBeInstanceOf(GreenApiWhatsAppProvider);
    expect(green.capabilities).toEqual({
      supportsGroups: true,
      supportsTyping: true,
      supportsReadReceipts: true,
      supportsQuotedReplies: true,
      supportsQrPairing: true,
      supportsPhonePairingCode: true,
      requiresTemplatesOutside24h: false,
    });

    expect(meta).toBeInstanceOf(MetaCloudWhatsAppProvider);
    expect(meta.capabilities).toEqual({
      supportsGroups: false,
      supportsTyping: true,
      supportsReadReceipts: true,
      supportsQuotedReplies: true,
      supportsQrPairing: false,
      supportsPhonePairingCode: false,
      requiresTemplatesOutside24h: true,
    });

    expect(mock).toBeInstanceOf(MockWhatsAppProvider);
    expect(mock.capabilities.requiresTemplatesOutside24h).toBe(false);
    expect(mock.capabilities.supportsQrPairing).toBe(false);
  });

  it('MetaCloudWhatsAppProvider.send includes context.message_id when quotedMessageId is provided', async () => {
    const meta = new MetaCloudWhatsAppProvider();
    const res = await meta.send(
      { provider: 'meta_cloud', instanceId: '1234567890', phoneNumberId: '1234567890', token: 'meta-secret-token' },
      { to: '966501234567', kind: 'text', text: 'أهلاً بك', quotedMessageId: 'wamid.inbound.99' },
    );

    expect(res.accepted).toBe(true);
    expect(res.providerMessageId).toBe('wamid.out.1');
    expect(mocks.axiosPost).toHaveBeenCalledTimes(1);
    const [, body] = mocks.axiosPost.mock.calls[0];
    expect(body).toMatchObject({
      messaging_product: 'whatsapp',
      to: '966501234567',
      context: { message_id: 'wamid.inbound.99' },
      type: 'text',
      text: { body: 'أهلاً بك' },
    });
  });

  it('MetaCloudWhatsAppProvider sends read receipt and typing_indicator with messageId', async () => {
    const meta = new MetaCloudWhatsAppProvider();
    const cfg = { provider: 'meta_cloud' as const, instanceId: '9876543210', phoneNumberId: '9876543210', token: 'meta-tok' };

    await meta.markRead(cfg, '966501234567', 'wamid.in.1');
    await meta.sendTyping(cfg, '966501234567', { messageId: 'wamid.in.2' });
    await meta.sendTyping(cfg, '966501234567'); // no messageId -> skipped safely

    expect(mocks.axiosPost).toHaveBeenCalledTimes(2);
    expect(mocks.axiosPost.mock.calls[0][1]).toEqual({
      messaging_product: 'whatsapp',
      status: 'read',
      message_id: 'wamid.in.1',
    });
    expect(mocks.axiosPost.mock.calls[1][1]).toEqual({
      messaging_product: 'whatsapp',
      status: 'read',
      message_id: 'wamid.in.2',
      typing_indicator: { type: 'text' },
    });
  });

  it('GreenApiWhatsAppProvider clamps sendTyping [1000..20000]ms, supports @lid, and sends readChat', async () => {
    const green = new GreenApiWhatsAppProvider();
    const cfg = {
      provider: 'green_api' as const,
      instanceId: '7105112233',
      token: 'green-token',
      apiUrl: 'https://api.green-api.com',
    };

    await green.sendTyping(cfg, '192837465@lid', { typingTimeMs: 45_000, typingType: 'recording' });
    await green.markRead(cfg, '966501234567', 'MSG-123');

    expect(mocks.axiosPost).toHaveBeenCalledTimes(2);
    expect(mocks.axiosPost.mock.calls[0][0]).toContain('/sendTyping/');
    expect(mocks.axiosPost.mock.calls[0][1]).toEqual({
      chatId: '192837465@lid',
      typingTime: 20_000,
      typingType: 'recording',
    });
    expect(mocks.axiosPost.mock.calls[1][0]).toContain('/readChat/');
    expect(mocks.axiosPost.mock.calls[1][1]).toEqual({
      chatId: '966501234567@c.us',
      idMessage: 'MSG-123',
    });
  });
});

describe('Phase 5.2 — Provider-neutral inbound normalizer', () => {
  it('normalizes Green API group & @lid quoted messages cleanly', () => {
    const groupEvent = normalizeGreenApiInboundEvent({
      instanceData: { idInstance: 7105999888 },
      idMessage: 'BAE512345',
      timestamp: 1730000000,
      senderData: {
        chatId: '120363000111222@g.us',
        sender: '966551112233@c.us',
        senderPN: '966551112233@c.us',
        senderName: 'سارة',
      },
      messageData: {
        typeMessage: 'quotedMessage',
        extendedTextMessageData: {
          text: 'بكم الباقة السنوية؟',
          stanzaId: 'ORIG-99',
          mentionedJidList: ['966500000001@c.us'],
        },
        quotedMessage: {
          stanzaId: 'ORIG-99',
          textMessage: 'عرض الباقات الجديدة',
        },
      },
    });

    expect(groupEvent).toEqual({
      provider: 'green_api',
      accountId: '7105999888',
      messageId: 'BAE512345',
      chatId: '120363000111222@g.us',
      senderId: '966551112233@c.us',
      senderPN: '966551112233@c.us',
      senderName: 'سارة',
      isGroup: true,
      isLid: false,
      timestamp: 1730000000,
      kind: 'text',
      text: 'بكم الباقة السنوية؟',
      quotedStanzaId: 'ORIG-99',
      quotedText: 'عرض الباقات الجديدة',
      mediaUrl: null,
      mimeType: null,
      fileName: null,
      caption: null,
      mentionedJids: ['966500000001@c.us'],
    });

    const lidEvent = normalizeGreenApiInboundEvent({
      instanceData: { idInstance: 7105999888 },
      idMessage: 'LID-MSG-1',
      senderData: {
        chatId: '551199887766@lid',
        sender: '551199887766@lid',
      },
      messageData: {
        typeMessage: 'imageMessage',
        fileMessageData: {
          downloadUrl: 'https://media.green-api.com/file.jpg',
          mimeType: 'image/jpeg',
          fileName: 'photo.jpg',
          caption: 'صورة المنتج',
        },
      },
    });

    expect(lidEvent.isLid).toBe(true);
    expect(lidEvent.isGroup).toBe(false);
    expect(lidEvent.kind).toBe('image');
    expect(lidEvent.text).toBe('صورة المنتج');
    expect(lidEvent.mediaUrl).toBe('https://media.green-api.com/file.jpg');
  });

  it('normalizes Meta Cloud voice, interactive, and quoted messages cleanly', () => {
    const voiceEvent = normalizeMetaCloudInboundEvent({
      phoneNumberId: '100200300400',
      contact: { wa_id: '966501234567', profile: { name: 'خالد' } },
      message: {
        id: 'wamid.voice.1',
        from: '966501234567',
        timestamp: '1730000500',
        type: 'audio',
        audio: { id: '998877', voice: true, mime_type: 'audio/ogg; codecs=opus' },
        context: { id: 'wamid.prev.5' },
      },
      mediaUrl: 'https://cdn.example.com/voice.ogg',
    });

    expect(voiceEvent).toMatchObject({
      provider: 'meta_cloud',
      accountId: '100200300400',
      messageId: 'wamid.voice.1',
      chatId: '966501234567',
      senderPN: '966501234567',
      senderName: 'خالد',
      isGroup: false,
      isLid: false,
      kind: 'voice',
      quotedStanzaId: 'wamid.prev.5',
      mediaUrl: 'https://cdn.example.com/voice.ogg',
      mimeType: 'audio/ogg; codecs=opus',
    });

    const groupInteractive = normalizeMetaCloudInboundEvent({
      phoneNumberId: '100200300400',
      message: {
        id: 'wamid.btn.2',
        from: '966501234567',
        group_id: '120363999@g.us',
        type: 'interactive',
        interactive: { button_reply: { id: 'yes', title: 'نعم أرغب' } },
      },
    });

    expect(groupInteractive.kind).toBe('interactive');
    expect(groupInteractive.text).toBe('نعم أرغب');
    expect(groupInteractive.isGroup).toBe(true);
  });
});
