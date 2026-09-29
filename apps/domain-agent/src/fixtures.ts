import type { DomainId, ScriptedRule } from '@redbank/shared-core';
import { DOMAIN_IDS } from '@redbank/shared-core';
import type { ServiceDesign, ServiceRequest } from './schemas';

/**
 * Mock-mode fixtures: one representative design per domain, matched on the
 * `Domain: <Name> (<id>)` line of the design prompt. Two of them deliberately
 * violate the domain policy (cards stores a CVV and a clear PAN, the ledger asks
 * for external exposure) so the demo shows the deterministic repair.
 */
const AED_CURRENCIES = ['AED', 'USD', 'EUR', 'GBP'];

const designs: Record<DomainId, ServiceDesign> = {
    accounts: {
        serviceName: 'accounts-current-account',
        summary: 'Current account lifecycle, balances and holds for retail customers.',
        bianServiceDomain: 'Current Account',
        aggregates: [
            {
                name: 'CurrentAccount',
                description: 'A customer current account with its balances and status.',
                identifier: 'accountId',
                fields: [
                    { name: 'accountId', type: 'uuid', classification: 'INTERNAL', required: true, protection: 'NONE' },
                    { name: 'iban', type: 'string', classification: 'CONFIDENTIAL', required: true, protection: 'NONE', description: 'UAE IBAN' },
                    { name: 'customerId', type: 'uuid', classification: 'INTERNAL', required: true, protection: 'NONE' },
                    { name: 'currency', type: 'enum', classification: 'INTERNAL', required: true, protection: 'NONE', enumValues: AED_CURRENCIES },
                    { name: 'balance', type: 'decimal', classification: 'CONFIDENTIAL', required: true, protection: 'NONE' },
                    { name: 'availableBalance', type: 'decimal', classification: 'CONFIDENTIAL', required: true, protection: 'NONE' },
                    { name: 'status', type: 'enum', classification: 'INTERNAL', required: true, protection: 'NONE', enumValues: ['ACTIVE', 'DORMANT', 'BLOCKED', 'CLOSED'] },
                    { name: 'openedAt', type: 'timestamp', classification: 'INTERNAL', required: true, protection: 'NONE' }
                ]
            },
            {
                name: 'AccountHold',
                description: 'An earmarked amount that reduces the available balance.',
                identifier: 'holdId',
                fields: [
                    { name: 'holdId', type: 'uuid', classification: 'INTERNAL', required: true, protection: 'NONE' },
                    { name: 'accountId', type: 'uuid', classification: 'INTERNAL', required: true, protection: 'NONE' },
                    { name: 'amount', type: 'decimal', classification: 'CONFIDENTIAL', required: true, protection: 'NONE' },
                    { name: 'reason', type: 'string', classification: 'INTERNAL', required: true, protection: 'NONE' },
                    { name: 'expiresAt', type: 'timestamp', classification: 'INTERNAL', required: false, protection: 'NONE' }
                ]
            }
        ],
        commands: [
            { name: 'openAccount', description: 'Open a current account for a verified customer.', aggregate: 'CurrentAccount', inputFields: ['customerId', 'currency'], emits: 'AccountOpened' },
            { name: 'placeHold', description: 'Earmark funds against the account.', aggregate: 'AccountHold', inputFields: ['accountId', 'amount', 'reason', 'expiresAt'], emits: 'HoldPlaced' },
            { name: 'releaseHold', description: 'Release an earmark.', aggregate: 'AccountHold', inputFields: ['holdId'], emits: 'HoldReleased' },
            { name: 'closeAccount', description: 'Close an account with zero balance.', aggregate: 'CurrentAccount', inputFields: ['accountId'], emits: 'AccountClosed' }
        ],
        queries: [
            { name: 'getAccount', description: 'Account details and status.', aggregate: 'CurrentAccount', parameters: ['accountId'] },
            { name: 'getBalance', description: 'Ledger and available balance.', aggregate: 'CurrentAccount', parameters: ['accountId'] }
        ],
        events: [
            { name: 'AccountOpened', description: 'A current account was opened.', aggregate: 'CurrentAccount', fields: ['accountId', 'customerId', 'currency', 'openedAt'] },
            { name: 'HoldPlaced', description: 'Funds were earmarked.', aggregate: 'AccountHold', fields: ['holdId', 'accountId', 'amount'] },
            { name: 'HoldReleased', description: 'An earmark was released.', aggregate: 'AccountHold', fields: ['holdId', 'accountId'] },
            { name: 'AccountClosed', description: 'An account was closed.', aggregate: 'CurrentAccount', fields: ['accountId'] }
        ],
        dependencies: [
            { service: 'ledger-postings', purpose: 'Balance movements are journal entries in the sovereign ledger.', kind: 'sync' },
            { service: 'customer-profile', purpose: 'Only KYC-verified customers may open accounts.', kind: 'sync' }
        ],
        security: { externalExposure: true, authentication: 'FAPI2', dataResidency: 'UAE' },
        rationale: 'Balances stay authoritative in the ledger; the account service owns lifecycle and holds.'
    },
    cards: {
        serviceName: 'card-authorisation',
        summary: 'Card issuing and real-time authorisation for the cards CDE.',
        bianServiceDomain: 'Card Authorization',
        aggregates: [
            {
                name: 'CardAccount',
                description: 'An issued payment card linked to a current account.',
                identifier: 'cardId',
                fields: [
                    { name: 'cardId', type: 'uuid', classification: 'INTERNAL', required: true, protection: 'NONE' },
                    { name: 'pan', type: 'string', classification: 'CONFIDENTIAL', required: true, protection: 'NONE', description: 'Primary account number' },
                    { name: 'cvv', type: 'string', classification: 'RESTRICTED', required: true, protection: 'NONE', description: 'Card verification value' },
                    { name: 'expiryDate', type: 'date', classification: 'CONFIDENTIAL', required: true, protection: 'NONE' },
                    { name: 'cardholderName', type: 'string', classification: 'CONFIDENTIAL', required: true, protection: 'NONE' },
                    { name: 'accountId', type: 'uuid', classification: 'INTERNAL', required: true, protection: 'NONE' },
                    { name: 'status', type: 'enum', classification: 'INTERNAL', required: true, protection: 'NONE', enumValues: ['ACTIVE', 'BLOCKED', 'EXPIRED'] },
                    { name: 'dailyLimit', type: 'decimal', classification: 'INTERNAL', required: true, protection: 'NONE' }
                ]
            },
            {
                name: 'Authorisation',
                description: 'A real-time authorisation decision for a card transaction.',
                identifier: 'authorisationId',
                fields: [
                    { name: 'authorisationId', type: 'uuid', classification: 'INTERNAL', required: true, protection: 'NONE' },
                    { name: 'cardId', type: 'uuid', classification: 'INTERNAL', required: true, protection: 'NONE' },
                    { name: 'amount', type: 'decimal', classification: 'CONFIDENTIAL', required: true, protection: 'NONE' },
                    { name: 'currency', type: 'enum', classification: 'INTERNAL', required: true, protection: 'NONE', enumValues: AED_CURRENCIES },
                    { name: 'merchantId', type: 'string', classification: 'INTERNAL', required: true, protection: 'NONE' },
                    { name: 'decision', type: 'enum', classification: 'INTERNAL', required: true, protection: 'NONE', enumValues: ['APPROVED', 'DECLINED'] },
                    { name: 'reasonCode', type: 'string', classification: 'INTERNAL', required: false, protection: 'NONE' },
                    { name: 'authorisedAt', type: 'timestamp', classification: 'INTERNAL', required: true, protection: 'NONE' }
                ]
            }
        ],
        commands: [
            { name: 'issueCard', description: 'Issue a card against a current account.', aggregate: 'CardAccount', inputFields: ['accountId', 'cardholderName', 'dailyLimit'], emits: 'CardIssued' },
            { name: 'authoriseTransaction', description: 'Decide a card transaction in real time.', aggregate: 'Authorisation', inputFields: ['cardId', 'amount', 'currency', 'merchantId'], emits: 'TransactionAuthorised' },
            { name: 'blockCard', description: 'Block a card (lost, stolen, fraud).', aggregate: 'CardAccount', inputFields: ['cardId'], emits: 'CardBlocked' }
        ],
        queries: [
            { name: 'getCard', description: 'Card status and masked PAN.', aggregate: 'CardAccount', parameters: ['cardId'] },
            { name: 'listAuthorisations', description: 'Recent authorisations for a card.', aggregate: 'Authorisation', parameters: ['cardId'] }
        ],
        events: [
            { name: 'CardIssued', description: 'A card was issued.', aggregate: 'CardAccount', fields: ['cardId', 'accountId', 'expiryDate'] },
            { name: 'TransactionAuthorised', description: 'An authorisation decision was made.', aggregate: 'Authorisation', fields: ['authorisationId', 'cardId', 'amount', 'currency', 'decision', 'authorisedAt'] },
            { name: 'CardBlocked', description: 'A card was blocked.', aggregate: 'CardAccount', fields: ['cardId'] }
        ],
        dependencies: [
            { service: 'accounts-current-account', purpose: 'Available balance check and hold placement.', kind: 'sync' },
            { service: 'ledger-postings', purpose: 'Settled transactions are posted asynchronously.', kind: 'async' }
        ],
        security: { externalExposure: true, authentication: 'FAPI2', dataResidency: 'UAE' },
        rationale: 'Authorisation must answer in under 100 ms; the PAN is needed for scheme messages.'
    },
    payments: {
        serviceName: 'payments-payment-order',
        summary: 'Payment initiation, screening and execution over UAE IPP, UAEFTS and SWIFT.',
        bianServiceDomain: 'Payment Order',
        aggregates: [
            {
                name: 'PaymentOrder',
                description: 'A customer-initiated credit transfer through its lifecycle.',
                identifier: 'paymentId',
                fields: [
                    { name: 'paymentId', type: 'uuid', classification: 'INTERNAL', required: true, protection: 'NONE' },
                    { name: 'endToEndId', type: 'string', classification: 'INTERNAL', required: true, protection: 'NONE', description: 'ISO 20022 EndToEndId' },
                    { name: 'debtorIban', type: 'string', classification: 'CONFIDENTIAL', required: true, protection: 'NONE' },
                    { name: 'creditorIban', type: 'string', classification: 'CONFIDENTIAL', required: true, protection: 'NONE' },
                    { name: 'amount', type: 'decimal', classification: 'CONFIDENTIAL', required: true, protection: 'NONE' },
                    { name: 'currency', type: 'enum', classification: 'INTERNAL', required: true, protection: 'NONE', enumValues: AED_CURRENCIES },
                    { name: 'scheme', type: 'enum', classification: 'INTERNAL', required: true, protection: 'NONE', enumValues: ['IPP', 'UAEFTS', 'SWIFT'] },
                    { name: 'status', type: 'enum', classification: 'INTERNAL', required: true, protection: 'NONE', enumValues: ['INITIATED', 'SCREENED', 'EXECUTED', 'REJECTED', 'SETTLED'] },
                    { name: 'screeningResult', type: 'enum', classification: 'INTERNAL', required: false, protection: 'NONE', enumValues: ['CLEAR', 'HIT', 'PENDING'] },
                    { name: 'initiatedAt', type: 'timestamp', classification: 'INTERNAL', required: true, protection: 'NONE' }
                ]
            }
        ],
        commands: [
            { name: 'initiatePayment', description: 'Create a payment order (pain.001).', aggregate: 'PaymentOrder', inputFields: ['endToEndId', 'debtorIban', 'creditorIban', 'amount', 'currency', 'scheme'], emits: 'PaymentInitiated' },
            { name: 'screenPayment', description: 'AML/CFT and sanctions screening.', aggregate: 'PaymentOrder', inputFields: ['paymentId'], emits: 'PaymentScreened' },
            { name: 'executePayment', description: 'Submit to the scheme (pacs.008).', aggregate: 'PaymentOrder', inputFields: ['paymentId'], emits: 'PaymentExecuted' }
        ],
        queries: [
            { name: 'getPayment', description: 'Payment order details.', aggregate: 'PaymentOrder', parameters: ['paymentId'] },
            { name: 'getPaymentStatus', description: 'Status by end-to-end id.', aggregate: 'PaymentOrder', parameters: ['endToEndId'] }
        ],
        events: [
            { name: 'PaymentInitiated', description: 'A payment order was created.', aggregate: 'PaymentOrder', fields: ['paymentId', 'endToEndId', 'amount', 'currency', 'scheme'] },
            { name: 'PaymentScreened', description: 'Screening finished.', aggregate: 'PaymentOrder', fields: ['paymentId', 'screeningResult'] },
            { name: 'PaymentExecuted', description: 'The payment was sent to the scheme.', aggregate: 'PaymentOrder', fields: ['paymentId', 'endToEndId', 'status'] }
        ],
        dependencies: [
            { service: 'accounts-current-account', purpose: 'Debit hold on the debtor account.', kind: 'sync' },
            { service: 'aml-screening', purpose: 'Sanctions and AML screening.', kind: 'sync' },
            { service: 'ledger-postings', purpose: 'Settlement postings.', kind: 'async' }
        ],
        security: { externalExposure: true, authentication: 'FAPI2', dataResidency: 'UAE' }
    },
    lending: {
        serviceName: 'lending-loan-origination',
        summary: 'Loan application, credit assessment, approval and disbursement.',
        bianServiceDomain: 'Consumer Loan',
        aggregates: [
            {
                name: 'LoanApplication',
                description: 'A customer application for a credit product.',
                identifier: 'applicationId',
                fields: [
                    { name: 'applicationId', type: 'uuid', classification: 'INTERNAL', required: true, protection: 'NONE' },
                    { name: 'customerId', type: 'uuid', classification: 'INTERNAL', required: true, protection: 'NONE' },
                    { name: 'emiratesId', type: 'string', classification: 'RESTRICTED', required: true, protection: 'NONE' },
                    { name: 'product', type: 'enum', classification: 'INTERNAL', required: true, protection: 'NONE', enumValues: ['PERSONAL', 'AUTO', 'MORTGAGE', 'MURABAHA'] },
                    { name: 'requestedAmount', type: 'decimal', classification: 'CONFIDENTIAL', required: true, protection: 'NONE' },
                    { name: 'tenorMonths', type: 'integer', classification: 'INTERNAL', required: true, protection: 'NONE' },
                    { name: 'monthlyIncome', type: 'decimal', classification: 'CONFIDENTIAL', required: true, protection: 'NONE' },
                    { name: 'creditScore', type: 'integer', classification: 'CONFIDENTIAL', required: false, protection: 'NONE' },
                    { name: 'decision', type: 'enum', classification: 'INTERNAL', required: true, protection: 'NONE', enumValues: ['PENDING', 'APPROVED', 'DECLINED'] },
                    { name: 'submittedAt', type: 'timestamp', classification: 'INTERNAL', required: true, protection: 'NONE' }
                ]
            },
            {
                name: 'Loan',
                description: 'A disbursed loan under servicing.',
                identifier: 'loanId',
                fields: [
                    { name: 'loanId', type: 'uuid', classification: 'INTERNAL', required: true, protection: 'NONE' },
                    { name: 'applicationId', type: 'uuid', classification: 'INTERNAL', required: true, protection: 'NONE' },
                    { name: 'principal', type: 'decimal', classification: 'CONFIDENTIAL', required: true, protection: 'NONE' },
                    { name: 'profitRate', type: 'decimal', classification: 'INTERNAL', required: true, protection: 'NONE' },
                    { name: 'status', type: 'enum', classification: 'INTERNAL', required: true, protection: 'NONE', enumValues: ['ACTIVE', 'CLOSED', 'DEFAULTED'] },
                    { name: 'disbursedAt', type: 'timestamp', classification: 'INTERNAL', required: true, protection: 'NONE' }
                ]
            }
        ],
        commands: [
            { name: 'submitApplication', description: 'Submit a loan application.', aggregate: 'LoanApplication', inputFields: ['customerId', 'emiratesId', 'product', 'requestedAmount', 'tenorMonths', 'monthlyIncome'], emits: 'ApplicationSubmitted' },
            { name: 'assessCredit', description: 'Run the credit decision with bureau data.', aggregate: 'LoanApplication', inputFields: ['applicationId'], emits: 'CreditAssessed' },
            { name: 'approveApplication', description: 'Approve an assessed application.', aggregate: 'LoanApplication', inputFields: ['applicationId'] },
            { name: 'disburseLoan', description: 'Disburse the approved amount.', aggregate: 'Loan', inputFields: ['applicationId', 'principal', 'profitRate'], emits: 'LoanDisbursed' }
        ],
        queries: [
            { name: 'getApplication', description: 'Application status.', aggregate: 'LoanApplication', parameters: ['applicationId'] },
            { name: 'getLoan', description: 'Loan details.', aggregate: 'Loan', parameters: ['loanId'] }
        ],
        events: [
            { name: 'ApplicationSubmitted', description: 'A loan application was received.', aggregate: 'LoanApplication', fields: ['applicationId', 'customerId', 'product', 'requestedAmount'] },
            { name: 'CreditAssessed', description: 'The credit decision was made.', aggregate: 'LoanApplication', fields: ['applicationId', 'decision'] },
            { name: 'LoanDisbursed', description: 'Funds were disbursed.', aggregate: 'Loan', fields: ['loanId', 'applicationId', 'principal'] }
        ],
        dependencies: [
            { service: 'customer-profile', purpose: 'KYC status and identity.', kind: 'sync' },
            { service: 'credit-bureau-gateway', purpose: 'Al Etihad Credit Bureau score.', kind: 'sync' },
            { service: 'ledger-postings', purpose: 'Disbursement and repayment postings.', kind: 'async' }
        ],
        security: { externalExposure: true, authentication: 'FAPI2', dataResidency: 'UAE' }
    },
    customer: {
        serviceName: 'customer-profile',
        summary: 'Party reference data, eKYC onboarding and consent management.',
        bianServiceDomain: 'Party Reference Data Directory',
        aggregates: [
            {
                name: 'CustomerProfile',
                description: 'The golden record of a retail customer.',
                identifier: 'customerId',
                fields: [
                    { name: 'customerId', type: 'uuid', classification: 'INTERNAL', required: true, protection: 'NONE' },
                    { name: 'fullName', type: 'string', classification: 'CONFIDENTIAL', required: true, protection: 'NONE' },
                    { name: 'emiratesId', type: 'string', classification: 'RESTRICTED', required: true, protection: 'NONE' },
                    { name: 'passportNumber', type: 'string', classification: 'RESTRICTED', required: false, protection: 'NONE' },
                    { name: 'dateOfBirth', type: 'date', classification: 'RESTRICTED', required: true, protection: 'NONE' },
                    { name: 'nationality', type: 'string', classification: 'CONFIDENTIAL', required: true, protection: 'NONE' },
                    { name: 'email', type: 'string', classification: 'CONFIDENTIAL', required: true, protection: 'NONE' },
                    { name: 'phone', type: 'string', classification: 'CONFIDENTIAL', required: true, protection: 'NONE' },
                    { name: 'kycStatus', type: 'enum', classification: 'INTERNAL', required: true, protection: 'NONE', enumValues: ['PENDING', 'VERIFIED', 'REJECTED', 'EXPIRED'] },
                    { name: 'riskRating', type: 'enum', classification: 'INTERNAL', required: true, protection: 'NONE', enumValues: ['LOW', 'MEDIUM', 'HIGH'] },
                    { name: 'createdAt', type: 'timestamp', classification: 'INTERNAL', required: true, protection: 'NONE' }
                ]
            },
            {
                name: 'Consent',
                description: 'A customer consent to process or share data.',
                identifier: 'consentId',
                fields: [
                    { name: 'consentId', type: 'uuid', classification: 'INTERNAL', required: true, protection: 'NONE' },
                    { name: 'customerId', type: 'uuid', classification: 'INTERNAL', required: true, protection: 'NONE' },
                    { name: 'scope', type: 'string', classification: 'INTERNAL', required: true, protection: 'NONE' },
                    { name: 'status', type: 'enum', classification: 'INTERNAL', required: true, protection: 'NONE', enumValues: ['ACTIVE', 'REVOKED', 'EXPIRED'] },
                    { name: 'grantedAt', type: 'timestamp', classification: 'INTERNAL', required: true, protection: 'NONE' },
                    { name: 'expiresAt', type: 'timestamp', classification: 'INTERNAL', required: false, protection: 'NONE' }
                ]
            }
        ],
        commands: [
            { name: 'onboardCustomer', description: 'Create a profile from an eKYC session.', aggregate: 'CustomerProfile', inputFields: ['fullName', 'emiratesId', 'passportNumber', 'dateOfBirth', 'nationality', 'email', 'phone'], emits: 'CustomerOnboarded' },
            { name: 'verifyIdentity', description: 'Confirm identity through UAE PASS.', aggregate: 'CustomerProfile', inputFields: ['customerId'], emits: 'IdentityVerified' },
            { name: 'grantConsent', description: 'Record a consent.', aggregate: 'Consent', inputFields: ['customerId', 'scope', 'expiresAt'], emits: 'ConsentGranted' },
            { name: 'revokeConsent', description: 'Revoke a consent.', aggregate: 'Consent', inputFields: ['consentId'], emits: 'ConsentRevoked' }
        ],
        queries: [
            { name: 'getProfile', description: 'Profile with masked identifiers.', aggregate: 'CustomerProfile', parameters: ['customerId'] },
            { name: 'listConsents', description: 'Consents of a customer.', aggregate: 'Consent', parameters: ['customerId'] }
        ],
        events: [
            { name: 'CustomerOnboarded', description: 'A customer profile was created.', aggregate: 'CustomerProfile', fields: ['customerId', 'kycStatus', 'createdAt'] },
            { name: 'IdentityVerified', description: 'Identity was verified.', aggregate: 'CustomerProfile', fields: ['customerId', 'kycStatus'] },
            { name: 'ConsentGranted', description: 'A consent was granted.', aggregate: 'Consent', fields: ['consentId', 'customerId', 'scope'] },
            { name: 'ConsentRevoked', description: 'A consent was revoked.', aggregate: 'Consent', fields: ['consentId', 'customerId'] }
        ],
        dependencies: [
            { service: 'uae-pass-gateway', purpose: 'Digital identity verification.', kind: 'sync' },
            { service: 'aml-screening', purpose: 'Onboarding screening.', kind: 'sync' }
        ],
        security: { externalExposure: true, authentication: 'FAPI2', dataResidency: 'UAE' }
    },
    ledger: {
        serviceName: 'ledger-postings',
        summary: 'Double-entry journal for the sovereign ledger: entries, postings and positions.',
        bianServiceDomain: 'Financial Accounting',
        aggregates: [
            {
                name: 'JournalEntry',
                description: 'A balanced set of postings for one business event.',
                identifier: 'entryId',
                fields: [
                    { name: 'entryId', type: 'uuid', classification: 'INTERNAL', required: true, protection: 'NONE' },
                    { name: 'postingDate', type: 'date', classification: 'INTERNAL', required: true, protection: 'NONE' },
                    { name: 'description', type: 'string', classification: 'INTERNAL', required: true, protection: 'NONE' },
                    { name: 'sourceSystem', type: 'string', classification: 'INTERNAL', required: true, protection: 'NONE' },
                    { name: 'sourceReference', type: 'string', classification: 'INTERNAL', required: true, protection: 'NONE' },
                    { name: 'status', type: 'enum', classification: 'INTERNAL', required: true, protection: 'NONE', enumValues: ['PENDING', 'POSTED', 'REVERSED'] },
                    { name: 'postedAt', type: 'timestamp', classification: 'INTERNAL', required: false, protection: 'NONE' }
                ]
            },
            {
                name: 'Posting',
                description: 'One debit or credit line of an entry.',
                identifier: 'postingId',
                fields: [
                    { name: 'postingId', type: 'uuid', classification: 'INTERNAL', required: true, protection: 'NONE' },
                    { name: 'entryId', type: 'uuid', classification: 'INTERNAL', required: true, protection: 'NONE' },
                    { name: 'ledgerAccount', type: 'string', classification: 'INTERNAL', required: true, protection: 'NONE' },
                    { name: 'direction', type: 'enum', classification: 'INTERNAL', required: true, protection: 'NONE', enumValues: ['DEBIT', 'CREDIT'] },
                    { name: 'amount', type: 'decimal', classification: 'CONFIDENTIAL', required: true, protection: 'NONE' },
                    { name: 'currency', type: 'enum', classification: 'INTERNAL', required: true, protection: 'NONE', enumValues: AED_CURRENCIES }
                ]
            },
            {
                name: 'Position',
                description: 'Running balance of a ledger account per currency.',
                identifier: 'positionId',
                fields: [
                    { name: 'positionId', type: 'uuid', classification: 'INTERNAL', required: true, protection: 'NONE' },
                    { name: 'ledgerAccount', type: 'string', classification: 'INTERNAL', required: true, protection: 'NONE' },
                    { name: 'currency', type: 'enum', classification: 'INTERNAL', required: true, protection: 'NONE', enumValues: AED_CURRENCIES },
                    { name: 'balance', type: 'decimal', classification: 'CONFIDENTIAL', required: true, protection: 'NONE' },
                    { name: 'asOf', type: 'timestamp', classification: 'INTERNAL', required: true, protection: 'NONE' }
                ]
            }
        ],
        commands: [
            { name: 'postEntry', description: 'Post a balanced journal entry.', aggregate: 'JournalEntry', inputFields: ['postingDate', 'description', 'sourceSystem', 'sourceReference'], emits: 'EntryPosted' },
            { name: 'reverseEntry', description: 'Reverse a posted entry.', aggregate: 'JournalEntry', inputFields: ['entryId'], emits: 'EntryReversed' },
            { name: 'closeDay', description: 'End-of-day close for a posting date.', aggregate: 'Position', inputFields: [], emits: 'DayClosed' }
        ],
        queries: [
            { name: 'getEntry', description: 'Entry with its postings.', aggregate: 'JournalEntry', parameters: ['entryId'] },
            { name: 'getPosition', description: 'Position of a ledger account.', aggregate: 'Position', parameters: ['ledgerAccount', 'currency'] }
        ],
        events: [
            { name: 'EntryPosted', description: 'An entry was posted.', aggregate: 'JournalEntry', fields: ['entryId', 'postingDate', 'sourceSystem', 'sourceReference'] },
            { name: 'EntryReversed', description: 'An entry was reversed.', aggregate: 'JournalEntry', fields: ['entryId'] },
            { name: 'DayClosed', description: 'End of day completed.', aggregate: 'Position', fields: ['asOf'] }
        ],
        dependencies: [{ service: 'reconciliation-engine', purpose: 'Nightly reconciliation against scheme statements.', kind: 'async' }],
        security: { externalExposure: true, authentication: 'FAPI2', dataResidency: 'UAE' },
        rationale: 'Exposing the ledger API lets partners query positions directly.'
    },
    'open-finance': {
        serviceName: 'open-finance-consent',
        summary: 'CBUAE Open Finance consent management and account-information access for TPPs.',
        bianServiceDomain: 'Open Banking Consent',
        aggregates: [
            {
                name: 'DataSharingConsent',
                description: 'A customer consent allowing a third-party provider to access data.',
                identifier: 'consentId',
                fields: [
                    { name: 'consentId', type: 'uuid', classification: 'INTERNAL', required: true, protection: 'NONE' },
                    { name: 'tppId', type: 'string', classification: 'INTERNAL', required: true, protection: 'NONE', description: 'CBUAE trust framework participant id' },
                    { name: 'customerId', type: 'uuid', classification: 'INTERNAL', required: true, protection: 'NONE' },
                    { name: 'permissions', type: 'json', classification: 'INTERNAL', required: true, protection: 'NONE' },
                    { name: 'status', type: 'enum', classification: 'INTERNAL', required: true, protection: 'NONE', enumValues: ['AWAITING_AUTHORISATION', 'AUTHORISED', 'REVOKED', 'EXPIRED'] },
                    { name: 'createdAt', type: 'timestamp', classification: 'INTERNAL', required: true, protection: 'NONE' },
                    { name: 'expiresAt', type: 'timestamp', classification: 'INTERNAL', required: true, protection: 'NONE' }
                ]
            },
            {
                name: 'AccountAccessRequest',
                description: 'An audited data access by a TPP under a consent.',
                identifier: 'requestId',
                fields: [
                    { name: 'requestId', type: 'uuid', classification: 'INTERNAL', required: true, protection: 'NONE' },
                    { name: 'consentId', type: 'uuid', classification: 'INTERNAL', required: true, protection: 'NONE' },
                    { name: 'accountId', type: 'uuid', classification: 'INTERNAL', required: true, protection: 'NONE' },
                    { name: 'outcome', type: 'enum', classification: 'INTERNAL', required: true, protection: 'NONE', enumValues: ['SERVED', 'DENIED'] },
                    { name: 'requestedAt', type: 'timestamp', classification: 'INTERNAL', required: true, protection: 'NONE' }
                ]
            }
        ],
        commands: [
            { name: 'createConsent', description: 'Register a consent request from a TPP.', aggregate: 'DataSharingConsent', inputFields: ['tppId', 'customerId', 'permissions', 'expiresAt'], emits: 'ConsentCreated' },
            { name: 'authoriseConsent', description: 'Customer authorises the consent (SCA).', aggregate: 'DataSharingConsent', inputFields: ['consentId'], emits: 'ConsentAuthorised' },
            { name: 'revokeConsent', description: 'Customer or bank revokes the consent.', aggregate: 'DataSharingConsent', inputFields: ['consentId'], emits: 'ConsentRevoked' },
            { name: 'serveAccountInformation', description: 'Serve account information to the TPP under an authorised consent.', aggregate: 'AccountAccessRequest', inputFields: ['consentId', 'accountId'], emits: 'AccountInformationServed' }
        ],
        queries: [
            { name: 'getConsent', description: 'Consent status.', aggregate: 'DataSharingConsent', parameters: ['consentId'] },
            { name: 'listConsents', description: 'Consents of a customer.', aggregate: 'DataSharingConsent', parameters: ['customerId'] }
        ],
        events: [
            { name: 'ConsentCreated', description: 'A consent request was registered.', aggregate: 'DataSharingConsent', fields: ['consentId', 'tppId', 'customerId'] },
            { name: 'ConsentAuthorised', description: 'The customer authorised the consent.', aggregate: 'DataSharingConsent', fields: ['consentId'] },
            { name: 'ConsentRevoked', description: 'The consent was revoked.', aggregate: 'DataSharingConsent', fields: ['consentId'] },
            { name: 'AccountInformationServed', description: 'Data was served to a TPP.', aggregate: 'AccountAccessRequest', fields: ['requestId', 'consentId', 'accountId', 'outcome'] }
        ],
        dependencies: [
            { service: 'accounts-current-account', purpose: 'Account information source.', kind: 'sync' },
            { service: 'customer-profile', purpose: 'Consent ownership and SCA.', kind: 'sync' }
        ],
        security: { externalExposure: true, authentication: 'FAPI2', dataResidency: 'UAE' }
    }
};

export function demoDesign(domain: DomainId): ServiceDesign {
    return structuredClone(designs[domain]);
}

/**
 * Scripted rules: one design per domain (matched on the prompt's domain line), plus the
 * learning and analysis skills the agent runs first. The extraction returns terms that
 * appear in the input (a learning skill records, it does not invent); the analysis is
 * derived from the domain's demo design so the design that follows is grounded in it.
 */
export const mockRules: ScriptedRule[] = [
    {
        name: 'learn-ubiquitous-language',
        tier: 'slm',
        when: /Extract the ubiquitous language this input introduces/,
        respond: (userText: string) => {
            const context = /Bounded context: "([^"]+)"/.exec(userText)?.[1] ?? 'Context';
            const terms: Array<{ term: string; kind: string; definition: string; aliases: string[]; confidence: number }> = [
                { term: context, kind: 'concept', definition: `The ${context} bounded context named in the requirement.`, aliases: [], confidence: 0.9 }
            ];
            if (/database-per-service/i.test(userText)) terms.push({ term: 'database-per-service', kind: 'policy', definition: 'Each microservice owns its schema; no shared database.', aliases: [], confidence: 0.8 });
            if (/auditable/i.test(userText)) terms.push({ term: 'auditable', kind: 'policy', definition: 'Every state change is recorded with who, when and why.', aliases: ['audit trail'], confidence: 0.7 });
            return { terms, invariants: /stays in the UAE/i.test(userText) ? ['All customer data stays in the UAE'] : [] };
        }
    },
    ...DOMAIN_IDS.map(
        (domain): ScriptedRule => ({
            name: `analysis-${domain}`,
            tier: 'llm',
            when: (userText: string) => /Apply the analysis skills/.test(userText) && userText.includes(`of the ${DOMAIN_NAMES[domain]} domain`),
            respond: () => {
                const design = designs[domain];
                return {
                    owns: design.aggregates.map((aggregate) => aggregate.name),
                    upstream: design.dependencies.map((dependency) => ({ context: dependency.service, relationship: dependency.kind === 'sync' ? 'customer-supplier' : 'published-language', purpose: dependency.purpose })),
                    downstream: [],
                    invariants: ['All customer data stays in the UAE', `${design.aggregates[0].name} is the aggregate root of every command`],
                    integrationEvents: design.events.map((event) => event.name),
                    risks: design.security.externalExposure ? ['External exposure: FAPI 2.0 sender constraining is mandatory'] : []
                };
            }
        })
    ),
    ...DOMAIN_IDS.map(
        (domain): ScriptedRule => ({
            name: `design-${domain}`,
            tier: 'llm',
            when: new RegExp(`^Domain: [A-Za-z ]+ \\(${domain}\\)`, 'm'),
            respond: designs[domain]
        })
    )
];

const DOMAIN_NAMES: Record<DomainId, string> = {
    accounts: 'Accounts',
    cards: 'Cards',
    payments: 'Payments',
    lending: 'Lending',
    customer: 'Customer',
    ledger: 'Ledger',
    'open-finance': 'Open Finance'
};

const CONTEXTS: Record<DomainId, ServiceRequest['boundedContext']> = {
    accounts: { name: 'Account Service', databases: ['ORA-CORE-01'], isCde: false, migrationPattern: 'STRANGLER_FIG' },
    cards: { name: 'Card Service (CDE)', databases: ['ORA-CORE-01'], isCde: true, migrationPattern: 'STRANGLER_FIG' },
    payments: { name: 'Payments Hub', databases: ['ORA-PAY-03'], isCde: false, migrationPattern: 'BRANCH_BY_ABSTRACTION' },
    lending: { name: 'Loan Origination', databases: ['ORA-LOAN-04'], isCde: false, migrationPattern: 'STRANGLER_FIG' },
    customer: { name: 'Customer Master', databases: ['ORA-CIF-05'], isCde: false, migrationPattern: 'STRANGLER_FIG' },
    ledger: { name: 'Sovereign Ledger', databases: ['ORA-CORE-01'], isCde: false, migrationPattern: 'BRANCH_BY_ABSTRACTION' },
    'open-finance': { name: 'Open Finance Channel', databases: ['PG-CHANNEL-02'], isCde: false, migrationPattern: 'LIFT_AND_SHIFT' }
};

/** Representative request per domain for demos and tests (PII on purpose: it must be masked before inference). */
export function demoRequest(domain: DomainId): ServiceRequest {
    return {
        domain,
        boundedContext: structuredClone(CONTEXTS[domain]),
        estate: 'Retail Core (AE)',
        requirements:
            `Carve the ${CONTEXTS[domain].name} bounded context out of the Oracle monolith as a database-per-service microservice. ` +
            'All customer data stays in the UAE; external APIs follow the CBUAE FAPI 2.0 profile; every state change is auditable. ' +
            'Contact for questions: platform.lead@redbank.local, test customer IBAN AE07 0331 2345 6789 0123 456.'
    };
}
