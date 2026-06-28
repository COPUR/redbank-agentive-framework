# High-Level Design (HLD)

## 1. Introduction
This document outlines the High-Level Design for the **RedBank AI-Native Cognitive Framework**, engineered specifically to comply with CBUAE Data Residency laws while solving the physical and thermodynamic bottlenecks of scaling AI.

## 2. Overcoming Thermodynamic Limits (AI-Native Scaling)
Traditional architectures scale linearly with traffic. AI workloads scale exponentially with decision complexity, leading to Workload Amplification and massive heat generation. To solve this, our framework implements two core AI-Native pillars:

- **Compute-Aware Routing (Model Cascading):** Waking up a 70B parameter model for basic text extraction is thermodynamic malpractice. Our agents dynamically route simple tasks to Small Language Models (SLMs) and reserve the 70B Heavy LLM solely for complex reasoning.
- **Semantic Caching:** Every prompt is semantically hashed. If a similar intent is found in our `pgvector` database, the answer is returned instantly, bypassing the GPU inference engine entirely.

## 3. Infrastructure & Network Topologies (AWS)
To ensure absolute Data Sovereignty, all components operate within isolated VPC subnets on Amazon Web Services.

- **EKS Application Nodes:** Agent pods (`agent1-5`), the `agent-gateway`, and the `temporal-orchestrator` run on localized EKS clusters.
- **Stateful Actor Runtimes:** Temporal.io manages durable states. If an agent requires Human approval, the state is persisted to Cassandra/PostgreSQL, and the pod's RAM is freed.
- **GPU Inference Nodes:** Private `g5.12xlarge` instances host the `vLLM` container. The internet gateway is disabled on this subnet.

## 4. Visualizing the Architecture (C4 Model)

### 4.1 System Context (Level 1)
![Context Diagram](c4_context.svg)

### 4.2 Container Boundaries (Level 2)
![Container Diagram](c4_container.svg)

## 5. Security & FinOps Mechanisms
- **Cognitive Security (Streaming DLP):** The `agent-gateway` routes all ingress through a fast Security SLM (Llama-Guard) to explicitly block Prompt Injection and Stored XSS attacks.
- **FinOps Tracking:** The internal `vLLMClient` calculates token costs on every GPU inference attempt, attributing budgets directly to the originating Agent.
