# Agentive Container Dockerfile
# Java/Spring Boot equivalents are compiled and deployed using this

FROM python:3.11-slim

WORKDIR /app
COPY . /app

# Install dependencies (to be added)
# RUN pip install -r requirements.txt

CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000"]
