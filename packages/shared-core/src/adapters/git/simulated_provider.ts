import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { Logger } from '../../logger';
import { assertPullRequestSpec, type GitProvider, type PullRequestResult, type PullRequestSpec } from '../../ports/git';
import { writeFileMap } from '../../util/file_map';

export interface SimulatedGitProviderOptions {
    /**
     * When set, every request's files are written as the branch's tree: `<dir>/<branch>/<file path>`
     * (a branch `scaffold/x/abc` becomes the folders `scaffold/x/abc`), the way a worktree per branch would look.
     */
    outputDir?: string;
    logger?: Logger;
}

/**
 * `GitProvider` that never leaves the process: the request is recorded (and its
 * files optionally written to disk so the tree can be inspected), and a
 * deterministic pseudo commit id and `simulated://` URL are returned. A second
 * request for the same repository and branch reports `updated: true`, like the
 * real providers do when the branch already exists.
 */
export class SimulatedGitProvider implements GitProvider {
    readonly name = 'simulated-git';
    readonly requests: PullRequestSpec[] = [];

    constructor(private readonly options: SimulatedGitProviderOptions = {}) {}

    async openPullRequest(spec: PullRequestSpec): Promise<PullRequestResult> {
        assertPullRequestSpec(spec);
        this.requests.push(spec);
        const commitSha = createHash('sha1').update(spec.repository).update(spec.branch).update(JSON.stringify(spec.files)).digest('hex');
        const updated = this.requests.filter((request) => request.repository === spec.repository && request.branch === spec.branch).length > 1;
        let writtenTo: string | undefined;
        if (this.options.outputDir) writtenTo = await writeFileMap(join(this.options.outputDir, ...spec.branch.split('/')), spec.files);
        this.options.logger?.info(`[Git] (simulated) pull request "${spec.title}" on ${spec.repository}: ${spec.branch} → ${spec.baseBranch}, ${spec.files.length} file(s)${writtenTo ? `, written to ${writtenTo}` : ''}`);
        return {
            provider: this.name,
            repository: spec.repository,
            branch: spec.branch,
            commitSha,
            url: `simulated://${spec.repository}/pull/${spec.branch}`,
            simulated: true,
            updated
        };
    }
}
