# High-Level Design (HLD)

## 1. Introduction
This document outlines the High-Level Design for the **RedBank Agentive-Architecture-Framework**, engineered specifically to comply with CBUAE regulations, PCI-DSS v4, and Zero-Trust cloud principles.

## 2. Architectural Paradigm
The system leverages the **"Agent = Model + Harness"** paradigm.
We have fully decoupled the stateless LLM inference engine (`LLaMA-3-70B` via `vLLM`) from the deterministic execution harness (`Node.js/TypeScript`). This provides mathematical guarantees that AI hallucinations cannot execute unauthorized state changes on the Core Banking ledger.

## 3. Infrastructure & Network Topologies (AWS)
To ensure absolute Data Sovereignty, all components operate within isolated VPC subnets on Amazon Web Services.

- **EKS Application Nodes:** Agent pods (`agent1` through `agent5`), the `api-gateway`, and the `saga-orchestrator` run on localized EKS clusters.
- **GPU Inference Nodes:** Private `g5.12xlarge` instances host the `vLLM` container. The internet gateway is disabled on this subnet.
- **Event Bus (AWS MSK):** Apache Kafka handles internal distributed messaging (`saga-tx-events`, `compliance-alerts`), providing asynchronous pub/sub capabilities.
- **Persistence:** Multi-AZ Amazon RDS (PostgreSQL) segments the `tbl_accounts` and `tbl_cards` (Cardholder Data Environment).

## 4. Visualizing the Architecture (C4 Model)

### 4.1 System Context (Level 1)
![Context Diagram](c4_context.svg)

### 4.2 Container Boundaries (Level 2)
![Container Diagram](c4_container.svg)

## 5. Security & FinOps Mechanisms
- **Zero-Trust Token Binding:** Incoming requests to the API Gateway must supply a valid `DPoP` token to prevent replay attacks.
- **FinOps Tracking:** The internal `vLLMClient` calculates token costs on every GPU inference attempt, attributing budgets directly to the originating Agent.
