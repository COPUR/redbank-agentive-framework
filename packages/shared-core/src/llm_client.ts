import { logger } from './index';
import { SemanticCache } from './semantic_cache';

export class vLLMClient {
    private endpoint: string;
    private totalCostUsd: number = 0;
    
    // Model pricing
    private COST_PER_TOKEN_LLM: number = 0.0004; // 70B Model
    private COST_PER_TOKEN_SLM: number = 0.00005; // 8B Model

    constructor(endpoint: string = 'http://vllm.redbank.local:8000') {
        this.endpoint = endpoint;
    }

    private calculateCost(tokens: number, costPerToken: number): number {
        const cost = tokens * costPerToken;
        this.totalCostUsd += cost;
        return cost;
    }

    /**
     * Compute-Aware Routing: Routes simple queries to the fast SLM (e.g. LLaMA-3-8B).
     */
    public async askSLM(prompt: string): Promise<any> {
        logger.info(`[Compute-Aware Router] Routing to fast SLM (8B) for simple extraction...`);
        const runCost = this.calculateCost(200, this.COST_PER_TOKEN_SLM);
        logger.info(`[FinOps] Token Cost (SLM): +$${runCost.toFixed(5)} USD.`);
        
        // Mock simple response
        return { recommendedDatabases: ["tbl_accounts_slm"], costEstimate: 1000 };
    }

    /**
     * Routes complex reasoning tasks to the heavy LLM (e.g. LLaMA-3-70B).
     * Incorporates Semantic Caching, Error Recovery, and FinOps.
     */
    public async askLLM(prompt: string, maxRetries: number = 3): Promise<any> {
        const cacheHash = Buffer.from(prompt).toString('base64').substring(0, 10);
        const cachedResponse = await SemanticCache.check(cacheHash);
        if (cachedResponse) return cachedResponse;

        let attempts = 0;
        let lastError: Error | null = null;

        while (attempts < maxRetries) {
            attempts++;
            logger.info(`[vLLM-70B] Inference Attempt ${attempts}/${maxRetries}...`);
            const runCost = this.calculateCost(500, this.COST_PER_TOKEN_LLM);
            logger.info(`[FinOps] Token Cost (LLM): +$${runCost.toFixed(4)} USD. Session: $${this.totalCostUsd.toFixed(4)}`);
            
            try {
                if (attempts === 1 && prompt.includes('SIMULATE_LLM_FAILURE')) {
                    throw new SyntaxError("Unexpected token ' in JSON at position 45");
                }

                let mockResponse: any = { status: "OK" };
                
                if (prompt.includes('JIRA-COR-401')) {
                    mockResponse = { inferredDomain: "Consumer Account Service", confidence: 0.98 };
                } else if (prompt.includes('CMDB')) {
                    mockResponse = { recommendedDatabases: ["tbl_accounts", "tbl_cards"], costEstimate: 4500 };
                } else if (prompt.includes('FAPI2') || prompt.includes('CDE')) {
                    mockResponse = { isValid: false, flaggedViolations: ["CDE_DIRECT_ACCESS_DETECTED"] };
                } else if (prompt.includes('Buy')) {
                    mockResponse = { sovereignty: 3, apiCustomization: 3, sla: 2, tco: 3 };
                } else {
                    mockResponse = { techRadar: "HOLD", complexityScore: 15 };
                }
                
                logger.info(`[vLLM-70B] Valid semantic JSON response received.`);
                await SemanticCache.store(cacheHash, mockResponse); // Store in cache for future hits
                return mockResponse;
                
            } catch (err: any) {
                lastError = err;
                logger.warn(`[Recovery Loop] LLM Hallucination/Parse Error detected: ${err.message}`);
                logger.warn(`[Recovery Loop] Amending prompt and retrying...`);
            }
        }
        throw new Error(`LLM Inference ultimately failed: ${lastError?.message}`);
    }
}
