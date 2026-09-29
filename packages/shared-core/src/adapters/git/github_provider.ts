import { z } from 'zod';
import { JsonHttpClient } from '../../http/client';
import { RemoteCallError } from '../../http/errors';
import type { Logger } from '../../logger';
import { metrics } from '../../metrics';
import { assertPullRequestSpec, type GitProvider, type PullRequestResult, type PullRequestSpec } from '../../ports/git';
import type { FetchLike } from '../llm/openai_compatible';

const pullRequests = metrics.counter('git_pull_requests_total', 'Pull requests opened or updated by the framework', ['provider', 'outcome']);

export interface GitHubGitProviderOptions {
    /** `https://api.github.com` or the API root of a GitHub Enterprise Server (`https://ghe.redbank.local/api/v3`). */
    apiUrl?: string;
    /** Fine-grained token with `contents: write` and `pull_requests: write` on the target repository. */
    token: string;
    fetchImpl?: FetchLike;
    logger?: Logger;
    timeoutMs?: number;
}

const RefSchema = z.object({ object: z.object({ sha: z.string().min(1) }) });
const CommitSchema = z.object({ sha: z.string().min(1), tree: z.object({ sha: z.string().min(1) }) });
const ShaSchema = z.object({ sha: z.string().min(1) });
const PullSchema = z.object({ number: z.number().int(), html_url: z.string().min(1) });
const PullListSchema = z.array(PullSchema);

/**
 * `GitProvider` on the GitHub REST API, using the Git Data API so a scaffold of any
 * size lands as ONE commit on a branch (no per-file commits), followed by a pull
 * request. Idempotent: an existing branch is moved to the new commit and an
 * existing open pull request for it is returned instead of a duplicate.
 *
 *   GET  /repos/{o}/{r}/git/ref/heads/{base}   base commit
 *   GET  /repos/{o}/{r}/git/commits/{sha}      base tree
 *   POST /repos/{o}/{r}/git/trees              tree with the files (inline content)
 *   POST /repos/{o}/{r}/git/commits            commit on top of base
 *   POST /repos/{o}/{r}/git/refs               branch (PATCH …/refs/heads/{branch} when it exists)
 *   POST /repos/{o}/{r}/pulls                  pull request (GET …/pulls?head= when it exists)
 */
export class GitHubGitProvider implements GitProvider {
    readonly name = 'github';

    private readonly client: JsonHttpClient;

    constructor(private readonly options: GitHubGitProviderOptions) {
        this.client = new JsonHttpClient({
            baseUrl: (options.apiUrl ?? 'https://api.github.com').replace(/\/+$/, ''),
            headers: { authorization: `Bearer ${options.token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'redbank-agentive-framework' },
            fetchImpl: options.fetchImpl,
            timeoutMs: options.timeoutMs ?? 30_000,
            retries: 2
        });
    }

    async openPullRequest(spec: PullRequestSpec): Promise<PullRequestResult> {
        assertPullRequestSpec(spec);
        const repo = `/repos/${spec.repository}`;
        const log = this.options.logger;

        const base = await this.client.get(`${repo}/git/ref/heads/${encodeURIComponent(spec.baseBranch)}`, RefSchema);
        const baseCommit = await this.client.get(`${repo}/git/commits/${base.object.sha}`, CommitSchema);
        const tree = await this.client.post(
            `${repo}/git/trees`,
            { base_tree: baseCommit.tree.sha, tree: spec.files.map((file) => ({ path: file.path, mode: '100644', type: 'blob', content: file.content })) },
            ShaSchema
        );
        const commit = await this.client.post(`${repo}/git/commits`, { message: spec.commitMessage, tree: tree.sha, parents: [base.object.sha] }, ShaSchema);

        let updated = false;
        try {
            await this.client.post(`${repo}/git/refs`, { ref: `refs/heads/${spec.branch}`, sha: commit.sha }, RefSchema);
        } catch (error) {
            if (!(error instanceof RemoteCallError && error.status === 422)) throw error;
            await this.client.request('PATCH', `${repo}/git/refs/heads/${spec.branch}`, { sha: commit.sha, force: true });
            updated = true;
            log?.info(`[Git] branch ${spec.branch} already existed on ${spec.repository}; moved to ${commit.sha.slice(0, 12)}`);
        }

        let pull: z.infer<typeof PullSchema>;
        try {
            pull = await this.client.post(`${repo}/pulls`, { title: spec.title, head: spec.branch, base: spec.baseBranch, body: spec.body }, PullSchema);
        } catch (error) {
            if (!(error instanceof RemoteCallError && error.status === 422)) throw error;
            const owner = spec.repository.split('/')[0];
            const open = await this.client.get(`${repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${spec.branch}`)}`, PullListSchema);
            if (open.length === 0) throw error;
            pull = open[0];
            updated = true;
            log?.info(`[Git] pull request #${pull.number} already open for ${spec.branch}; reused`);
        }

        pullRequests.inc({ provider: this.name, outcome: updated ? 'updated' : 'opened' });
        log?.info(`[Git] pull request #${pull.number} ${updated ? 'updated' : 'opened'} on ${spec.repository}: ${pull.html_url}`);
        return { provider: this.name, repository: spec.repository, branch: spec.branch, commitSha: commit.sha, url: pull.html_url, number: pull.number, simulated: false, updated };
    }
}
