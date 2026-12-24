FROM node:22-slim
WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev
COPY src src
COPY web web
COPY refunds refunds
ENV HOST=0.0.0.0 PORT=4400
CMD ["node", "--disable-warning=ExperimentalWarning", "refunds/server.js"]
