import { z } from 'zod';
import { DOMAIN_CATALOGUE, DomainIdSchema, type DomainId } from '../schema/domains';

/**
 * Ubiquitous language (DDD): the vocabulary a bounded context is designed and
 * discussed in. The framework keeps one glossary per domain, seeded from the
 * domain catalogue (BIAN service domains, protected fields, the regulatory
 * concepts every design must respect) and grown by *learning skills*:
 *
 *   catalogue        shipped with the framework
 *   learned          extracted from requirements and CMDB exports by a learning skill
 *   approved-design  aggregates, commands and events of a design the CAB approved
 *   human            terms an approver accepted when reviewing an ungrounded design
 *
 * Two consumers: the *prefill* of every domain prompt (the model designs in the
 * bank's own words, and a stable prefix is what prefix caching rewards), and the
 * *grounding* checks that treat identifiers outside the language as potential
 * hallucinations.
 */
export const TERM_KINDS = ['aggregate', 'entity', 'value', 'command', 'event', 'policy', 'role', 'concept', 'field'] as const;
export const TermKindSchema = z.enum(TERM_KINDS);
export type TermKind = z.infer<typeof TermKindSchema>;

export const TERM_SOURCES = ['catalogue', 'learned', 'approved-design', 'human'] as const;
export const TermSourceSchema = z.enum(TERM_SOURCES);
export type TermSource = z.infer<typeof TermSourceSchema>;

export const GlossaryTermSchema = z.object({
    term: z.string().min(1).max(120),
    definition: z.string().min(1).max(600),
    domain: DomainIdSchema,
    /** Bounded context the term belongs to; absent = the whole domain. */
    boundedContext: z.string().max(120).optional(),
    kind: TermKindSchema,
    aliases: z.array(z.string().min(1).max(120)).max(12).default([]),
    source: TermSourceSchema,
    /** 0–1; catalogue and approved terms are 1. */
    confidence: z.number().min(0).max(1),
    learnedAt: z.string()
});
export type GlossaryTerm = z.infer<typeof GlossaryTermSchema>;

export interface TermQuery {
    boundedContext?: string;
    /** Only terms at or above this confidence (default 0). */
    minConfidence?: number;
    sources?: TermSource[];
}

export interface LearnReport {
    added: number;
    updated: number;
}

/** Port: the per-domain glossary. */
export interface UbiquitousLanguage {
    readonly name: string;
    terms(domain: DomainId, query?: TermQuery): Promise<GlossaryTerm[]>;
    /** Upserts terms (same domain, term and bounded context = update; a higher-ranked source wins). */
    learn(terms: GlossaryTerm[]): Promise<LearnReport>;
}

const SOURCE_RANK: Record<TermSource, number> = { learned: 1, catalogue: 2, 'approved-design': 3, human: 4 };

/** Key under which two terms are the same entry: domain, normalised term, bounded context. */
export function termKey(term: Pick<GlossaryTerm, 'domain' | 'term' | 'boundedContext'>): string {
    return `${term.domain}|${normaliseTerm(term.term)}|${(term.boundedContext ?? '').toLowerCase()}`;
}

/** Lower-case, letters and digits only: `Card Account` == `cardAccount` == `card_account`. */
export function normaliseTerm(value: string): string {
    return value.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** Splits an identifier into its words: `cardholderName` → cardholder, name; `card-authorisation` → card, authorisation. */
export function identifierTokens(identifier: string): string[] {
    return identifier
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
        .split(/[^A-Za-z0-9]+/)
        .map((token) => token.toLowerCase())
        .filter((token) => token.length > 0);
}

/** Merges the new term into the existing one when the new source ranks at least as high. */
export function mergeTerm(existing: GlossaryTerm, incoming: GlossaryTerm): GlossaryTerm {
    if (SOURCE_RANK[incoming.source] < SOURCE_RANK[existing.source]) {
        // A lower-ranked source never overwrites, but its aliases are still useful.
        return { ...existing, aliases: uniqueAliases([...existing.aliases, ...incoming.aliases], existing.term) };
    }
    return {
        ...incoming,
        aliases: uniqueAliases([...existing.aliases, ...incoming.aliases], incoming.term),
        confidence: Math.max(existing.confidence, incoming.confidence)
    };
}

function uniqueAliases(aliases: string[], term: string): string[] {
    const seen = new Set<string>([normaliseTerm(term)]);
    const result: string[] = [];
    for (const alias of aliases) {
        const key = normaliseTerm(alias);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        result.push(alias);
    }
    return result.sort((a, b) => a.localeCompare(b));
}

/**
 * The set of word tokens a vocabulary grounds: every term and alias, whole and
 * split into words (`CardAccount` grounds "cardaccount", "card" and "account").
 */
export function vocabularyOf(terms: Iterable<GlossaryTerm>): Set<string> {
    const vocabulary = new Set<string>();
    for (const term of terms) {
        for (const phrase of [term.term, ...term.aliases]) {
            vocabulary.add(normaliseTerm(phrase));
            for (const token of identifierTokens(phrase)) vocabulary.add(token);
        }
    }
    vocabulary.delete('');
    return vocabulary;
}

/** In-memory glossary, seeded with the catalogue vocabulary. Used in mock mode and tests. */
export class InMemoryUbiquitousLanguage implements UbiquitousLanguage {
    readonly name = 'in-memory-language';

    private readonly entries = new Map<string, GlossaryTerm>();

    constructor(seed: GlossaryTerm[] = catalogueGlossary()) {
        for (const term of seed) this.entries.set(termKey(term), term);
    }

    async terms(domain: DomainId, query: TermQuery = {}): Promise<GlossaryTerm[]> {
        const minConfidence = query.minConfidence ?? 0;
        return Array.from(this.entries.values())
            .filter((term) => term.domain === domain)
            .filter((term) => !query.boundedContext || !term.boundedContext || term.boundedContext.toLowerCase() === query.boundedContext.toLowerCase())
            .filter((term) => term.confidence >= minConfidence)
            .filter((term) => !query.sources || query.sources.includes(term.source))
            .sort(byTerm);
    }

    async learn(terms: GlossaryTerm[]): Promise<LearnReport> {
        const report: LearnReport = { added: 0, updated: 0 };
        for (const raw of terms) {
            const term = GlossaryTermSchema.parse(raw);
            const key = termKey(term);
            const existing = this.entries.get(key);
            if (existing) {
                const merged = mergeTerm(existing, term);
                if (JSON.stringify(merged) !== JSON.stringify(existing)) report.updated += 1;
                this.entries.set(key, merged);
            } else {
                this.entries.set(key, term);
                report.added += 1;
            }
        }
        return report;
    }

    /** Every term, for inspection and tests. */
    all(): GlossaryTerm[] {
        return Array.from(this.entries.values()).sort(byTerm);
    }
}

export function byTerm(a: GlossaryTerm, b: GlossaryTerm): number {
    return a.domain.localeCompare(b.domain) || a.term.localeCompare(b.term) || (a.boundedContext ?? '').localeCompare(b.boundedContext ?? '');
}

// ---------------------------------------------------------------------------------------------
// Catalogue vocabulary: the language each domain is designed in before anything is learned.
// Kept deliberately concrete (BIAN vocabulary, banking terms, protected fields): a design that
// speaks it is grounded; a design that does not is asked to justify or drop the term.
// ---------------------------------------------------------------------------------------------

type Seed = [term: string, kind: TermKind, definition: string, aliases?: string[]];

const CATALOGUE_TERMS: Record<DomainId, Seed[]> = {
    accounts: [
        ['CurrentAccount', 'aggregate', 'A customer current account: identity, currency, balances, status and lifecycle.', ['account', 'current account']],
        ['SavingsAccount', 'aggregate', 'An interest-bearing deposit account with withdrawal rules.', ['savings']],
        ['AccountHold', 'aggregate', 'An earmark that reduces the available balance until released or expired.', ['hold', 'earmark']],
        ['Balance', 'value', 'Ledger balance of an account; the available balance is the ledger balance minus holds.', ['ledger balance', 'available balance', 'availableBalance']],
        ['IBAN', 'field', 'International bank account number of the account (CONFIDENTIAL, encrypted at rest).', ['account number', 'accountNumber']],
        ['Statement', 'entity', 'Periodic statement of the movements of an account.', ['statement period']],
        ['Interest', 'concept', 'Credit interest accrued on deposit balances and posted through the ledger.', ['interest rate', 'accrual']],
        ['Dormancy', 'policy', 'An account without customer-initiated activity for the regulatory period becomes dormant.', ['dormant', 'inactive']],
        ['Overdraft', 'concept', 'An authorised negative balance up to an agreed limit.', ['overdraft limit']],
        ['Customer', 'role', 'The KYC-verified party that owns the account (customer domain).', ['customerId', 'account holder']],
        ['openAccount', 'command', 'Open an account for a verified customer.'],
        ['closeAccount', 'command', 'Close an account with a zero balance.'],
        ['placeHold', 'command', 'Earmark funds on an account.'],
        ['releaseHold', 'command', 'Release an earmark.'],
        ['AccountOpened', 'event', 'An account was opened.'],
        ['AccountClosed', 'event', 'An account was closed.'],
        ['HoldPlaced', 'event', 'Funds were earmarked.'],
        ['HoldReleased', 'event', 'An earmark was released.'],
        ['Currency', 'value', 'ISO 4217 currency of the account (AED by default).', ['AED', 'currency code']],
        ['AccountStatus', 'value', 'ACTIVE, DORMANT, BLOCKED or CLOSED.', ['status', 'blocked', 'closed', 'active']]
    ],
    cards: [
        ['CardAccount', 'aggregate', 'An issued payment card linked to a current account: masked PAN, expiry, status and limits.', ['card', 'payment card', 'issued card']],
        ['Authorisation', 'aggregate', 'A real-time decision on a card transaction requested by a merchant or acquirer.', ['authorization', 'auth', 'authorise', 'authorize']],
        ['PAN', 'field', 'Primary account number; RESTRICTED, only ever stored as a token (PCI-DSS 3.4/3.5).', ['card number', 'cardNumber', 'primary account number', 'maskedPan', 'panToken']],
        ['CVV', 'field', 'Card verification value: sensitive authentication data, never stored (PCI-DSS 3.3.1).', ['cvv2', 'cvc', 'security code']],
        ['PIN', 'field', 'Cardholder PIN and PIN block: sensitive authentication data, never stored.', ['pinBlock']],
        ['ExpiryDate', 'field', 'Card expiry month and year (CONFIDENTIAL, encrypted).', ['expiry', 'expiration']],
        ['Cardholder', 'role', 'The customer to whom the card is issued.', ['cardholderName', 'card holder']],
        ['Merchant', 'role', 'The acceptor of a card payment identified by a merchant id and category code.', ['merchantId', 'merchant category', 'MCC', 'acquirer']],
        ['Decision', 'value', 'APPROVED or DECLINED, with an ISO 8583 style reason code.', ['reasonCode', 'approved', 'declined', 'decline']],
        ['SpendingLimit', 'policy', 'Daily and per-transaction limits enforced at authorisation.', ['dailyLimit', 'limit', 'transaction limit']],
        ['Tokenisation', 'policy', 'PAN is replaced by a token at ingress; the vault holds the mapping under HSM keys.', ['token', 'tokenization', 'vault']],
        ['Dispute', 'aggregate', 'A cardholder chargeback or dispute case on a transaction.', ['chargeback', 'case']],
        ['issueCard', 'command', 'Issue a card against a current account.'],
        ['activateCard', 'command', 'Activate an issued card.'],
        ['blockCard', 'command', 'Block a card (lost, stolen or fraud).'],
        ['authoriseTransaction', 'command', 'Decide a card transaction in real time.'],
        ['CardIssued', 'event', 'A card was issued.'],
        ['CardBlocked', 'event', 'A card was blocked.'],
        ['TransactionAuthorised', 'event', 'An authorisation decision was made.'],
        ['TransactionDeclined', 'event', 'A transaction was declined.'],
        ['CardStatus', 'value', 'ACTIVE, BLOCKED or EXPIRED.', ['status', 'expired']],
        ['CDE', 'concept', 'The cardholder-data environment: every component that stores, processes or transmits cardholder data.', ['cardholder data environment', 'cardholder data']]
    ],
    payments: [
        ['PaymentOrder', 'aggregate', 'An instruction to move funds between a debtor and a creditor account.', ['payment', 'payment instruction', 'transfer', 'order']],
        ['Debtor', 'role', 'The party whose account is debited.', ['debtorAccount', 'payer', 'originator']],
        ['Creditor', 'role', 'The party whose account is credited.', ['creditorAccount', 'payee', 'beneficiary']],
        ['Settlement', 'concept', 'Final transfer of funds between banks through the payment system (UAEFTS, IPP).', ['settled', 'clearing', 'settlementDate']],
        ['PaymentStatus', 'value', 'RECEIVED, VALIDATED, SETTLED, REJECTED or RETURNED.', ['status', 'rejected', 'returned', 'pending']],
        ['IdempotencyKey', 'policy', 'A client-supplied key that makes a payment instruction safe to retry exactly once.', ['idempotency', 'endToEndId', 'end-to-end id']],
        ['ISO20022', 'concept', 'Message standard of the payment rails (pacs.008, pain.001, camt.054).', ['pacs.008', 'pain.001', 'camt']],
        ['Screening', 'policy', 'Sanctions and AML screening every payment passes before execution.', ['sanctions', 'AML', 'fraud check']],
        ['Fee', 'value', 'Charge applied to the payment.', ['charges', 'fees']],
        ['Remittance', 'value', 'Unstructured or structured remittance information carried with the payment.', ['remittanceInformation', 'reference']],
        ['initiatePayment', 'command', 'Create and validate a payment order.'],
        ['executePayment', 'command', 'Submit a validated payment for settlement.'],
        ['returnPayment', 'command', 'Return a settled payment.'],
        ['PaymentInitiated', 'event', 'A payment order was received and validated.'],
        ['PaymentSettled', 'event', 'The payment was settled.'],
        ['PaymentRejected', 'event', 'The payment was rejected.'],
        ['Amount', 'value', 'Monetary amount with ISO 4217 currency.', ['currency', 'instructedAmount']],
        ['ValueDate', 'value', 'Date on which funds become available.', ['executionDate', 'requestedExecutionDate']],
        ['PaymentScheme', 'concept', 'The rail a payment travels on: UAEFTS, IPP, SWIFT, card scheme.', ['scheme', 'rail', 'UAEFTS', 'IPP', 'SWIFT']]
    ],
    lending: [
        ['LoanApplication', 'aggregate', 'A credit request from a customer, from capture to decision.', ['application', 'credit application', 'origination']],
        ['LoanAccount', 'aggregate', 'A disbursed loan with its schedule, balance and arrears.', ['loan', 'facility', 'credit facility']],
        ['Affordability', 'policy', 'Debt-burden ratio and income verification required by the CBUAE before approval.', ['debt burden ratio', 'DBR', 'income']],
        ['CreditDecision', 'value', 'APPROVED, DECLINED or REFERRED, with the reason.', ['decision', 'referred', 'underwriting']],
        ['RepaymentSchedule', 'entity', 'Instalments (principal and interest) due over the tenor.', ['instalment', 'installment', 'schedule', 'tenor']],
        ['Arrears', 'concept', 'Overdue instalments and days past due.', ['overdue', 'days past due', 'DPD', 'delinquency']],
        ['Provisioning', 'policy', 'IFRS 9 staging and expected credit loss provisions.', ['IFRS 9', 'stage', 'expected credit loss', 'ECL']],
        ['Collateral', 'entity', 'Security pledged against the facility.', ['security', 'guarantee']],
        ['Disbursement', 'concept', 'Payment of the approved amount to the customer.', ['disburse', 'drawdown']],
        ['InterestRate', 'value', 'Rate applied to the outstanding principal.', ['rate', 'APR', 'pricing']],
        ['submitApplication', 'command', 'Capture a loan application.'],
        ['decideApplication', 'command', 'Record the credit decision.'],
        ['disburseLoan', 'command', 'Disburse an approved loan.'],
        ['ApplicationSubmitted', 'event', 'A loan application was captured.'],
        ['LoanApproved', 'event', 'A loan was approved.'],
        ['LoanDisbursed', 'event', 'A loan was disbursed.'],
        ['InstalmentPaid', 'event', 'An instalment was repaid.'],
        ['Principal', 'value', 'Outstanding principal amount.', ['outstanding', 'balance']],
        ['LoanProduct', 'entity', 'A lending product with its pricing, tenor range and eligibility rules.', ['product', 'personal loan', 'mortgage', 'auto loan']],
        ['ProfitRate', 'value', 'Rate of a Sharia-compliant facility (murabaha, ijara), the counterpart of an interest rate.', ['profit', 'murabaha', 'ijara', 'islamic finance']],
        ['CreditAssessment', 'concept', 'Underwriting of an application: scoring, affordability, bureau check.', ['assess', 'assessed', 'credit score', 'scoring']],
        ['CreditBureau', 'role', 'The Al Etihad Credit Bureau (AECB): source of the applicant credit report and score.', ['bureau', 'AECB', 'credit report']]
    ],
    customer: [
        ['CustomerProfile', 'aggregate', 'The master record of a customer: identity, contact details, KYC status.', ['customer', 'party', 'CIF']],
        ['KYC', 'policy', 'Know-your-customer verification (identity, address, source of funds) before onboarding.', ['know your customer', 'verification', 'verify', 'verified', 'onboarding']],
        ['FullName', 'field', 'Legal name of the customer as on the identity document (CONFIDENTIAL).', ['full name', 'given name', 'family name', 'legal name']],
        ['EmiratesID', 'field', 'UAE identity document number (RESTRICTED, encrypted).', ['emirates id', 'identity document', 'nationalId']],
        ['Passport', 'field', 'Passport number (RESTRICTED, encrypted).', ['passportNumber']],
        ['DateOfBirth', 'field', 'Date of birth (RESTRICTED).', ['dob', 'birthDate']],
        ['Consent', 'aggregate', 'A customer permission to process or share data, with purpose and expiry.', ['data sharing consent', 'permission', 'scope', 'purpose', 'granted', 'withdrawn', 'revoke', 'revoked']],
        ['UAEPASS', 'concept', 'The UAE national digital identity used to verify a customer remotely.', ['UAE PASS', 'uae-pass', 'digital identity', 'national id']],
        ['RiskRating', 'value', 'AML risk rating of the customer (LOW, MEDIUM, HIGH).', ['risk', 'PEP', 'screening']],
        ['ContactDetails', 'value', 'Phone, e-mail and address of the customer.', ['address', 'phone', 'email', 'mobile']],
        ['Segment', 'value', 'Commercial segment (retail, affluent, SME).', ['retail', 'affluent', 'SME']],
        ['onboardCustomer', 'command', 'Create a customer after KYC.'],
        ['updateContactDetails', 'command', 'Change contact details.'],
        ['recordConsent', 'command', 'Record a consent decision.'],
        ['CustomerOnboarded', 'event', 'A customer was onboarded.'],
        ['KycRenewed', 'event', 'KYC was renewed.'],
        ['ConsentRecorded', 'event', 'A consent was recorded or withdrawn.'],
        ['CustomerStatus', 'value', 'PROSPECT, ACTIVE, SUSPENDED or CLOSED.', ['status']]
    ],
    ledger: [
        ['JournalEntry', 'aggregate', 'A balanced set of postings (debits equal credits) recorded atomically.', ['journal', 'entry', 'transaction']],
        ['Posting', 'entity', 'One debit or credit line of a journal entry against a ledger account.', ['postings', 'line', 'debit', 'credit', 'direction']],
        ['LedgerAccount', 'aggregate', 'A general-ledger account in the chart of accounts.', ['GL account', 'chart of accounts', 'account']],
        ['DoubleEntry', 'policy', 'Every journal entry balances to zero per currency; the ledger is append-only.', ['double-entry', 'balanced', 'append-only', 'immutable']],
        ['TrialBalance', 'entity', 'Balances of all ledger accounts at a point in time.', ['balance', 'closing balance']],
        ['AccountingPeriod', 'entity', 'Period that can be open or closed for posting.', ['period', 'period close', 'closed period']],
        ['Reversal', 'concept', 'A correcting entry that reverses an earlier one; entries are never edited.', ['reverse', 'correction']],
        ['Reconciliation', 'policy', 'Matching ledger balances to external statements.', ['reconcile', 'matching']],
        ['postJournalEntry', 'command', 'Record a balanced journal entry.'],
        ['reverseJournalEntry', 'command', 'Reverse an earlier entry.'],
        ['closePeriod', 'command', 'Close an accounting period.'],
        ['JournalEntryPosted', 'event', 'A journal entry was recorded.'],
        ['JournalEntryReversed', 'event', 'An entry was reversed.'],
        ['PeriodClosed', 'event', 'A period was closed.'],
        ['Amount', 'value', 'Monetary amount with ISO 4217 currency and sign by posting side.', ['currency', 'AED']],
        ['Sovereign', 'concept', 'The ledger is the authoritative, in-country record of every balance movement.', ['authoritative', 'source of truth']]
    ],
    'open-finance': [
        ['DataSharingConsent', 'aggregate', 'A customer authorisation for a third-party provider to access account data or initiate payments.', ['consent', 'permission']],
        ['ThirdPartyProvider', 'role', 'A licensed TPP (AISP or PISP) accredited under the CBUAE Open Finance Framework.', ['TPP', 'AISP', 'PISP', 'participant']],
        ['AccountAccessRequest', 'aggregate', 'A TPP request to read account information under a consent.', ['access request', 'account information']],
        ['PaymentInitiationRequest', 'aggregate', 'A TPP request to initiate a payment under a consent.', ['payment initiation']],
        ['FAPI2', 'policy', 'Financial-grade API security profile: sender-constrained tokens (DPoP or mTLS), PAR, PKCE.', ['FAPI 2.0', 'DPoP', 'sender constrained', 'mTLS']],
        ['SCA', 'policy', 'Strong customer authentication when the customer authorises a consent.', ['strong customer authentication', 'authentication']],
        ['ConsentStatus', 'value', 'AWAITING_AUTHORISATION, AUTHORISED, REVOKED or EXPIRED.', ['status', 'revoked', 'authorised', 'expired']],
        ['Permissions', 'value', 'The data clusters or payment scopes a consent grants.', ['scope', 'permission set', 'data cluster']],
        ['APIProduct', 'concept', 'A published open-finance API with its version and SLA.', ['api product', 'api version']],
        ['Channel', 'concept', 'A customer-facing channel (mobile, web, partner) calling the bank.', ['mobile', 'web', 'partner channel']],
        ['createConsent', 'command', 'Register a consent request from a TPP.'],
        ['authoriseConsent', 'command', 'Customer authorises the consent after SCA.'],
        ['revokeConsent', 'command', 'Revoke a consent.'],
        ['serveAccountInformation', 'command', 'Serve account information to a TPP under an authorised consent.'],
        ['ConsentCreated', 'event', 'A consent request was registered.'],
        ['ConsentAuthorised', 'event', 'The customer authorised a consent.'],
        ['ConsentRevoked', 'event', 'A consent was revoked.'],
        ['AccountInformationServed', 'event', 'Data was served to a TPP.'],
        ['Outcome', 'value', 'SERVED, DENIED or ERROR for an access request.', ['outcome', 'denied']]
    ]
};

const CATALOGUE_LEARNED_AT = '2026-09-29T00:00:00.000Z';

/** The catalogue vocabulary of one or every domain, including the profile's BIAN service domains and protected fields. */
export function catalogueGlossary(domain?: DomainId): GlossaryTerm[] {
    const domains = domain ? [domain] : (Object.keys(CATALOGUE_TERMS) as DomainId[]);
    const unique = new Map<string, GlossaryTerm>();
    const add = (term: GlossaryTerm) => {
        const key = termKey(term);
        const existing = unique.get(key);
        // The hand-written seed wins over a profile field with the same key (`PAN` over `pan`); aliases accumulate.
        unique.set(key, existing ? mergeTerm(term, existing) : term);
    };
    for (const id of domains) {
        const profile = DOMAIN_CATALOGUE[id];
        for (const [term, kind, definition, aliases] of CATALOGUE_TERMS[id]) {
            add({ term, kind, definition, domain: id, aliases: aliases ?? [], source: 'catalogue', confidence: 1, learnedAt: CATALOGUE_LEARNED_AT });
        }
        for (const bian of profile.bianServiceDomains) {
            add({ term: bian, kind: 'concept', definition: `BIAN service domain implemented by the ${profile.name} domain.`, domain: id, aliases: [], source: 'catalogue', confidence: 1, learnedAt: CATALOGUE_LEARNED_AT });
        }
        for (const field of profile.sensitiveFields) {
            add({ term: field, kind: 'field', definition: `Sensitive ${profile.name} field: never stored in clear (tokenised, encrypted or hashed by policy).`, domain: id, aliases: [], source: 'catalogue', confidence: 1, learnedAt: CATALOGUE_LEARNED_AT });
        }
        for (const field of profile.forbiddenFields) {
            add({ term: field, kind: 'field', definition: `Forbidden ${profile.name} field: sensitive authentication data that is never stored.`, domain: id, aliases: [], source: 'catalogue', confidence: 1, learnedAt: CATALOGUE_LEARNED_AT });
        }
    }
    return Array.from(unique.values()).sort(byTerm);
}
