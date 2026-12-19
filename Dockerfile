# Image for the WhatsApp webhook receiver (the MCP server itself runs over stdio
# inside the client that launches it). Node runs the TypeScript directly.
FROM node:24-slim AS deps
WORKDIR /app
RUN npm install -g pnpm@11.6.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --prod --frozen-lockfile

FROM node:24-slim
ENV NODE_ENV=production PORT=3000
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY data ./data
USER node
EXPOSE 3000
# WHATSAPP_APP_SECRET and WHATSAPP_VERIFY_TOKEN come from the runtime environment.
CMD ["node", "src/webhook.ts"]
