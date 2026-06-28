"""
Main FastAPI Application
Exposes secure endpoints for accounts and cards.
"""
from fastapi import FastAPI

app = FastAPI(title="RedBank Agentive Framework API")

@app.get("/api/v1/accounts/{accountId}/balance")
async def get_balance(accountId: str):
    return {"accountId": accountId, "balance": 0.0}

@app.post("/api/v1/cards/authorize")
async def authorize_card():
    return {"status": "authorized"}
