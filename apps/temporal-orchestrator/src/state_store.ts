import { randomBytes } from 'node:crypto';
import { mkdir, open, readdir, readFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { WorkflowStateError } from '@redbank/shared-core';
import type { WorkflowState } from './workflow';

/**
 * Port: durable storage of workflow state with optimistic concurrency.
 *
 * `save(state, expectedRevision)` succeeds only when the stored revision equals
 * `expectedRevision` (`undefined` = the workflow must not exist yet) and then
 * persists `state` with `state.revision` already incremented by the runtime.
 * Two processes racing on one workflow therefore cannot both advance it.
 */
export interface StateStore {
    readonly name: string;
    save(state: WorkflowState, expectedRevision: number | undefined): Promise<void>;
    load(workflowId: string): Promise<WorkflowState | null>;
    list(): Promise<WorkflowState[]>;
}

export function assertRevision(current: WorkflowState | null, expectedRevision: number | undefined, workflowId: string): void {
    const actual = current?.revision;
    if (actual !== expectedRevision) {
        throw new WorkflowStateError(
            `Concurrent modification of workflow ${workflowId}: expected revision ${expectedRevision ?? 'none'}, found ${actual ?? 'none'}`
        );
    }
}

export class InMemoryStateStore implements StateStore {
    readonly name = 'in-memory-state';
    private readonly states = new Map<string, WorkflowState>();

    async save(state: WorkflowState, expectedRevision: number | undefined): Promise<void> {
        assertRevision(this.states.get(state.workflowId) ?? null, expectedRevision, state.workflowId);
        this.states.set(state.workflowId, structuredClone(state));
    }

    async load(workflowId: string): Promise<WorkflowState | null> {
        const state = this.states.get(workflowId);
        return state ? structuredClone(state) : null;
    }

    async list(): Promise<WorkflowState[]> {
        return Array.from(this.states.values()).map((state) => structuredClone(state));
    }
}

/**
 * One JSON file per workflow, written atomically (temp file + rename) so a
 * crash mid-write never leaves a torn state. This is the interim durable
 * store for local development and single-node deployments; the target
 * runtime is Temporal.io with its own persistence.
 */
export class FileStateStore implements StateStore {
    readonly name = 'file-state';

    constructor(readonly directory: string) {}

    async save(state: WorkflowState, expectedRevision: number | undefined): Promise<void> {
        await mkdir(this.directory, { recursive: true });
        const target = this.pathFor(state.workflowId);
        // Single-node optimistic check (read-compare-write); a multi-node deployment needs Temporal or a database.
        assertRevision(await this.load(state.workflowId), expectedRevision, state.workflowId);
        const temp = `${target}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
        const handle = await open(temp, 'w');
        try {
            await handle.writeFile(JSON.stringify(state, null, 2), 'utf8');
            await handle.sync();
        } finally {
            await handle.close();
        }
        await rename(temp, target);
    }

    async load(workflowId: string): Promise<WorkflowState | null> {
        try {
            return JSON.parse(await readFile(this.pathFor(workflowId), 'utf8')) as WorkflowState;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
            throw error;
        }
    }

    async list(): Promise<WorkflowState[]> {
        let files: string[];
        try {
            files = await readdir(this.directory);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
            throw error;
        }
        const states: WorkflowState[] = [];
        for (const file of files) {
            if (!file.endsWith('.json')) continue;
            states.push(JSON.parse(await readFile(join(this.directory, file), 'utf8')) as WorkflowState);
        }
        return states;
    }

    pathFor(workflowId: string): string {
        if (!/^[A-Za-z0-9_.-]+$/.test(workflowId)) throw new Error(`Unsafe workflow id '${workflowId}'`);
        return join(this.directory, `${workflowId}.json`);
    }
}
