import type { FileMapEntry } from '../util/file_map';

/**
 * Port: source control for generated code.
 *
 * `Develop_Domain_Microservice` ends with a pull request: the scaffold is written on
 * a branch of the bank's repository and reviewed like any change. Adapters:
 *   - `SimulatedGitProvider`  records the request (and writes the files to a directory when
 *                             configured); mock mode, tests, standalone demos
 *   - `GitHubGitProvider`     GitHub REST API (Git Data + Pulls) over fetch; live mode
 */
export interface PullRequestSpec {
    /** `owner/name`. */
    repository: string;
    baseBranch: string;
    branch: string;
    title: string;
    body: string;
    commitMessage: string;
    /** Files as they must exist on the branch (paths relative to the repository root). */
    files: FileMapEntry[];
}

export interface PullRequestResult {
    provider: string;
    repository: string;
    branch: string;
    /** Commit that carries the files. */
    commitSha: string;
    url: string;
    number?: number;
    /** True when nothing left the process (simulated provider). */
    simulated: boolean;
    /** True when the branch or pull request already existed and was updated instead of created. */
    updated: boolean;
}

export interface GitProvider {
    readonly name: string;
    openPullRequest(spec: PullRequestSpec): Promise<PullRequestResult>;
}

const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._\/-]{0,200}$/;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** Rejects names Git would refuse or that could smuggle path tricks into API URLs. */
export function assertPullRequestSpec(spec: PullRequestSpec): void {
    if (!REPOSITORY.test(spec.repository)) throw new Error(`Invalid repository '${spec.repository}' (expected owner/name)`);
    for (const branch of [spec.baseBranch, spec.branch]) {
        if (!BRANCH.test(branch) || branch.includes('..') || branch.endsWith('/') || branch.endsWith('.lock')) throw new Error(`Invalid branch name '${branch}'`);
    }
    if (spec.files.length === 0) throw new Error('A pull request needs at least one file');
    for (const file of spec.files) {
        if (file.path.startsWith('/') || file.path.split('/').some((segment) => segment === '..' || segment === '' || segment === '.')) {
            throw new Error(`Invalid file path '${file.path}'`);
        }
    }
}
