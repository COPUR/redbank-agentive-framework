import type { ApprovalDecision, RiskLevel } from '@redbank/shared-core';

/**
 * The HITL queue is derived, not stored: a pending approval *is* a workflow that
 * is SUSPENDED on `awaiting: { type: 'approval' }`. The orchestrator's state carries
 * everything a reviewer needs — the gate's context and structured metadata, the
 * outputs of the steps before it (the design, the scan, the topology) — so the
 * console reads and presents; it never keeps a second copy that could disagree.
 */
export type ApprovalKind = 'cab-gate' | 'grounding-review' | 'domain-assignment' | 'approval';

export interface WorkflowStateLike {
    workflowId: string;
    workflow: string;
    status: string;
    currentStep: number;
    parent?: { workflowId: string; step?: string };
    awaiting?: { type: string; requestId?: string; context?: string; riskLevel?: RiskLevel; agentId?: string; requestedAt?: string; metadata?: Record<string, unknown> };
    outputs: Record<string, unknown>;
    history: Array<{ at: string; event: string; step?: string; detail?: string }>;
    input?: unknown;
    haltReason?: string;
    error?: string;
    createdAt: string;
    updatedAt: string;
}

export interface PendingApproval {
    requestId: string;
    workflowId: string;
    workflow: string;
    kind: ApprovalKind;
    subject: string;
    riskLevel: RiskLevel;
    context: string;
    requestedAt: string;
    requestedBy?: string;
    agentId: string;
    /** Kind-specific detail, already shaped for the screen. */
    detail: ApprovalDetail;
}

export type ApprovalDetail =
    | { kind: 'cab-gate'; design?: DesignSummary; scan?: ScanSummary; buildVsBuy?: BuildVsBuySummary; techDebt?: Record<string, unknown> }
    | { kind: 'grounding-review'; serviceName: string; domain: string; boundedContext?: string; terms: TermIssue[] }
    | { kind: 'domain-assignment'; estate: string; unmapped: string[]; domains: string[]; mapped: Array<{ name: string; domain: string }> }
    | { kind: 'approval'; metadata: Record<string, unknown> };

export interface DesignSummary {
    serviceName: string;
    domain: string;
    boundedContext?: string;
    riskLevel: RiskLevel;
    pciScope?: string;
    fingerprint?: string;
    aggregates: number;
    commands: number;
    events: number;
    externalExposure?: boolean;
    adjustments: Array<{ rule: string; severity: string; detail: string }>;
    grounded?: boolean;
    matchedTerms?: string[];
}

export interface ScanSummary {
    lldId?: string;
    /** Undefined when the scan recorded no verdict (a stand-in) but did not halt. */
    isValid?: boolean;
    severity?: string;
    codes: string[];
    /** Grounded citations (`<framework> <ruleRef>`) or the TRA's references. */
    references: string[];
    summary?: string;
}

export interface BuildVsBuySummary {
    decision?: string;
    buildScore?: number;
    buyScore?: number;
    margin?: number;
    riskLevel?: RiskLevel;
    estimatedBuildCostUsd?: number;
}

export interface TermIssue {
    term: string;
    path?: string;
    message?: string;
    suggestion?: string;
}

export interface DecisionRecord {
    requestId: string;
    workflowId: string;
    workflow: string;
    subject: string;
    approved: boolean;
    approver: string;
    decidedAt: string;
    comment?: string;
    evidence: ApprovalDecision['evidence'];
    step: string;
}

const RISKS: RiskLevel[] = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'];

export function isPendingApproval(state: WorkflowStateLike): boolean {
    return state.status === 'SUSPENDED' && state.awaiting?.type === 'approval' && typeof state.awaiting.requestId === 'string';
}

/** Shapes a suspended workflow into the queue entry a reviewer sees. */
export function toPendingApproval(state: WorkflowStateLike): PendingApproval | undefined {
    if (!isPendingApproval(state) || !state.awaiting?.requestId) return undefined;
    const awaiting = state.awaiting;
    const requestId = awaiting.requestId!;
    const metadata = (awaiting.metadata ?? {}) as Record<string, unknown>;
    const kind = classify(metadata, awaiting.context ?? '');
    const riskLevel = RISKS.includes(awaiting.riskLevel as RiskLevel) ? (awaiting.riskLevel as RiskLevel) : 'HIGH';
    const requestedAt = awaiting.requestedAt ?? state.history.find((entry) => entry.event === 'suspended' && entry.detail === `approval:${awaiting.requestId}`)?.at ?? state.updatedAt;
    const input = (state.input ?? {}) as Record<string, unknown>;
    const detail = detailFor(kind, state, metadata);
    return {
        requestId,
        workflowId: state.workflowId,
        workflow: state.workflow,
        kind,
        subject: String(metadata.subject ?? metadata.initiative ?? metadata.estate ?? input.estate ?? input.initiative ?? subjectOf(detail) ?? state.workflowId),
        riskLevel,
        context: awaiting.context ?? '',
        requestedAt,
        requestedBy: typeof input.requestedBy === 'string' ? input.requestedBy : undefined,
        agentId: awaiting.agentId ?? 'temporal-orchestrator',
        detail
    };
}

function subjectOf(detail: ApprovalDetail): string | undefined {
    switch (detail.kind) {
        case 'grounding-review':
            return detail.serviceName === 'service' ? undefined : detail.serviceName;
        case 'domain-assignment':
            return detail.estate || undefined;
        case 'cab-gate':
            return detail.design?.serviceName || undefined;
        default:
            return undefined;
    }
}

function classify(metadata: Record<string, unknown>, context: string): ApprovalKind {
    if (metadata.kind === 'grounding-review' || /^Design review:/.test(context)) return 'grounding-review';
    if (metadata.kind === 'domain-assignment' || /^Domain assignment:/.test(context)) return 'domain-assignment';
    if (/^CAB approval/.test(context) || metadata.matrix !== undefined || metadata.fingerprint !== undefined) return 'cab-gate';
    return 'approval';
}

function detailFor(kind: ApprovalKind, state: WorkflowStateLike, metadata: Record<string, unknown>): ApprovalDetail {
    const outputs = state.outputs ?? {};
    if (kind === 'grounding-review') {
        const design = outputs.designService as Record<string, unknown> | undefined;
        const issues = Array.isArray(metadata.issues) ? (metadata.issues as Array<Record<string, unknown>>) : ((design?.grounding as { issues?: Array<Record<string, unknown>> } | undefined)?.issues ?? []);
        const terms = Array.isArray(metadata.ungroundedTerms) ? (metadata.ungroundedTerms as string[]) : ((design?.ungroundedTerms as string[] | undefined) ?? []);
        const blueprint = design?.blueprint as Record<string, unknown> | undefined;
        const designInner = blueprint?.design as Record<string, unknown> | undefined;
        return {
            kind,
            serviceName: String(metadata.subject ?? designInner?.serviceName ?? 'service'),
            domain: String(blueprint?.domain ?? (state.input as Record<string, unknown> | undefined)?.domain ?? ''),
            boundedContext: typeof blueprint?.boundedContext === 'string' ? blueprint.boundedContext : undefined,
            terms: terms.map((term) => {
                const issue = issues.find((entry) => entry.term === term);
                return { term, path: typeof issue?.path === 'string' ? issue.path : undefined, message: typeof issue?.message === 'string' ? issue.message : undefined, suggestion: typeof issue?.suggestion === 'string' ? issue.suggestion : undefined };
            })
        };
    }
    if (kind === 'domain-assignment') {
        const topology = outputs.proposeTopology as { boundedContexts?: Array<{ name: string; domain?: string }> } | undefined;
        const contexts = topology?.boundedContexts ?? [];
        return {
            kind,
            estate: String(metadata.subject ?? (state.input as Record<string, unknown> | undefined)?.estate ?? ''),
            unmapped: Array.isArray(metadata.unmapped) ? (metadata.unmapped as string[]) : contexts.filter((context) => !context.domain).map((context) => context.name),
            domains: Array.isArray(metadata.domains) ? (metadata.domains as string[]) : [],
            mapped: contexts.filter((context) => context.domain).map((context) => ({ name: context.name, domain: context.domain! }))
        };
    }
    if (kind === 'cab-gate') {
        return { kind, design: designSummary(outputs), scan: scanSummary(outputs), buildVsBuy: buildVsBuySummary(outputs, metadata), techDebt: (outputs.assessTechDebt as Record<string, unknown> | undefined)?.debt as Record<string, unknown> | undefined };
    }
    return { kind: 'approval', metadata };
}

function designSummary(outputs: Record<string, unknown>): DesignSummary | undefined {
    const designed = outputs.designService as Record<string, unknown> | undefined;
    const blueprint = designed?.blueprint as Record<string, unknown> | undefined;
    const design = blueprint?.design as Record<string, unknown> | undefined;
    if (!blueprint || !design) return undefined;
    const adjustments = Array.isArray(blueprint.adjustments) ? (blueprint.adjustments as Array<Record<string, unknown>>) : [];
    return {
        serviceName: String(design.serviceName ?? ''),
        domain: String(blueprint.domain ?? ''),
        boundedContext: typeof blueprint.boundedContext === 'string' ? blueprint.boundedContext : undefined,
        riskLevel: (RISKS.includes(blueprint.riskLevel as RiskLevel) ? blueprint.riskLevel : 'HIGH') as RiskLevel,
        pciScope: typeof blueprint.pciScope === 'string' ? blueprint.pciScope : undefined,
        fingerprint: typeof blueprint.fingerprint === 'string' ? blueprint.fingerprint : undefined,
        aggregates: Array.isArray(design.aggregates) ? design.aggregates.length : 0,
        commands: Array.isArray(design.commands) ? design.commands.length : 0,
        events: Array.isArray(design.events) ? design.events.length : 0,
        externalExposure: (design.security as { externalExposure?: boolean } | undefined)?.externalExposure,
        adjustments: adjustments.map((adjustment) => ({ rule: String(adjustment.rule ?? ''), severity: String(adjustment.severity ?? ''), detail: String(adjustment.detail ?? '') })),
        grounded: (designed?.grounding as { grounded?: boolean } | undefined)?.grounded,
        matchedTerms: Array.isArray(designed?.matchedTerms) ? (designed!.matchedTerms as string[]) : undefined
    };
}

/** Agent 3's scan: `{ lldId, verdict?: { isValid, flaggedViolations, severity, citations, rationale }, haltPipeline, tra }`. */
function scanSummary(outputs: Record<string, unknown>): ScanSummary | undefined {
    const scan = outputs.scanDesign as Record<string, unknown> | undefined;
    if (!scan) return undefined;
    const verdict = (scan.verdict ?? {}) as Record<string, unknown>;
    const tra = (scan.tra ?? undefined) as Record<string, unknown> | undefined;
    const codes = Array.isArray(verdict.flaggedViolations) ? (verdict.flaggedViolations as string[]) : Array.isArray(tra?.codes) ? (tra!.codes as string[]) : [];
    const cited = Array.isArray(verdict.citations) ? (verdict.citations as string[]) : Array.isArray(tra?.references) ? (tra!.references as Array<{ title?: string; ruleRef?: string; framework?: string } | string>).map((reference) => (typeof reference === 'string' ? reference : String(reference.title ?? `${reference.framework ?? ''} ${reference.ruleRef ?? ''}`.trim()))) : [];
    const isValid = typeof verdict.isValid === 'boolean' ? verdict.isValid : scan.haltPipeline === false && !tra ? true : undefined;
    const severity = typeof (tra?.severity ?? verdict.severity) === 'string' ? String(tra?.severity ?? verdict.severity) : undefined;
    return {
        lldId: typeof scan.lldId === 'string' ? scan.lldId : undefined,
        isValid,
        severity: severity === 'NONE' ? undefined : severity,
        codes,
        references: cited.filter(Boolean),
        summary: typeof verdict.rationale === 'string' ? verdict.rationale : typeof tra?.violation === 'string' ? String(tra.violation) : undefined
    };
}

function buildVsBuySummary(outputs: Record<string, unknown>, metadata: Record<string, unknown>): BuildVsBuySummary | undefined {
    const evaluation = outputs.evaluateBuildVsBuy as Record<string, unknown> | undefined;
    const matrix = (evaluation?.matrix ?? metadata.matrix) as Record<string, unknown> | undefined;
    if (!evaluation && !matrix) return undefined;
    return {
        decision: typeof matrix?.decision === 'string' ? matrix.decision : undefined,
        buildScore: typeof matrix?.buildScore === 'number' ? matrix.buildScore : typeof matrix?.build === 'number' ? matrix.build : undefined,
        buyScore: typeof matrix?.buyScore === 'number' ? matrix.buyScore : typeof matrix?.buy === 'number' ? matrix.buy : undefined,
        margin: typeof matrix?.margin === 'number' ? matrix.margin : undefined,
        riskLevel: RISKS.includes(evaluation?.riskLevel as RiskLevel) ? (evaluation!.riskLevel as RiskLevel) : undefined,
        estimatedBuildCostUsd: (evaluation?.assessment as { estimatedBuildCostUsd?: number } | undefined)?.estimatedBuildCostUsd
    };
}

/** Decisions already taken, read from the approval outputs of every workflow (newest first). */
export function decisionsOf(states: WorkflowStateLike[]): DecisionRecord[] {
    const records: DecisionRecord[] = [];
    for (const state of states) {
        for (const [step, output] of Object.entries(state.outputs ?? {})) {
            const approval = (output as { approval?: ApprovalDecision } | undefined)?.approval;
            if (!approval || typeof approval.approved !== 'boolean' || !approval.evidence) continue;
            const input = (state.input ?? {}) as Record<string, unknown>;
            const subject = String(input.initiative ?? (state.outputs.designService as { blueprint?: { design?: { serviceName?: string } } } | undefined)?.blueprint?.design?.serviceName ?? input.estate ?? state.workflowId);
            records.push({ requestId: approval.requestId, workflowId: state.workflowId, workflow: state.workflow, subject, approved: approval.approved, approver: approval.approver, decidedAt: approval.decidedAt, comment: approval.comment, evidence: approval.evidence, step });
        }
    }
    return records.sort((a, b) => b.decidedAt.localeCompare(a.decidedAt));
}

/** `<context>=<domain>` pairs on the first line (the format `fleet.assignDomains` parses), the reviewer's note on its own line. */
export function assignmentComment(assignments: Array<{ context: string; domain: string }>, note?: string): string {
    const pairs = assignments.filter((entry) => entry.context && entry.domain).map((entry) => `${entry.context.replace(/[;,=\n]/g, ' ').trim()}=${entry.domain}`);
    return [pairs.join('; '), note?.trim() ?? ''].filter(Boolean).join('\n');
}
