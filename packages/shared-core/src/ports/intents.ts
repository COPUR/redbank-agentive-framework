import { z } from 'zod';

/**
 * Port: hand an accepted intent from the agent gateway to the orchestration layer.
 *
 * Adapters:
 *   - `InMemoryIntentDispatcher` (agent-gateway, mock mode) records the envelope and returns a workflow id
 *   - Orchestrator client         target adapter (HTTP/Kafka to temporal-orchestrator), see docs
 */

/** Media types an intent may carry as attachments: images for vision-capable agents, text for the prompt firewall and the agents' prompts. */
export const IMAGE_ATTACHMENT_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;
export const TEXT_ATTACHMENT_TYPES = ['text/plain', 'text/markdown', 'application/json'] as const;
export const INTENT_ATTACHMENT_TYPES = [...IMAGE_ATTACHMENT_TYPES, ...TEXT_ATTACHMENT_TYPES] as const;
export type IntentAttachmentType = (typeof INTENT_ATTACHMENT_TYPES)[number];

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/**
 * A multimodal input submitted with an intent: an architecture diagram, a
 * screenshot, a requirements document. Always inline base64 — the fleet never
 * fetches URLs on a caller's behalf (no egress, no SSRF).
 */
export const IntentAttachmentSchema = z.object({
    name: z.string().min(1).max(200),
    mimeType: z.enum(INTENT_ATTACHMENT_TYPES),
    /** Base64 content (standard alphabet, padding optional). */
    data: z.string().min(1).regex(BASE64, 'attachment data must be base64'),
    /** What the attachment shows; goes through the prompt firewall like the payload. */
    description: z.string().max(500).optional()
});
export type IntentAttachment = z.infer<typeof IntentAttachmentSchema>;

export function isImageAttachment(attachment: Pick<IntentAttachment, 'mimeType'>): boolean {
    return (IMAGE_ATTACHMENT_TYPES as readonly string[]).includes(attachment.mimeType);
}

export function isTextAttachment(attachment: Pick<IntentAttachment, 'mimeType'>): boolean {
    return (TEXT_ATTACHMENT_TYPES as readonly string[]).includes(attachment.mimeType);
}

/** Decoded size in bytes of a base64 payload, without decoding it. */
export function base64Bytes(data: string): number {
    const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
    return Math.floor((data.length * 3) / 4) - padding;
}

/** UTF-8 text of a text attachment (`undefined` for images). */
export function attachmentText(attachment: IntentAttachment): string | undefined {
    if (!isTextAttachment(attachment)) return undefined;
    return Buffer.from(attachment.data, 'base64').toString('utf8');
}

export interface IntentEnvelope {
    intentId: string;
    /** Intent name, e.g. `Provision_Sovereign_Ledger`. */
    intent: string;
    payload: unknown;
    /** Multimodal inputs accepted with the payload (validated and inspected by the gateway). */
    attachments?: IntentAttachment[];
    submittedBy: {
        /** JWK thumbprint of the DPoP key that signed the request, when present. */
        jkt?: string;
        subject?: string;
    };
    receivedAt: string;
}

export interface DispatchResult {
    accepted: boolean;
    workflowId?: string;
    reason?: string;
}

export interface IntentDispatcher {
    readonly name: string;
    dispatch(envelope: IntentEnvelope): Promise<DispatchResult>;
}
