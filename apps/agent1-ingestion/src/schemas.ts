import { z } from 'zod';

/** What Agent 1 asks the model for: a BIAN-aligned domain classification of a PRD. */
export const DomainInferenceSchema = z.object({
    inferredDomain: z.string().min(1).describe('Business domain owning the requirement, e.g. "Consumer Account Service"'),
    bianServiceDomain: z.string().min(1).describe('Closest BIAN service domain, e.g. "Current Account"'),
    confidence: z.number().min(0).max(1),
    pciDssRequirements: z.array(z.string()).describe('PCI-DSS v4 requirement ids that apply, e.g. "1.2"'),
    rationale: z.string().optional()
});
export type DomainInference = z.infer<typeof DomainInferenceSchema>;

export const JiraWebhookSchema = z.object({
    ticketId: z.string().regex(/^[A-Z][A-Z0-9]+-[A-Z0-9-]+$/),
    summary: z.string().min(1),
    description: z.string().default(''),
    reporter: z.string().optional()
});
export type JiraWebhook = z.infer<typeof JiraWebhookSchema>;
