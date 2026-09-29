import { createHash } from 'node:crypto';
import type { BoundaryAnalysis, DomainProfile, RiskLevel } from '@redbank/shared-core';
import { normaliseFieldName, riskRank } from '@redbank/shared-core';
import type { Field, PolicyAdjustment, ServiceBlueprint, ServiceDesign, ServiceRequest } from './schemas';

/**
 * Domain policy: deterministic post-processing of the model's design.
 *
 * The model proposes; the policy disposes. Nothing here consults a model, so the
 * same design under the same profile always yields the same blueprint, and every
 * change is recorded as an adjustment for the reviewers (Agent 3, the CAB).
 */
const PAN_LIKE = new Set(['pan', 'cardnumber', 'primaryaccountnumber']);
const SECRET_LIKE = new Set(['accesstoken', 'refreshtoken', 'password', 'secret', 'apikey']);

export function applyDomainPolicy(proposal: ServiceDesign, profile: DomainProfile, request: ServiceRequest, now: () => Date = () => new Date(), analysis?: BoundaryAnalysis): ServiceBlueprint {
    const design: ServiceDesign = structuredClone(proposal);
    const adjustments: PolicyAdjustment[] = [];
    const note = (rule: string, detail: string, severity: PolicyAdjustment['severity'] = 'warning') => adjustments.push({ rule, detail, severity });

    // --- Naming ----------------------------------------------------------------
    if (request.serviceName) {
        if (design.serviceName !== request.serviceName) {
            note('naming.requested', `Service name set to '${request.serviceName}' as requested (model proposed '${design.serviceName}').`, 'info');
            design.serviceName = request.serviceName;
        }
    } else if (!design.serviceName.startsWith(`${profile.id}-`)) {
        const renamed = `${profile.id}-${design.serviceName}`.replace(/-+/g, '-').slice(0, 60).replace(/-$/, '');
        note('naming.domain-prefix', `Service renamed '${design.serviceName}' → '${renamed}': services carry their domain as prefix.`, 'info');
        design.serviceName = renamed;
    }

    // --- Structural integrity (references must resolve) ------------------------------
    const aggregateNames = new Set(design.aggregates.map((aggregate) => aggregate.name));
    const firstAggregate = design.aggregates[0].name;
    const fixAggregateRef = (kind: string, name: string, aggregate: string): string => {
        if (aggregateNames.has(aggregate)) return aggregate;
        note('structure.unknown-aggregate', `${kind} '${name}' referenced unknown aggregate '${aggregate}'; attached to '${firstAggregate}'.`);
        return firstAggregate;
    };
    for (const command of design.commands) command.aggregate = fixAggregateRef('Command', command.name, command.aggregate);
    for (const query of design.queries) query.aggregate = fixAggregateRef('Query', query.name, query.aggregate);
    for (const event of design.events) event.aggregate = fixAggregateRef('Event', event.name, event.aggregate);

    // --- Data protection ------------------------------------------------------
    const removed = new Set<string>();
    for (const aggregate of design.aggregates) {
        const kept: Field[] = [];
        for (const field of aggregate.fields) {
            const key = normaliseFieldName(field.name);
            if (profile.forbiddenFields.includes(key)) {
                removed.add(field.name);
                note('pci.sad-storage', `Removed field '${aggregate.name}.${field.name}': sensitive authentication data must never be stored after authorisation (PCI-DSS v4 req. 3.3.1).`, 'blocking');
                continue;
            }
            const sensitive = profile.sensitiveFields.includes(key) || field.classification === 'RESTRICTED';
            if (sensitive) {
                if (field.classification !== 'RESTRICTED') {
                    note('data.classification', `Field '${aggregate.name}.${field.name}' reclassified ${field.classification} → RESTRICTED (${profile.name} domain policy).`, 'info');
                    field.classification = 'RESTRICTED';
                }
                const protection = PAN_LIKE.has(key) ? 'TOKENISED' : SECRET_LIKE.has(key) ? 'HASHED' : 'ENCRYPTED';
                if (field.protection !== protection) {
                    note('data.protection', `Field '${aggregate.name}.${field.name}' stored ${protection.toLowerCase()} (never in clear).`, 'info');
                    field.protection = protection;
                }
            } else if (field.protection !== 'NONE') {
                field.protection = 'NONE';
            }
            kept.push(field);
        }
        if (kept.length === 0) {
            kept.push({ name: `${aggregate.name.charAt(0).toLowerCase()}${aggregate.name.slice(1)}Id`, type: 'uuid', classification: 'INTERNAL', required: true, protection: 'NONE', description: 'Surrogate identifier' });
            note('structure.empty-aggregate', `Aggregate '${aggregate.name}' had no storable fields left; a surrogate identifier was added.`);
        }
        aggregate.fields = kept;
        if (!kept.some((field) => field.name === aggregate.identifier)) {
            note('structure.identifier', `Aggregate '${aggregate.name}': identifier '${aggregate.identifier}' is not a field; using '${kept[0].name}'.`);
            aggregate.identifier = kept[0].name;
        }
    }
    if (removed.size > 0) {
        for (const command of design.commands) command.inputFields = command.inputFields.filter((field) => !removed.has(field));
        for (const query of design.queries) query.parameters = query.parameters.filter((field) => !removed.has(field));
        for (const event of design.events) event.fields = event.fields.filter((field) => !removed.has(field));
    }
    const eventNames = new Set(design.events.map((event) => event.name));
    for (const command of design.commands) {
        if (command.emits && !eventNames.has(command.emits)) {
            const aggregate = command.aggregate;
            design.events.push({ name: command.emits, description: `Emitted when '${command.name}' succeeds.`, aggregate, fields: command.inputFields });
            eventNames.add(command.emits);
            note('structure.missing-event', `Command '${command.name}' emits '${command.emits}' which was not declared; event added.`, 'info');
        }
    }

    // --- Exposure and authentication ------------------------------------------------
    if (design.security.externalExposure && profile.externalApiProfile === 'INTERNAL_ONLY') {
        note('exposure.internal-only', `${profile.name} services are never exposed outside the mesh; external exposure removed.`, 'blocking');
        design.security.externalExposure = false;
    }
    const authentication = design.security.externalExposure ? 'FAPI2' : 'MTLS_INTERNAL';
    if (design.security.authentication !== authentication) {
        note('exposure.authentication', `Authentication set to ${authentication} (${design.security.externalExposure ? 'external APIs follow the CBUAE FAPI 2.0 profile' : 'internal services rely on Istio STRICT mTLS'}).`, 'info');
        design.security.authentication = authentication;
    }
    design.security.dataResidency = 'UAE';

    // --- Risk -------------------------------------------------------------------
    let riskLevel: RiskLevel = profile.baseRiskLevel;
    const raise = (level: RiskLevel) => {
        if (riskRank(level) > riskRank(riskLevel)) riskLevel = level;
    };
    const restricted = design.aggregates.some((aggregate) => aggregate.fields.some((field) => field.classification === 'RESTRICTED'));
    if (restricted) raise('HIGH');
    if (restricted && design.security.externalExposure) raise('HIGH');
    if (adjustments.some((adjustment) => adjustment.severity === 'blocking')) raise(profile.pciScope === 'CDE' ? 'CRITICAL' : 'HIGH');

    return {
        domain: profile.id,
        boundedContext: request.boundedContext.name,
        design,
        adjustments,
        riskLevel,
        pciScope: profile.pciScope,
        regulations: profile.regulations,
        fingerprint: fingerprintOf(design),
        designedAt: now().toISOString(),
        ...(analysis ? { analysis } : {})
    };
}

export function fingerprintOf(design: ServiceDesign): string {
    return createHash('sha256').update(JSON.stringify(design)).digest('hex').slice(0, 16);
}
