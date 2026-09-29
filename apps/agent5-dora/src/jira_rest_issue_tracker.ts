import { z } from 'zod';
import type { FetchLike, Logger } from '@redbank/shared-core';
import { JsonHttpClient } from '@redbank/shared-core';
import type { IssueTracker } from './issue_tracker';

export interface JiraRestOptions {
    /** e.g. https://redbank.atlassian.net or https://jira.redbank.local */
    baseUrl: string;
    /** `email:apiToken` (Jira Cloud basic auth) or a bearer token (Jira Data Center PAT). */
    token: string;
    /** Issue type name for epics (default "Epic"). */
    epicIssueType?: string;
    fetchImpl?: FetchLike;
    logger?: Logger;
    timeoutMs?: number;
}

const CreatedIssueSchema = z.object({ id: z.string(), key: z.string(), self: z.string().optional() });

/**
 * Jira REST adapter (`POST /rest/api/3/issue`). Raises a refactoring epic
 * with the Tech Radar labels; the description is sent as an Atlassian
 * Document Format paragraph as Jira Cloud requires.
 */
export class JiraRestIssueTracker implements IssueTracker {
    readonly name = 'jira-rest';
    private readonly client: JsonHttpClient;

    constructor(private readonly options: JiraRestOptions) {
        const authorization = options.token.includes(':') ? `Basic ${Buffer.from(options.token, 'utf8').toString('base64')}` : `Bearer ${options.token}`;
        this.client = new JsonHttpClient({ baseUrl: options.baseUrl, headers: { authorization }, timeoutMs: options.timeoutMs ?? 15_000, retries: 2, fetchImpl: options.fetchImpl });
    }

    async createEpic(input: { project: string; summary: string; description: string; labels: string[] }): Promise<{ key: string; url?: string }> {
        const issue = await this.client.post(
            '/rest/api/3/issue',
            {
                fields: {
                    project: { key: input.project },
                    issuetype: { name: this.options.epicIssueType ?? 'Epic' },
                    summary: input.summary.slice(0, 255),
                    labels: input.labels.map((label) => label.replace(/\s+/g, '-')),
                    description: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: input.description }] }] }
                }
            },
            CreatedIssueSchema
        );
        this.options.logger?.info(`[Jira] Epic ${issue.key} created in ${input.project}`);
        return { key: issue.key, url: `${this.options.baseUrl.replace(/\/+$/, '')}/browse/${issue.key}` };
    }
}
