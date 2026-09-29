import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { z } from 'zod';
import { zodToJsonSchema } from './json_schema';

describe('zodToJsonSchema', () => {
    it('converts objects with required/optional fields, enums, literal unions, arrays and numeric bounds', () => {
        const schema = z.object({
            name: z.string().min(1).describe('Service name'),
            confidence: z.number().min(0).max(1),
            count: z.number().int().nonnegative(),
            ring: z.enum(['ADOPT', 'HOLD']),
            score: z.union([z.literal(1), z.literal(2), z.literal(3)]),
            tags: z.array(z.string()).min(1),
            note: z.string().optional(),
            active: z.boolean().default(true),
            nested: z.object({ ok: z.boolean() }).nullable()
        });

        const json = zodToJsonSchema(schema);

        assert.equal(json.type, 'object');
        assert.equal(json.additionalProperties, false);
        assert.deepEqual(json.required, ['name', 'confidence', 'count', 'ring', 'score', 'tags', 'nested']);
        const properties = json.properties as Record<string, Record<string, unknown>>;
        assert.deepEqual(properties.name, { type: 'string', minLength: 1, description: 'Service name' });
        assert.deepEqual(properties.confidence, { type: 'number', minimum: 0, maximum: 1 });
        assert.deepEqual(properties.count, { type: 'integer', minimum: 0 });
        assert.deepEqual(properties.ring, { type: 'string', enum: ['ADOPT', 'HOLD'] });
        assert.deepEqual(properties.score, { enum: [1, 2, 3], type: 'integer' });
        assert.deepEqual(properties.tags, { type: 'array', items: { type: 'string' }, minItems: 1 });
        assert.deepEqual(properties.note, { type: 'string' });
        assert.deepEqual(properties.active, { type: 'boolean', default: true });
        assert.deepEqual(properties.nested, { anyOf: [{ type: 'object', properties: { ok: { type: 'boolean' } }, additionalProperties: false, required: ['ok'] }, { type: 'null' }] });
    });

    it('degrades unknown types to an open schema instead of throwing', () => {
        const json = zodToJsonSchema(z.object({ anything: z.any(), record: z.record(z.number()) }));
        const properties = json.properties as Record<string, Record<string, unknown>>;
        assert.deepEqual(properties.anything, {});
        assert.deepEqual(properties.record, { type: 'object', additionalProperties: { type: 'number' } });
    });
});
