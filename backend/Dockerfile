FROM node:22-alpine AS dashboard-builder

WORKDIR /dashboard

COPY dashboard/package*.json ./
RUN npm ci

COPY dashboard/ ./
ENV VITE_BASE=/admin/
RUN npm run build

FROM node:20-alpine AS builder

WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY . .
# Never let a copied or cached compilation artifact survive into this build.
RUN rm -rf dist && npm run build

FROM node:20-alpine AS runner

WORKDIR /app

ENV NODE_ENV=production

COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=builder /app/dist ./dist
COPY --from=builder /app/public ./public
COPY --from=dashboard-builder /dashboard/dist ./public/admin

RUN mkdir -p uploads && chown -R node:node /app

USER node

EXPOSE 3000

# JEHO-OWN keeps its database isolated in the "jeho_own" schema.
# Explicit first-install provisioning may synchronize only a verified-empty
# schema; existing databases use safe reviewed migrations/adoption before Nest.
# The compiled seed is in dist/.
COPY --from=builder /app/scripts ./scripts

# Fail the image build if the independent dashboard listener or startup launcher has a syntax error.
RUN node --check scripts/start-production.js && node --check scripts/start-dashboard-proxy.js

CMD ["node", "scripts/start-production.js"]

# Rebuild trigger: publish a fresh immutable Ghaymah image from MG-JEHO with DB_* connection precedence fix.
