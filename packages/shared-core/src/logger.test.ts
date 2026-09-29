import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ConsoleLogger } from './logger';

describe('ConsoleLogger', () => {
    it('applies the redactor to every line, including field values', () => {
        const lines: string[] = [];
        const log = new ConsoleLogger({
            level: 'debug',
            sink: (line) => lines.push(line),
            redactor: (text) => text.replace(/\b\d{16}\b/g, '[REDACTED_PAN]')
        });
        log.info('Card 4111111111111111 seen', { pan: '4111111111111111', agent: 'a1' });
        assert.equal(lines.length, 1);
        assert.doesNotMatch(lines[0], /4111111111111111/);
        assert.match(lines[0], /\[INFO\] Card \[REDACTED_PAN\] seen pan=\[REDACTED_PAN\] agent=a1/);
    });

    it('filters below the configured level and carries child context', () => {
        const lines: string[] = [];
        const log = new ConsoleLogger({ level: 'warn', sink: (line) => lines.push(line) }).child({ agent: 'agent3' });
        log.info('hidden');
        log.warn('shown');
        assert.deepEqual(lines, ['[WARN] shown agent=agent3']);
    });

    it('emits JSON records when asked', () => {
        const lines: string[] = [];
        const log = new ConsoleLogger({ level: 'info', format: 'json', sink: (line) => lines.push(line), now: () => new Date('2026-09-28T10:00:00Z') });
        log.error('boom', { error: new Error('bad') });
        assert.deepEqual(JSON.parse(lines[0]), { ts: '2026-09-28T10:00:00.000Z', level: 'error', msg: 'boom', error: { name: 'Error', message: 'bad' } });
    });
});
