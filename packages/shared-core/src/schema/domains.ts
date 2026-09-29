import { z } from 'zod';
import type { RiskLevel } from '../ports/approval';

/**
 * Domain catalogue: the core-banking business domains the framework builds
 * microservices for. Each domain has one developer agent (`apps/domain-agent`
 * started with `REDBANK_DOMAIN=<id>`) whose activities are namespaced by the
 * domain id (`cards.designService`, `cards.generateService`, …).
 *
 * The profile is *policy*, applied by deterministic code after the model has
 * proposed a design: PCI scope decides what may be stored and how, the API
 * profile decides how endpoints are secured, residency is never negotiable.
 */
export const DOMAIN_IDS = ['accounts', 'cards', 'payments', 'lending', 'customer', 'ledger', 'open-finance'] as const;
export const DomainIdSchema = z.enum(DOMAIN_IDS);
export type DomainId = z.infer<typeof DomainIdSchema>;

export type DataClassification = 'PUBLIC' | 'INTERNAL' | 'CONFIDENTIAL' | 'RESTRICTED';
export const DataClassificationSchema = z.enum(['PUBLIC', 'INTERNAL', 'CONFIDENTIAL', 'RESTRICTED']);

/** PCI-DSS v4 scope of a domain: inside the cardholder-data environment, connected to it, or out of scope. */
export type PciScope = 'CDE' | 'CONNECTED' | 'NONE';

export interface DomainProfile {
    id: DomainId;
    name: string;
    description: string;
    /** BIAN service domains the microservices of this domain implement. */
    bianServiceDomains: string[];
    /** Highest classification of data the domain handles by design. */
    dataClassification: DataClassification;
    pciScope: PciScope;
    /** Regulations and standards every design in the domain must satisfy. */
    regulations: string[];
    /** Security profile for endpoints exposed outside the mesh. */
    externalApiProfile: 'FAPI2' | 'INTERNAL_ONLY';
    /** Kafka topic prefix for the domain's events. */
    topicPrefix: string;
    /** Field names (lower-case, no separators) that must never be stored in clear. */
    sensitiveFields: string[];
    /** Field names that must never be stored at all (PCI-DSS 3.3.1 sensitive authentication data). */
    forbiddenFields: string[];
    /** Risk level a change to this domain starts from before the design is examined. */
    baseRiskLevel: RiskLevel;
    /** Keywords that map a bounded-context name to this domain. */
    keywords: string[];
}

const UAE_BASELINE = ['CBUAE Consumer Protection Regulation', 'UAE data residency (in-country storage and inference)'];

export const DOMAIN_CATALOGUE: Record<DomainId, DomainProfile> = {
    accounts: {
        id: 'accounts',
        name: 'Accounts',
        description: 'Current and savings accounts, balances, holds and statements.',
        bianServiceDomains: ['Current Account', 'Savings Account', 'Account Recovery'],
        dataClassification: 'CONFIDENTIAL',
        pciScope: 'CONNECTED',
        regulations: [...UAE_BASELINE, 'CBUAE Retail Payment Services Regulation'],
        externalApiProfile: 'FAPI2',
        topicPrefix: 'redbank.accounts',
        sensitiveFields: ['iban', 'accountnumber', 'emiratesid', 'passportnumber'],
        forbiddenFields: [],
        baseRiskLevel: 'MEDIUM',
        keywords: ['account', 'deposit', 'saving', 'balance', 'statement']
    },
    cards: {
        id: 'cards',
        name: 'Cards',
        description: 'Card issuing, authorisation, transaction capture and disputes.',
        bianServiceDomains: ['Card Authorization', 'Card Transaction Capture', 'Card Management', 'Card Case'],
        dataClassification: 'RESTRICTED',
        pciScope: 'CDE',
        regulations: [...UAE_BASELINE, 'PCI-DSS v4 (CDE)', 'CBUAE Retail Payment Services Regulation'],
        externalApiProfile: 'FAPI2',
        topicPrefix: 'redbank.cards',
        sensitiveFields: ['pan', 'cardnumber', 'primaryaccountnumber', 'expiry', 'expirydate', 'cardholdername'],
        forbiddenFields: ['cvv', 'cvv2', 'cvc', 'pin', 'pinblock', 'track1', 'track2', 'magneticstripe'],
        baseRiskLevel: 'HIGH',
        keywords: ['card', 'pan', 'authorisation', 'authorization', 'cde', 'tokeni']
    },
    payments: {
        id: 'payments',
        name: 'Payments',
        description: 'Payment initiation, execution, clearing and settlement (UAE IPP, UAEFTS, SWIFT).',
        bianServiceDomains: ['Payment Initiation', 'Payment Execution', 'Payment Order', 'Correspondent Bank Operations'],
        dataClassification: 'CONFIDENTIAL',
        pciScope: 'CONNECTED',
        regulations: [...UAE_BASELINE, 'CBUAE Retail Payment Services Regulation', 'ISO 20022 (pacs/pain messages)', 'AML/CFT screening (Federal Decree-Law 20/2018)'],
        externalApiProfile: 'FAPI2',
        topicPrefix: 'redbank.payments',
        sensitiveFields: ['iban', 'accountnumber', 'beneficiaryiban', 'debtoriban', 'creditoriban'],
        forbiddenFields: [],
        baseRiskLevel: 'HIGH',
        keywords: ['payment', 'transfer', 'settlement', 'clearing', 'remittance', 'swift', 'ipp']
    },
    lending: {
        id: 'lending',
        name: 'Lending',
        description: 'Loan origination, credit assessment, disbursement and servicing.',
        bianServiceDomains: ['Consumer Loan', 'Loan', 'Credit Risk Assessment', 'Collateral Administration'],
        dataClassification: 'CONFIDENTIAL',
        pciScope: 'NONE',
        regulations: [...UAE_BASELINE, 'CBUAE Personal Loan and Credit Card Regulation', 'Al Etihad Credit Bureau reporting'],
        externalApiProfile: 'FAPI2',
        topicPrefix: 'redbank.lending',
        sensitiveFields: ['emiratesid', 'passportnumber', 'salary', 'income', 'creditscore'],
        forbiddenFields: [],
        baseRiskLevel: 'MEDIUM',
        keywords: ['loan', 'lend', 'credit', 'mortgage', 'finance', 'murabaha', 'ijara']
    },
    customer: {
        id: 'customer',
        name: 'Customer',
        description: 'Party reference data, onboarding (eKYC), consent and relationship management.',
        bianServiceDomains: ['Party Reference Data Directory', 'Customer Onboarding', 'Customer Agreement', 'Party Authentication'],
        dataClassification: 'RESTRICTED',
        pciScope: 'NONE',
        regulations: [...UAE_BASELINE, 'UAE Personal Data Protection Law (Federal Decree-Law 45/2021)', 'CBUAE AML/CFT and KYC standards', 'UAE PASS integration guidelines'],
        externalApiProfile: 'FAPI2',
        topicPrefix: 'redbank.customer',
        sensitiveFields: ['emiratesid', 'passportnumber', 'dateofbirth', 'nationality', 'biometric', 'phone', 'email', 'address'],
        forbiddenFields: [],
        baseRiskLevel: 'HIGH',
        keywords: ['customer', 'party', 'kyc', 'onboarding', 'consent', 'identity', 'profile']
    },
    ledger: {
        id: 'ledger',
        name: 'Ledger',
        description: 'The sovereign general ledger: double-entry postings, positions, end-of-day and reconciliation.',
        bianServiceDomains: ['Financial Accounting', 'Position Keeping', 'Fraud Resolution'],
        dataClassification: 'CONFIDENTIAL',
        pciScope: 'CONNECTED',
        regulations: [...UAE_BASELINE, 'IFRS 9 / IFRS 15 accounting standards', 'CBUAE prudential reporting'],
        externalApiProfile: 'INTERNAL_ONLY',
        topicPrefix: 'redbank.ledger',
        sensitiveFields: ['accountnumber', 'iban'],
        forbiddenFields: [],
        baseRiskLevel: 'HIGH',
        keywords: ['ledger', 'posting', 'journal', 'general ledger', 'gl', 'position', 'reconciliation', 'sovereign']
    },
    'open-finance': {
        id: 'open-finance',
        name: 'Open Finance',
        description: 'CBUAE Open Finance APIs: consent, account information and payment initiation for third-party providers.',
        bianServiceDomains: ['Open Banking Consent', 'Account Information Service', 'Payment Initiation Service'],
        dataClassification: 'CONFIDENTIAL',
        pciScope: 'CONNECTED',
        regulations: [...UAE_BASELINE, 'CBUAE Open Finance Framework (API security standard, FAPI 2.0)', 'CBUAE Open Finance consent and data-sharing rules'],
        externalApiProfile: 'FAPI2',
        topicPrefix: 'redbank.openfinance',
        sensitiveFields: ['iban', 'accountnumber', 'accesstoken', 'refreshtoken'],
        forbiddenFields: [],
        baseRiskLevel: 'HIGH',
        keywords: ['open finance', 'open banking', 'tpp', 'consent', 'api product', 'aisp', 'pisp', 'channel']
    }
};

export function domainProfile(id: DomainId): DomainProfile {
    return DOMAIN_CATALOGUE[id];
}

export function isDomainId(value: unknown): value is DomainId {
    return typeof value === 'string' && (DOMAIN_IDS as readonly string[]).includes(value);
}

/**
 * Maps a bounded-context or component name to a domain by keyword. Deterministic
 * and conservative: `undefined` when nothing matches, so callers decide what to
 * do (ask the model, ask a human, or default).
 */
export function inferDomainId(text: string): DomainId | undefined {
    const haystack = text.toLowerCase();
    let best: { id: DomainId; score: number } | undefined;
    for (const profile of Object.values(DOMAIN_CATALOGUE)) {
        const score = profile.keywords.reduce((total, keyword) => total + (haystack.includes(keyword) ? keyword.length : 0), 0);
        if (score > 0 && (!best || score > best.score)) best = { id: profile.id, score };
    }
    return best?.id;
}

/** Normalises a field name for policy matching: lower-case, letters and digits only. */
export function normaliseFieldName(name: string): string {
    return name.toLowerCase().replace(/[^a-z0-9]/g, '');
}
