# Control server + the built dashboard it serves. Build from the repo root:
#   docker build -f server/Dockerfile -t vrfleet-server .

FROM node:22-bookworm-slim AS dashboard
WORKDIR /app/dashboard
COPY dashboard/package.json dashboard/package-lock.json ./
RUN npm ci
COPY dashboard/ ./
RUN npm run build

FROM node:22-bookworm-slim
WORKDIR /app/server
COPY server/package.json server/package-lock.json ./
# tsx runs the TypeScript directly (no separate compile step), so dev dependencies stay in.
RUN npm ci && npm cache clean --force
COPY server/src ./src
COPY server/tsconfig.json ./
COPY --from=dashboard /app/dashboard/dist /app/dashboard/dist
ENV NODE_ENV=production \
    DASHBOARD_DIR=/app/dashboard/dist \
    HOST=0.0.0.0 \
    PORT=8080
USER node
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "--import", "tsx", "src/main.ts"]
