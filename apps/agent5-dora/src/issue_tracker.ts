/** Port to the issue tracker (Jira). The live REST adapter is not implemented yet. */
export interface IssueTracker {
    readonly name: string;
    createEpic(input: { project: string; summary: string; description: string; labels: string[] }): Promise<{ key: string; url?: string }>;
}

/** In-process stand-in used in mock mode and tests. */
export class SimulatedIssueTracker implements IssueTracker {
    readonly name = 'simulated-jira';
    readonly epics: Array<{ key: string; summary: string; labels: string[] }> = [];
    private sequence = 0;

    async createEpic(input: { project: string; summary: string; labels: string[] }): Promise<{ key: string }> {
        this.sequence += 1;
        const key = `${input.project}-${this.sequence}`;
        this.epics.push({ key, summary: input.summary, labels: input.labels });
        return { key };
    }
}
