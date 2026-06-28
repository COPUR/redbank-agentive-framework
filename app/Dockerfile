# Agentive Container Dockerfile (Node.js)
# Node.js Express API Equivalents

FROM node:20-slim

WORKDIR /app

# Copy package.json and install dependencies
COPY package*.json ./
RUN npm install

# Copy application files
COPY . .

# Expose port
EXPOSE 8000

# Start the application
CMD ["node", "app/main.js"]
