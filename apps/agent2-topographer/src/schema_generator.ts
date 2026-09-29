import type { Logger } from '@redbank/shared-core';
import type { BoundedContext } from './schemas';

/**
 * Deterministic DDL generation ("bottom bread"). The model decides the split;
 * this code decides what SQL exists. CDE contexts only ever receive tokenised
 * card references, never PANs.
 */
export class SchemaGenerator {
    constructor(private readonly logger?: Logger) {}

    generateAccountSchema(): string {
        this.logger?.info('Generating tbl_accounts schema...');
        return `
-- PostgreSQL: Account Service Database
CREATE TABLE tbl_accounts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    account_number VARCHAR(34) UNIQUE NOT NULL, -- IBAN format
    balance NUMERIC(18,2) NOT NULL DEFAULT 0.00,
    customer_id UUID NOT NULL,
    currency VARCHAR(3) NOT NULL DEFAULT 'AED',
    status VARCHAR(10) NOT NULL DEFAULT 'ACTIVE'
);`.trim();
    }

    generateCardSchema(): string {
        this.logger?.info('Generating tbl_cards schema (CDE isolated)...');
        return `
-- PostgreSQL: Card Service Database (CDE)
CREATE TABLE tbl_cards (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    card_token VARCHAR(64) UNIQUE NOT NULL, -- SHA-256 PAN token; the PAN itself never enters this database
    expiry_date VARCHAR(5) NOT NULL, -- MM/YY
    status VARCHAR(10) NOT NULL DEFAULT 'ACTIVE',
    credit_limit NUMERIC(15,2) NOT NULL DEFAULT 0.00
);`.trim();
    }

    /** One database per bounded context; CDE contexts get the tokenised card schema, the rest the account schema. */
    generateForContext(context: BoundedContext): string {
        const header = `-- Bounded context: ${context.name} | CDE: ${context.isCde ? 'yes' : 'no'} | migration: ${context.migrationPattern}\n` +
            `-- Source databases: ${context.databases.join(', ')}\n`;
        if (context.migrationPattern === 'RETIRE') {
            return `${header}-- No target schema: component slated for decommissioning.`;
        }
        return header + (context.isCde ? this.generateCardSchema() : this.generateAccountSchema());
    }
}
