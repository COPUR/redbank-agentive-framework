/**
 * PII sanitiser: the "top bread" of the Deterministic Sandwich.
 *
 * Everything that may reach a model prompt or a log line passes through
 * `Sanitizer.maskPii`. Detection is validated where a checksum exists (Luhn
 * for card numbers, mod-97 for IBANs) so that ordinary numbers such as ticket
 * ids or timestamps are not mangled.
 */
export type PiiType = 'PAN' | 'IBAN' | 'EMIRATES_ID' | 'EMAIL';

export interface SanitizerOptions {
    /** Keep the last four digits of a card number visible: `[REDACTED_PAN:••••4444]`. Default false. */
    keepPanLast4?: boolean;
}

export interface RedactionFinding {
    type: PiiType;
    count: number;
}

export interface RedactionResult {
    text: string;
    findings: RedactionFinding[];
    /** True when at least one value was masked. */
    redacted: boolean;
}

const EMIRATES_ID = /\b784[- ]?\d{4}[- ]?\d{7}[- ]?\d\b/g;
const IBAN_CANDIDATE = /\b[A-Za-z]{2}\d{2}(?:[ -]?[A-Za-z0-9]{4}){2,7}(?:[ -]?[A-Za-z0-9]{1,4})?\b/g;
// 13–19 digits with optional separators. Unformatted 13-digit numbers are excluded below:
// they are almost always timestamps or ids, and 13-digit cards are legacy.
const PAN_CANDIDATE = /\b(?:\d[ -]?){12,18}\d\b/g;
const FORMATTED_CARD = /^\d{4}[ -]\d{4}[ -]\d{4}[ -]\d{4}$/;
// Bounded quantifiers keep the scan linear on long alphanumeric runs (RFC 5321 limits).
const EMAIL = /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,24}/g;

export class Sanitizer {
    /** Convenience wrapper returning only the masked text. */
    static maskPii(text: string, options: SanitizerOptions = {}): string {
        return Sanitizer.redact(text, options).text;
    }

    /** Masks PII and reports what was found, for audit trails. */
    static redact(text: string, options: SanitizerOptions = {}): RedactionResult {
        const counts = new Map<PiiType, number>();
        const bump = (type: PiiType) => counts.set(type, (counts.get(type) ?? 0) + 1);

        // NFKC folds full-width digits and letters so that "４１１１…" cannot slip past the patterns.
        let out = text.normalize('NFKC').replace(EMIRATES_ID, () => {
            bump('EMIRATES_ID');
            return '[REDACTED_EID]';
        });

        out = out.replace(IBAN_CANDIDATE, (candidate) => {
            if (!isValidIban(candidate)) return candidate;
            bump('IBAN');
            return '[REDACTED_IBAN]';
        });

        out = out.replace(PAN_CANDIDATE, (candidate) => {
            const digits = candidate.replace(/\D/g, '');
            const formatted = FORMATTED_CARD.test(candidate);
            // Plain 13-digit runs (epoch-millisecond timestamps, ids) are not treated as cards.
            if (digits.length < 14 && !/[ -]/.test(candidate)) return candidate;
            // Mask when the checksum holds, or when the value is written in the unmistakable
            // 4-4-4-4 card layout (test data and typos still must not leak).
            if (!isValidLuhn(digits) && !formatted) return candidate;
            bump('PAN');
            return options.keepPanLast4 ? `[REDACTED_PAN:••••${digits.slice(-4)}]` : '[REDACTED_PAN]';
        });

        out = out.replace(EMAIL, () => {
            bump('EMAIL');
            return '[REDACTED_EMAIL]';
        });

        const findings = Array.from(counts.entries()).map(([type, count]) => ({ type, count }));
        return { text: out, findings, redacted: findings.length > 0 };
    }

    /** Deep-masks every string inside a JSON-like value. Non-string leaves are returned unchanged. */
    static maskObject<T>(value: T, options: SanitizerOptions = {}): T {
        if (typeof value === 'string') return Sanitizer.maskPii(value, options) as unknown as T;
        if (Array.isArray(value)) return value.map((item) => Sanitizer.maskObject(item, options)) as unknown as T;
        if (value && typeof value === 'object') {
            const out: Record<string, unknown> = {};
            for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
                out[key] = Sanitizer.maskObject(item, options);
            }
            return out as T;
        }
        return value;
    }
}

/** Convenience function form, e.g. for wiring as a logger redactor. */
export function maskPii(text: string, options?: SanitizerOptions): string {
    return Sanitizer.maskPii(text, options);
}

/** Luhn checksum (ISO/IEC 7812-1) for 12–19 digit card numbers. */
export function isValidLuhn(digits: string): boolean {
    if (!/^\d{12,19}$/.test(digits)) return false;
    let sum = 0;
    let double = false;
    for (let i = digits.length - 1; i >= 0; i -= 1) {
        let digit = digits.charCodeAt(i) - 48;
        if (double) {
            digit *= 2;
            if (digit > 9) digit -= 9;
        }
        sum += digit;
        double = !double;
    }
    return sum % 10 === 0;
}

/** IBAN mod-97 check (ISO 13616). Accepts spaces or dashes as separators. */
export function isValidIban(candidate: string): boolean {
    const iban = candidate.replace(/[\s-]/g, '').toUpperCase();
    if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(iban)) return false;
    const rearranged = iban.slice(4) + iban.slice(0, 4);
    let remainder = 0;
    for (const char of rearranged) {
        const value = /[A-Z]/.test(char) ? (char.charCodeAt(0) - 55).toString() : char;
        for (const digit of value) {
            remainder = (remainder * 10 + (digit.charCodeAt(0) - 48)) % 97;
        }
    }
    return remainder === 1;
}
