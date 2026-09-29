import { z } from 'zod';
import type { FetchLike, Logger } from '@redbank/shared-core';
import { JsonHttpClient } from '@redbank/shared-core';
import type { JamaApi } from './jama_connector';

export interface JamaRestApiOptions {
    /** e.g. https://jama.redbank.local/rest/v1 */
    baseUrl: string;
    /** Personal access token (Bearer) or `user:password` for basic auth. */
    token: string;
    /** Jama project the requirements are created in. */
    projectId: number;
    /** Item type id of "Requirement" in that project. */
    itemTypeId: number;
    /** Field name that stores the external (Jira) id, if the item type has one. */
    externalIdField?: string;
    fetchImpl?: FetchLike;
    logger?: Logger;
    timeoutMs?: number;
}

const CreatedSchema = z.object({ meta: z.object({ status: z.string().optional(), id: z.number().or(z.string()).optional(), location: z.string().optional() }).passthrough() }).passthrough();

/**
 * Jama Connect REST adapter (`POST /rest/v1/items`). Creates one requirement
 * item per Jira ticket; the returned Jama id becomes the RTM row's identifier.
 *
 * Authentication follows Jama's REST conventions: a personal access token is
 * sent as `Authorization: Bearer`, `user:password` as basic auth.
 */
export class JamaRestApi implements JamaApi {
    readonly name = 'jama-rest';
    private readonly client: JsonHttpClient;

    constructor(private readonly options: JamaRestApiOptions) {
        const authorization = options.token.includes(':') ? `Basic ${Buffer.from(options.token, 'utf8').toString('base64')}` : `Bearer ${options.token}`;
        this.client = new JsonHttpClient({ baseUrl: options.baseUrl, headers: { authorization }, timeoutMs: options.timeoutMs ?? 15_000, retries: 2, fetchImpl: options.fetchImpl });
    }

    async createRequirement(input: { externalId: string; name: string; description: string }): Promise<{ id: string }> {
        const fields: Record<string, unknown> = { name: input.name, description: input.description };
        if (this.options.externalIdField) fields[this.options.externalIdField] = input.externalId;
        const created = await this.client.post(
            '/items',
            { project: this.options.projectId, itemType: this.options.itemTypeId, fields },
            CreatedSchema
        );
        const id = created.meta.id ?? created.meta.location?.split('/').pop();
        if (id === undefined) throw new Error('Jama did not return the id of the created item');
        this.options.logger?.info(`[Jama] Requirement ${id} created for ${input.externalId}`);
        return { id: String(id) };
    }
}
