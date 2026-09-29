import type { Logger } from '../../logger';
import type { ApprovalRequest } from '../../ports/approval';
import type { ApprovalNotifier, NotifyOptions } from '../../ports/notifications';
import { buildSlackMessage } from '../approval/slack';
import type { FetchLike } from '../llm/openai_compatible';

export interface SlackNotifierOptions {
    webhookUrl: string;
    channelLabel?: string;
    fetchImpl?: FetchLike;
    logger?: Logger;
    timeoutMs?: number;
}

/**
 * Posts the Block Kit approval message (Approve / Deny buttons carrying the
 * request id) to a Slack incoming webhook. The signed button interaction comes
 * back through the agent-gateway's `/v1/approvals/:requestId` callback.
 */
export class SlackApprovalNotifier implements ApprovalNotifier {
    readonly name = 'slack-notifier';
    private readonly fetchImpl: FetchLike;

    constructor(private readonly options: SlackNotifierOptions) {
        this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    }

    async notify(request: ApprovalRequest, options: NotifyOptions = {}): Promise<void> {
        const message = buildSlackMessage(request, this.options.channelLabel);
        if (options.callbackHint) {
            (message.blocks as unknown[]).push({
                type: 'context',
                elements: [{ type: 'mrkdwn', text: `Decisions are delivered to ${options.callbackHint.replace('{requestId}', request.requestId)}` }]
            });
        }
        const response = await this.fetchImpl(this.options.webhookUrl, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(message),
            signal: AbortSignal.timeout(this.options.timeoutMs ?? 15_000)
        });
        if (!response.ok) throw new Error(`Slack webhook answered HTTP ${response.status}`);
        this.options.logger?.info(
            `[HITL INTERCEPT] Approval request ${request.requestId} posted to Slack${this.options.channelLabel ? ` ${this.options.channelLabel}` : ''}; the workflow stays suspended until the signed decision arrives.`
        );
    }
}
