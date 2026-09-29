import { z } from 'zod';

/**
 * Converts the subset of Zod used by the agents into JSON Schema (draft 2020-12
 * compatible). Two consumers:
 *   1. the system prompt, so the model sees the exact contract it must satisfy;
 *   2. servers that support schema-constrained decoding (`response_format: json_schema`).
 *
 * Deliberately small and dependency-free. Unknown Zod types degrade to `{}`
 * (accept anything) so that validation still happens in Zod, never here.
 */
export type JsonSchema = Record<string, unknown>;

export function zodToJsonSchema(schema: z.ZodTypeAny): JsonSchema {
    const description = schema.description;
    const result = convert(schema);
    if (description && typeof result === 'object') {
        return { ...result, description };
    }
    return result;
}

function convert(schema: z.ZodTypeAny): JsonSchema {
    if (schema instanceof z.ZodObject) {
        const shape = schema.shape as Record<string, z.ZodTypeAny>;
        const properties: Record<string, JsonSchema> = {};
        const required: string[] = [];
        for (const [key, value] of Object.entries(shape)) {
            properties[key] = zodToJsonSchema(value);
            if (!isOptional(value)) required.push(key);
        }
        const out: JsonSchema = { type: 'object', properties, additionalProperties: false };
        if (required.length > 0) out.required = required;
        return out;
    }
    if (schema instanceof z.ZodString) {
        const out: JsonSchema = { type: 'string' };
        for (const check of schema._def.checks) {
            if (check.kind === 'min') out.minLength = check.value;
            if (check.kind === 'max') out.maxLength = check.value;
            if (check.kind === 'regex') out.pattern = check.regex.source;
            if (check.kind === 'email') out.format = 'email';
            if (check.kind === 'url') out.format = 'uri';
            if (check.kind === 'uuid') out.format = 'uuid';
            if (check.kind === 'datetime') out.format = 'date-time';
        }
        return out;
    }
    if (schema instanceof z.ZodNumber) {
        const out: JsonSchema = { type: 'number' };
        for (const check of schema._def.checks) {
            if (check.kind === 'int') out.type = 'integer';
            if (check.kind === 'min') out[check.inclusive ? 'minimum' : 'exclusiveMinimum'] = check.value;
            if (check.kind === 'max') out[check.inclusive ? 'maximum' : 'exclusiveMaximum'] = check.value;
        }
        return out;
    }
    if (schema instanceof z.ZodBoolean) return { type: 'boolean' };
    if (schema instanceof z.ZodNull) return { type: 'null' };
    if (schema instanceof z.ZodLiteral) {
        const value: unknown = schema.value;
        return { const: value, type: jsonTypeOf(value) };
    }
    if (schema instanceof z.ZodEnum) {
        return { type: 'string', enum: [...(schema.options as readonly string[])] };
    }
    if (schema instanceof z.ZodNativeEnum) {
        return { enum: Object.values(schema.enum as Record<string, unknown>) };
    }
    if (schema instanceof z.ZodArray) {
        const out: JsonSchema = { type: 'array', items: zodToJsonSchema(schema.element) };
        if (schema._def.minLength) out.minItems = schema._def.minLength.value;
        if (schema._def.maxLength) out.maxItems = schema._def.maxLength.value;
        return out;
    }
    if (schema instanceof z.ZodRecord) {
        return { type: 'object', additionalProperties: zodToJsonSchema(schema.valueSchema) };
    }
    if (schema instanceof z.ZodUnion) {
        const options = schema.options as z.ZodTypeAny[];
        const literals = options.every((option) => option instanceof z.ZodLiteral);
        if (literals) {
            const values = options.map((option) => (option as z.ZodLiteral<unknown>).value);
            const types = Array.from(new Set(values.map(jsonTypeOf)));
            return { enum: values, ...(types.length === 1 ? { type: types[0] } : {}) };
        }
        return { anyOf: options.map(zodToJsonSchema) };
    }
    if (schema instanceof z.ZodDiscriminatedUnion) {
        const options = schema.options as z.ZodTypeAny[];
        return { oneOf: options.map(zodToJsonSchema) };
    }
    if (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable) {
        const inner = zodToJsonSchema(schema.unwrap());
        if (schema instanceof z.ZodNullable) {
            return { anyOf: [inner, { type: 'null' }] };
        }
        return inner;
    }
    if (schema instanceof z.ZodDefault) {
        return { ...zodToJsonSchema(schema.removeDefault()), default: schema._def.defaultValue() };
    }
    if (schema instanceof z.ZodEffects) {
        return zodToJsonSchema(schema.innerType());
    }
    if (schema instanceof z.ZodBranded) {
        return zodToJsonSchema(schema.unwrap());
    }
    if (schema instanceof z.ZodReadonly || schema instanceof z.ZodCatch) {
        return zodToJsonSchema(schema._def.innerType);
    }
    if (schema instanceof z.ZodLazy) {
        return zodToJsonSchema(schema.schema);
    }
    if (schema instanceof z.ZodTuple) {
        const items = (schema.items as z.ZodTypeAny[]).map(zodToJsonSchema);
        return { type: 'array', prefixItems: items, minItems: items.length, maxItems: items.length };
    }
    // ZodAny, ZodUnknown and anything exotic: accept anything, Zod still validates at runtime.
    return {};
}

function isOptional(schema: z.ZodTypeAny): boolean {
    return schema.isOptional();
}

function jsonTypeOf(value: unknown): string {
    if (value === null) return 'null';
    if (Array.isArray(value)) return 'array';
    switch (typeof value) {
        case 'string':
            return 'string';
        case 'number':
            return Number.isInteger(value) ? 'integer' : 'number';
        case 'boolean':
            return 'boolean';
        default:
            return 'object';
    }
}
