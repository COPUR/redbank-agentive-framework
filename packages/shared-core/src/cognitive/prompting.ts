import type { ZodError, ZodIssue } from 'zod';
import type { OutputIssue } from '../errors';
import type { ChatMessage } from '../ports/llm';
import type { JsonSchema } from '../schema/json_schema';

/**
 * Prompt construction for the Deterministic Sandwich: the model is only ever
 * asked for a JSON object that satisfies a published schema. Everything else
 * (side effects, business rules) is executed by deterministic code.
 */
export function buildJsonSystemPrompt(schemaName: string, schema: JsonSchema, instructions?: string, prefill?: string, context?: string): string {
    const preamble = [
        'You are a component inside a regulated core-banking engineering system.',
        instructions?.trim(),
        `Respond with exactly one JSON object named "${schemaName}" that conforms to the JSON Schema below.`,
        'Rules: output only the JSON object; no prose, no markdown fences, no comments, no trailing text.',
        'Never invent card numbers, IBANs, emails or other personal data.',
        'Use only names, references and figures that appear in the request, in the domain knowledge above, or in the schema; do not invent them.'
    ].filter((line): line is string => Boolean(line));
    // The prefill is the stable, domain-wide prefix: it comes first so that prefix caching
    // (vLLM automatic prefix caching, SGLang RadixAttention) reuses it across requests.
    // Request-specific context (the vocabulary matched to this request) comes last, after
    // the schema, so the shared prefix stays as long as possible.
    const head = prefill?.trim() ? `${prefill.trim()}\n\n---\n\n` : '';
    const tail = context?.trim() ? `\n\n---\n\n${context.trim()}` : '';
    return `${head}${preamble.join('\n')}\n\nJSON Schema:\n${JSON.stringify(schema, null, 2)}${tail}`;
}

/**
 * The self-healing step: append the rejected output and a precise description
 * of why it was rejected, then ask for a corrected object.
 */
export function amendMessagesWithError(messages: ChatMessage[], rawOutput: string, issues: OutputIssue[], attempt: number): ChatMessage[] {
    const issueLines = issues.map((issue) => `- ${issue.path || '(root)'}: ${issue.message}`).join('\n');
    return [
        ...messages,
        { role: 'assistant', content: rawOutput.slice(0, 4_000) },
        {
            role: 'user',
            content:
                `Your previous response (attempt ${attempt}) was rejected by the validator:\n${issueLines}\n` +
                'Return the corrected JSON object only. Do not repeat the mistake, do not add commentary.'
        }
    ];
}

/**
 * Models occasionally wrap JSON in fences or add a sentence before it. Extract
 * the most plausible JSON object without being lenient about its content.
 */
export function extractJsonCandidate(text: string): string {
    let candidate = text.trim();
    const fenced = candidate.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced) candidate = fenced[1].trim();
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start !== -1 && end !== -1 && end > start) {
        candidate = candidate.slice(start, end + 1);
    }
    return candidate;
}

export function summariseZodError(error: ZodError, limit = 8): OutputIssue[] {
    return error.issues.slice(0, limit).map((issue) => ({
        path: issue.path.join('.'),
        message: describeIssue(issue)
    }));
}

/** Zod's default text for literal unions is just "Invalid input"; tell the model what would have been accepted. */
function describeIssue(issue: ZodIssue): string {
    if (issue.code === 'invalid_union') {
        const accepted = new Set<string>();
        for (const unionError of issue.unionErrors) {
            for (const inner of unionError.issues) {
                if (inner.code === 'invalid_literal') accepted.add(JSON.stringify(inner.expected));
                else if (inner.code === 'invalid_type') accepted.add(inner.expected);
            }
        }
        return accepted.size > 0 ? `Invalid value; expected one of ${Array.from(accepted).join(' | ')}` : issue.message;
    }
    if (issue.code === 'invalid_enum_value') {
        return `Invalid enum value; expected one of ${issue.options.map((option) => JSON.stringify(option)).join(' | ')}`;
    }
    return issue.message;
}

export function syntaxIssue(error: unknown): OutputIssue[] {
    const message = error instanceof Error ? error.message : String(error);
    return [{ path: '(json)', message: `Not valid JSON: ${message}` }];
}
