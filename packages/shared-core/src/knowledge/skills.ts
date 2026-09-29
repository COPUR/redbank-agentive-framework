import { DOMAIN_IDS, type DomainId } from '../schema/domains';

/**
 * Skills: reusable, reviewable prompt modules that tell a model *how* to look at
 * a domain. Two kinds:
 *
 *   learning   extract the ubiquitous language (terms, invariants, roles) from an
 *              input so the glossary grows with every requirement the bank writes
 *   analysis   analyse a bounded context against the concerns of its domain:
 *              boundaries and context map, data classification, residency, and the
 *              domain-specific checks (PCI scope, idempotent payments, double entry…)
 *
 * Skills are data, not code: an architect can add one for a domain without
 * touching an agent. They are rendered into the stable *prefill* of the domain
 * prompts, so a skill's wording is shared by every design in that domain.
 */
export type SkillKind = 'learning' | 'analysis';

export interface Skill {
    id: string;
    kind: SkillKind;
    title: string;
    /** Domains the skill applies to; `'all'` for every domain. */
    domains: DomainId[] | 'all';
    purpose: string;
    /** Instructions the model follows when the skill is applied. */
    instructions: string;
    /** Questions the analysis must answer, in order. */
    checklist: string[];
}

const all = 'all' as const;

export const SKILL_CATALOGUE: Skill[] = [
    // ---------------------------------------------------------------- learning
    {
        id: 'learn-ubiquitous-language',
        kind: 'learning',
        title: 'Learn the ubiquitous language',
        domains: all,
        purpose: 'Extract the terms the business uses in a requirement or CMDB export so designs speak the same language.',
        instructions:
            'Read the input as a domain expert. Extract the nouns that name aggregates, entities, value objects and roles, the verbs that name ' +
            'commands, the past-tense phrases that name events, and the rules that name policies or invariants. Keep the business wording; ' +
            'do not invent synonyms. Give each term a one-sentence definition in the bank\'s own words and mark the bounded context it belongs to when the input says so.',
        checklist: [
            'Which aggregates and entities does the input name, and what identifies each one?',
            'Which commands (imperative verbs) and events (past tense) does it describe?',
            'Which policies, limits or regulatory constraints does it state as rules?',
            'Which roles (customer, merchant, TPP, officer) appear, and what do they do?'
        ]
    },
    {
        id: 'learn-from-approved-design',
        kind: 'learning',
        title: 'Learn from an approved design',
        domains: all,
        purpose: 'Once the CAB approves a design, its aggregates, commands, events and queries become part of the domain vocabulary (deterministic, no model).',
        instructions: 'Applied by code: every named element of an approved blueprint is recorded as a term of its bounded context with source approved-design.',
        checklist: []
    },
    // ---------------------------------------------------------------- analysis: every domain
    {
        id: 'analyze-bounded-context',
        kind: 'analysis',
        title: 'Analyse the bounded context and its boundaries',
        domains: all,
        purpose: 'Draw the context map before designing: what the service owns, what it consumes, and how it integrates.',
        instructions:
            'Identify the aggregates the context owns and the single identifier of each. Name the upstream contexts it depends on and the downstream ' +
            'contexts that depend on it, and choose the relationship for each: customer-supplier, conformist, anti-corruption layer, open host service or ' +
            'published language. Prefer asynchronous integration through domain events; use synchronous calls only for queries that must be consistent now. ' +
            'State the invariants the aggregate must protect in one transaction, and keep anything else eventually consistent.',
        checklist: [
            'What does this context own, and what must it never own because another context is the source of truth?',
            'Which upstream and downstream contexts exist, and which integration pattern applies to each?',
            'Which invariants must hold within one aggregate transaction?',
            'Which events cross the boundary, and what do they carry?'
        ]
    },
    {
        id: 'classify-data',
        kind: 'analysis',
        title: 'Classify the data',
        domains: all,
        purpose: 'Every field gets a classification and, for sensitive data, a protection the policy will enforce.',
        instructions:
            'Classify each field: PUBLIC, INTERNAL, CONFIDENTIAL (financial and contact data), RESTRICTED (card numbers, identity documents, dates of birth, ' +
            'credentials, tokens). Never propose storing sensitive authentication data (CVV, PIN, track data). Say which fields must be tokenised, encrypted or hashed.',
        checklist: ['Which fields are RESTRICTED and how are they protected?', 'Which fields are personal data under the CBUAE Consumer Protection Regulation?']
    },
    {
        id: 'data-residency',
        kind: 'analysis',
        title: 'Keep data in the UAE',
        domains: all,
        purpose: 'Storage, processing and inference stay in-country; every external dependency is checked for egress.',
        instructions: 'Reject any design element that replicates, processes or backs up customer data outside the UAE or through a foreign-hosted service without regulatory approval.',
        checklist: ['Does any dependency, replication or backup leave the UAE?']
    },
    // ---------------------------------------------------------------- analysis: per domain
    {
        id: 'accounts-balances-and-holds',
        kind: 'analysis',
        title: 'Balances, holds and dormancy',
        domains: ['accounts'],
        purpose: 'Balances are authoritative in the ledger; the account service owns lifecycle, holds and statements.',
        instructions: 'Model the ledger balance and the available balance (ledger minus holds) explicitly; holds expire or are released; dormancy and closure follow CBUAE rules; interest is posted through the ledger, never computed as a stored balance.',
        checklist: ['How is the available balance derived?', 'What happens on hold expiry, dormancy and closure?']
    },
    {
        id: 'cards-pci-cde-scope',
        kind: 'analysis',
        title: 'PCI-DSS cardholder-data scope',
        domains: ['cards'],
        purpose: 'The cards domain is the CDE: PAN is tokenised at ingress, SAD is never stored, authorisation is real time.',
        instructions: 'Treat PAN, expiry and cardholder name as cardholder data; CVV, PIN and track data as sensitive authentication data that no aggregate may hold. Authorisation decisions carry a reason code; limits are policies checked before approval; disputes are separate aggregates.',
        checklist: ['Where is PAN tokenised and who holds the vault?', 'Which limits and fraud checks run before an authorisation is approved?']
    },
    {
        id: 'payments-idempotent-transfers',
        kind: 'analysis',
        title: 'Idempotent, screened, settled',
        domains: ['payments'],
        purpose: 'A payment instruction is safe to retry, screened before execution and reconciled after settlement.',
        instructions: 'Every command that moves money carries an idempotency key and an end-to-end id; screening (sanctions, AML) precedes execution; settlement is a separate state with its own event; returns and rejections are first-class outcomes; messages follow ISO 20022 naming.',
        checklist: ['How is a retried instruction recognised?', 'Which states does a payment pass through, and which events mark them?']
    },
    {
        id: 'lending-affordability-and-provisioning',
        kind: 'analysis',
        title: 'Affordability and provisioning',
        domains: ['lending'],
        purpose: 'Credit decisions respect CBUAE affordability rules and loans are staged under IFRS 9.',
        instructions: 'Separate the application (decision) from the loan account (servicing); record the affordability check (debt-burden ratio, income) as evidence of the decision; model the repayment schedule, arrears and IFRS 9 staging explicitly; collateral is its own entity.',
        checklist: ['What evidence supports a credit decision?', 'How are arrears, staging and provisions represented?']
    },
    {
        id: 'customer-kyc-and-consent',
        kind: 'analysis',
        title: 'KYC, identity documents and consent',
        domains: ['customer'],
        purpose: 'The customer master is the source of truth for identity and consent; identity documents are RESTRICTED.',
        instructions: 'Onboarding requires completed KYC; identity document numbers and dates of birth are encrypted; consents record purpose, scope and expiry and are withdrawable; other contexts reference customers by id only.',
        checklist: ['Which fields identify a customer and how are they protected?', 'How are consents recorded, renewed and withdrawn?']
    },
    {
        id: 'ledger-double-entry',
        kind: 'analysis',
        title: 'Double-entry invariants',
        domains: ['ledger'],
        purpose: 'The sovereign ledger is append-only and every entry balances.',
        instructions: 'A journal entry has at least two postings whose debits equal credits per currency, is immutable once posted and can only be corrected by a reversal; periods close; the ledger API is never exposed outside the mesh.',
        checklist: ['How is the balance invariant enforced?', 'How are corrections and period closes handled?']
    },
    {
        id: 'open-finance-fapi2-exposure',
        kind: 'analysis',
        title: 'FAPI 2.0 exposure and consent',
        domains: ['open-finance'],
        purpose: 'Every third-party call is sender-constrained and covered by an authorised consent.',
        instructions: 'External APIs use the FAPI 2.0 profile (DPoP or mTLS, PAR, PKCE); each access request references a consent with matching permissions and validity; SCA authorises consents; served data is logged with the TPP identity.',
        checklist: ['Which consent covers each request, and how is it checked?', 'How is the TPP authenticated and rate-limited?']
    }
];

/** Skills applicable to a domain, catalogue order (learning skills first). */
export function skillsFor(domain: DomainId, kind?: SkillKind, catalogue: Skill[] = SKILL_CATALOGUE): Skill[] {
    return catalogue.filter((skill) => (skill.domains === 'all' || skill.domains.includes(domain)) && (!kind || skill.kind === kind));
}

export function skillById(id: string, catalogue: Skill[] = SKILL_CATALOGUE): Skill | undefined {
    return catalogue.find((skill) => skill.id === id);
}

/** Every domain has at least the shared skills plus one of its own. */
export function assertSkillCoverage(catalogue: Skill[] = SKILL_CATALOGUE): void {
    for (const domain of DOMAIN_IDS) {
        const own = catalogue.filter((skill) => skill.domains !== 'all' && skill.domains.includes(domain));
        if (own.length === 0) throw new Error(`No domain-specific skill for ${domain}`);
    }
}

/** Renders skills as prompt text (deterministic: catalogue order, no timestamps). */
export function renderSkills(skills: Skill[]): string {
    return skills
        .map((skill) => {
            const checklist = skill.checklist.length > 0 ? `\n  Checklist:\n${skill.checklist.map((item) => `  - ${item}`).join('\n')}` : '';
            return `### ${skill.title} (${skill.id})\n${skill.instructions}${checklist}`;
        })
        .join('\n\n');
}
