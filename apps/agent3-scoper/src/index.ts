import { logger, vLLMClient } from '@redbank/shared-core';
import { Sanitizer, KillSwitch } from '@redbank/security-lib';
import { TraGenerator } from './tra_generator';

async function startAgent3() {
    logger.info('--- Agent 3: AI-Native Scoper Executing ---');
    
    const rawLld = "LLD Payload: CDE_DIRECT_ACCESS for card token bypassing FAPI2.";
    const sanitizedLld = Sanitizer.maskPii(rawLld);

    const llm = new vLLMClient();
    const llmOutput = await llm.askLLM(sanitizedLld);

    if (!llmOutput.isValid) {
        logger.error(`[Post-Process] Critical CBUAE / PCI-DSS Violation Detected!`);
        
        // Incident Response: Hardware-level Kill Switch execution
        KillSwitch.execute(
            "pod/agent2-topographer-deployment-7f9", 
            "spiffe://redbank.local/ns/agents/sa/topographer",
            "CDE_DIRECT_ACCESS_DETECTED - Prompt generated unauthorized DB query."
        );
        
        const scoper = new TraGenerator();
        scoper.analyzeLldSecurity({ service: "CardService", databaseQuery: "CDE_DIRECT_ACCESS", hasFapi2: false });
    }
}

startAgent3().catch(err => logger.error(`Agent 3 Error: ${err}`));
