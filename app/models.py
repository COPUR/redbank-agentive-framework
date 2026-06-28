"""
Models Component
Low-level API specs models.
"""
from pydantic import BaseModel

class Account(BaseModel):
    account_id: str
    balance: float

class CardAuthorization(BaseModel):
    card_id: str
    amount: float
