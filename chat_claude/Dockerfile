# AutoRocket AI Chat (chat_claude) - Node 20, built with tsc, served with node
FROM node:20-slim
ENV NODE_ENV=production
WORKDIR /app

# install ALL deps (tsc/tsx are devDependencies; tsx is also needed for `npm run db:init`)
COPY package.json package-lock.json ./
RUN npm ci --include=dev

COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
COPY scripts ./scripts
COPY sql ./sql
COPY public ./public
# system prompts are read at runtime from /app/AI/prompts (see src/chat/prompts.ts)
COPY AI ./AI
RUN npm run build

# Render passes PORT; the app reads process.env.PORT (default 5100)
EXPOSE 5100
USER node
CMD ["node", "dist/index.js"]
