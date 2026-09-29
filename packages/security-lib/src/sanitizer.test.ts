import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isValidIban, isValidLuhn, maskPii, Sanitizer } from './sanitizer';

describe('Sanitizer', () => {
    it('keeps the behaviour the demos rely on: card numbers and e-mails are masked', () => {
        // Characterisation of the original implementation (Luhn-valid PAN and e-mail).
        const raw = 'JIRA-COR-401: Expose API securely. User PII test: user@redbank.local 4111-1111-1111-1111';
        assert.equal(maskPii(raw), 'JIRA-COR-401: Expose API securely. User PII test: [REDACTED_EMAIL] [REDACTED_PAN]');
    });

    it('masks Luhn-valid PANs in any layout, and 4-4-4-4 formatted numbers even when the checksum fails', () => {
        assert.equal(maskPii('PAN 4111111111111111 ok'), 'PAN [REDACTED_PAN] ok');
        assert.equal(maskPii('PAN 5555 5555 5555 4444'), 'PAN [REDACTED_PAN]');
        assert.equal(maskPii('Amex 3782 822463 10005'), 'Amex [REDACTED_PAN]');
        // Test data with a broken checksum but unmistakable card formatting still must not leak.
        assert.equal(maskPii('DBA PAN: 4111-9999-9999-9999'), 'DBA PAN: [REDACTED_PAN]');
    });

    it('leaves ordinary long numbers alone, including Luhn-valid 13-digit timestamps', () => {
        const text = 'Ticket 1234567890123456 created at 20260928103000 for order 9876543210981 at 1727517600000';
        assert.equal(maskPii(text), text);
        // 9876543210987 is Luhn-valid but unformatted and 13 digits → not a card.
        assert.equal(maskPii('epoch 9876543210987'), 'epoch 9876543210987');
    });

    it('folds full-width digits and lower-case IBANs before matching, and stays linear on long inputs', () => {
        assert.equal(maskPii('PAN ４１１１１１１１１１１１１１１１'), 'PAN [REDACTED_PAN]');
        assert.equal(maskPii('iban ae07 0331 2345 6789 0123 456'), 'iban [REDACTED_IBAN]');
        const started = Date.now();
        maskPii('a'.repeat(200_000));
        assert.ok(Date.now() - started < 1_000, 'no quadratic blow-up on long alphanumeric runs');
    });

    it('masks IBANs only when the mod-97 check passes, and Emirates IDs by pattern', () => {
        assert.equal(maskPii('Pay to AE07 0331 2345 6789 0123 456 today'), 'Pay to [REDACTED_IBAN] today');
        assert.equal(maskPii('GB82WEST12345698765432'), '[REDACTED_IBAN]');
        assert.equal(maskPii('Not an IBAN: AE07 0331 2345 6789 0123 457'), 'Not an IBAN: AE07 0331 2345 6789 0123 457');
        assert.equal(maskPii('EID 784-1984-1234567-1 on file'), 'EID [REDACTED_EID] on file');
    });

    it('reports findings, is idempotent and can keep the last four digits', () => {
        const result = Sanitizer.redact('a@b.io 4111111111111111 c@d.io');
        assert.equal(result.redacted, true);
        assert.deepEqual(result.findings.sort((x, y) => x.type.localeCompare(y.type)), [{ type: 'EMAIL', count: 2 }, { type: 'PAN', count: 1 }]);
        assert.equal(maskPii(result.text), result.text);
        assert.equal(maskPii('4111111111111111', { keepPanLast4: true }), '[REDACTED_PAN:••••1111]');
        assert.equal(Sanitizer.redact('nothing sensitive').redacted, false);
    });

    it('deep-masks objects', () => {
        const masked = Sanitizer.maskObject({ ticket: 'X', contact: 'a@b.io', nested: [{ pan: '4111111111111111' }], count: 3 });
        assert.deepEqual(masked, { ticket: 'X', contact: '[REDACTED_EMAIL]', nested: [{ pan: '[REDACTED_PAN]' }], count: 3 });
    });

    it('exposes the checksum helpers', () => {
        assert.equal(isValidLuhn('4111111111111111'), true);
        assert.equal(isValidLuhn('4111111111111112'), false);
        assert.equal(isValidLuhn('12'), false);
        assert.equal(isValidIban('DE89 3704 0044 0532 0130 00'), true);
        assert.equal(isValidIban('DE89 3704 0044 0532 0130 01'), false);
    });
});
