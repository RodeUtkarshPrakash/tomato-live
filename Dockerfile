FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY src ./src
RUN mkdir -p /app/data
ENV DB_PATH=/app/data/tomato.db
EXPOSE 3000
CMD ["node","src/server.js"]
