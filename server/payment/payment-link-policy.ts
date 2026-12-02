import { createHash } from 'node:crypto';
import { majorToMinor } from '../../shared/product-money';

export { getPaymentLinkAvailability } from '../../shared/payment-link-availability';
export type { PaymentLinkAvailability, PaymentLinkState } from '../../shared/payment-link-availability';

export function halalasToTapAmount(amountInHalalas: number): number {
  if (!Number.isSafeInteger(amountInHalalas) || amountInHalalas < 100) {
    throw new Error('Payment amount must be a safe integer of at least 100 halalas');
  }
  return Number((amountInHalalas / 100).toFixed(2));
}

const GCC_COUNTRY_RULES: Array<{ code: string; pattern: RegExp }> = [
  { code: '966', pattern: /^5\d{8}$/ },
  { code: '971', pattern: /^5\d{8}$/ },
  { code: '965', pattern: /^[569]\d{7}$/ },
  { code: '974', pattern: /^[3567]\d{7}$/ },
  { code: '973', pattern: /^[36]\d{7}$/ },
  { code: '968', pattern: /^[79]\d{7}$/ },
];

export function normalizeGccPhone(phone: string): {
  countryCode: string;
  nationalNumber: string;
  e164: string;
} {
  let digits = String(phone || '').replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  for (const rule of GCC_COUNTRY_RULES) {
    if (digits.startsWith(rule.code)) {
      const national = digits.slice(rule.code.length).replace(/^0+/, '');
      if (rule.pattern.test(national)) {
        return {
          countryCode: rule.code,
          nationalNumber: national,
          e164: `+${rule.code}${national}`,
        };
      }
      throw new Error('Invalid GCC mobile number');
    }
  }
  const saudiLocal = digits.startsWith('0') ? digits.slice(1) : digits;
  if (/^5\d{8}$/.test(saudiLocal)) {
    return {
      countryCode: '966',
      nationalNumber: saudiLocal,
      e164: `+966${saudiLocal}`,
    };
  }
  throw new Error('Invalid Saudi mobile number');
}

export function normalizeSaudiPhone(phone: string): string {
  return normalizeGccPhone(phone).nationalNumber;
}

export function readPaymentLinkContext(metadata: string | null | undefined): {
  paymentLinkId: number | null;
  conversationId: number | null;
} {
  const empty = { paymentLinkId: null, conversationId: null };
  if (!metadata) return empty;
  try {
    const parsed = JSON.parse(metadata);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return empty;
    const positiveInteger = (value: unknown) => {
      const candidate = typeof value === 'number' ? value : Number(value);
      return Number.isSafeInteger(candidate) && candidate > 0 ? candidate : null;
    };
    return {
      paymentLinkId: positiveInteger(parsed.paymentLinkId),
      conversationId: positiveInteger(parsed.conversationId),
    };
  } catch {
    return empty;
  }
}

export function readPaymentLinkId(metadata: string | null | undefined): number | null {
  return readPaymentLinkContext(metadata).paymentLinkId;
}

export function buildTapCheckoutIdempotentReference(
  paymentLinkId: number,
  checkoutAttemptId: string,
): string {
  if (!Number.isSafeInteger(paymentLinkId) || paymentLinkId <= 0) {
    throw new Error('Invalid payment link identity');
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(checkoutAttemptId)) {
    throw new Error('Invalid checkout attempt identity');
  }
  const digest = createHash('sha256')
    .update(`sari:tap-checkout:v1:${paymentLinkId}:${checkoutAttemptId.toLowerCase()}`)
    .digest('hex');
  return `sari_pl_${digest}`;
}

export interface TapCheckoutChargeExpectation {
  amountInHalalas: number;
  currency: string;
  testMode: boolean;
}

export interface ValidatedTapCheckoutCharge {
  id: string;
  paymentUrl: string;
  expiresInMs: number | null;
}

export function validateTapCheckoutCharge(
  value: unknown,
  expected: TapCheckoutChargeExpectation,
): ValidatedTapCheckoutCharge | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const charge = value as Record<string, any>;
  const id = typeof charge.id === 'string' ? charge.id.trim() : '';
  if (!/^chg_[A-Za-z0-9_-]{3,250}$/.test(id)) return null;
  if (charge.status !== 'INITIATED') return null;
  if (charge.currency !== expected.currency) return null;
  if (!Number.isFinite(charge.amount)) return null;
  try { if (majorToMinor(charge.amount) !== expected.amountInHalalas) return null; }
  catch { return null; }
  if (typeof charge.live_mode !== 'boolean' || charge.live_mode !== !expected.testMode) return null;

  const paymentUrl = typeof charge.transaction?.url === 'string' ? charge.transaction.url.trim() : '';
  try {
    const parsedUrl = new URL(paymentUrl);
    const hostname = parsedUrl.hostname.toLowerCase();
    if (parsedUrl.protocol !== 'https:' || parsedUrl.username || parsedUrl.password) return null;
    if (hostname !== 'tap.company' && !hostname.endsWith('.tap.company')) return null;
  } catch {
    return null;
  }

  const rawExpiry = charge.transaction?.expiry?.period;
  const rawExpiryType = charge.transaction?.expiry?.type;
  const expiryUnitMs = rawExpiryType === 'MINUTE'
    ? 60_000
    : rawExpiryType === 'HOUR'
      ? 3_600_000
      : rawExpiryType === 'DAY'
        ? 86_400_000
        : null;
  const expiresInMs = expiryUnitMs && Number.isFinite(rawExpiry) && rawExpiry > 0
    && Number(rawExpiry) * expiryUnitMs <= 7 * 86_400_000
    ? Number(rawExpiry) * expiryUnitMs
    : null;
  return { id, paymentUrl, expiresInMs };
}

export function tapKeyMatchesMode(secretKey: string, testMode: boolean): boolean {
  const normalized = secretKey.trim().toLowerCase();
  if (!normalized || normalized.includes('*')) return false;
  if (testMode) return normalized.startsWith('sk_test_');
  return normalized.startsWith('sk_live_');
}

export function tapPublicKeyMatchesMode(publicKey: string, testMode: boolean): boolean {
  const normalized = publicKey.trim().toLowerCase();
  if (!normalized || normalized.includes('*')) return false;
  if (testMode) return normalized.startsWith('pk_test_');
  return normalized.startsWith('pk_live_');
}

export interface TapPaymentSettingsState {
  tapEnabled: number | boolean | null;
  tapPublicKey?: string | null;
  tapSecretKey?: string | null;
  tapTestMode: number | boolean | null;
  isVerified: number | boolean | null;
  lastVerifiedAt?: string | Date | null;
}

export function hasVerifiedTapCredentials(settings: TapPaymentSettingsState): boolean {
  const testMode = Boolean(settings.tapTestMode);
  return Boolean(settings.isVerified)
    && tapPublicKeyMatchesMode(settings.tapPublicKey ?? '', testMode)
    && tapKeyMatchesMode(settings.tapSecretKey ?? '', testMode);
}

export function isTapPaymentReady(settings: TapPaymentSettingsState): boolean {
  return Boolean(settings.tapEnabled) && hasVerifiedTapCredentials(settings);
}

export function toMerchantPaymentSettingsView<T extends TapPaymentSettingsState & {
  autoSendPaymentLink?: number | boolean | null;
  paymentLinkMessage?: string | null;
  defaultCurrency?: string | null;
}>(settings: T) {
  const credentialsVerified = hasVerifiedTapCredentials(settings);

  return {
    // Never spread a stored record here: it includes a decrypted webhook secret,
    // and future columns must not become public without an explicit decision.
    tapEnabled: settings.tapEnabled,
    tapPublicKey: settings.tapPublicKey,
    tapTestMode: settings.tapTestMode,
    autoSendPaymentLink: settings.autoSendPaymentLink,
    paymentLinkMessage: settings.paymentLinkMessage,
    defaultCurrency: settings.defaultCurrency,
    // A presence bit lets the UI preserve an existing secret without receiving
    // even a masked fragment that could be mistaken for a writable credential.
    hasTapSecretKey: Boolean(settings.tapSecretKey?.trim()),
    isVerified: credentialsVerified ? 1 : 0,
    credentialsVerified,
    isReadyForPayments: Boolean(settings.tapEnabled) && credentialsVerified,
    lastVerifiedAt: credentialsVerified ? settings.lastVerifiedAt ?? null : null,
  };
}

export function maskSecret(secret: string): string {
  if (secret.length <= 8) return '********';
  return `${secret.slice(0, 4)}****${secret.slice(-4)}`;
}
