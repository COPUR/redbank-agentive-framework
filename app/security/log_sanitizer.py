"""
Log Sanitizer Component
Intercepts diagnostic output streams in real-time to replace plaintext PII.
"""
from app.security.pii_masker import mask_pii

def sanitize_logs(log_entry: str) -> str:
    return mask_pii(log_entry)
