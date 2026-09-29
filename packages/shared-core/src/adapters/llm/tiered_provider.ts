import { LlmTransportError } from '../../errors';
import type { Logger } from '../../logger';
import { metrics } from '../../metrics';
import { countImages, messageText, type ChatMessage, type CompletionRequest, type CompletionResult, type LlmProvider, type ModelTier } from '../../ports/llm';

const cloudRequests = metrics.counter('inference_cloud_requests_total', 'Requests sent to the external escalation tier', ['agent', 'outcome']);

export interface TieredLlmProviderOptions {
    /** Serves `guard`, `slm`, `llm` and `vision`: the local engine (vLLM, SGLang) or the scripted provider. */
    local: LlmProvider;
    /** Serves `cloud`; absent = the tier is not available and escalation is skipped. */
    cloud?: LlmProvider;
    /**
     * Applied to every text part of every message before it leaves for the cloud tier
     * (the PII masker of security-lib). Required when a cloud provider is configured.
     */
    redactor?: (text: string) => string;
    logger?: Logger;
}

/**
 * Local-first inference (ADR 0013). Every tier but `cloud` goes to the local
 * engine. The `cloud` tier exists for one purpose — the escalation step of
 * `CognitiveClient` when the local tiers could not produce a grounded, valid
 * answer — and it is fenced:
 *
 *   - unavailable unless a cloud provider was configured (`CLOUD_LLM_ALLOWED=true`)
 *   - every text part is passed through the redactor; a request without a redactor is refused
 *   - images never leave: a multimodal request to the cloud tier is refused
 *   - every request is counted (`inference_cloud_requests_total`) and logged at warn level
 */
export class TieredLlmProvider implements LlmProvider {
    readonly name: string;

    constructor(private readonly options: TieredLlmProviderOptions) {
        this.name = options.cloud ? `tiered(${options.local.name} → ${options.cloud.name})` : `tiered(${options.local.name})`;
        if (options.cloud && !options.redactor) throw new Error('TieredLlmProvider: a cloud provider needs a redactor for the text that leaves the bank');
    }

    supportsTier(tier: ModelTier): boolean {
        if (tier === 'cloud') return Boolean(this.options.cloud);
        return this.options.local.supportsTier ? this.options.local.supportsTier(tier) : true;
    }

    async complete(request: CompletionRequest): Promise<CompletionResult> {
        if (request.tier !== 'cloud') return this.options.local.complete(request);
        const cloud = this.options.cloud;
        if (!cloud) throw new LlmTransportError('The cloud escalation tier is not enabled (CLOUD_LLM_ALLOWED)', { retryable: false });
        if (countImages(request.messages) > 0) {
            cloudRequests.inc({ agent: request.metadata.agentId, outcome: 'refused-images' });
            throw new LlmTransportError('Images never leave the local tiers: the cloud escalation tier refuses multimodal requests', { retryable: false });
        }
        const redact = this.options.redactor!;
        const messages: ChatMessage[] = request.messages.map((message) => ({ role: message.role, content: redact(messageText(message)) }));
        this.options.logger?.warn(`[Cloud Escalation] ${request.metadata.agentId}: '${request.metadata.purpose}' attempt ${request.metadata.attempt} leaves the local tiers for ${cloud.name} (text redacted, no images)`);
        try {
            const result = await cloud.complete({ ...request, messages });
            cloudRequests.inc({ agent: request.metadata.agentId, outcome: 'completed' });
            return result;
        } catch (error) {
            cloudRequests.inc({ agent: request.metadata.agentId, outcome: 'failed' });
            throw error;
        }
    }
}
