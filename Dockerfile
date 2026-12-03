FROM node:22-alpine AS base
RUN npm install -g pnpm@12.23.0 && npm cache clean --force
WORKDIR /app

FROM base AS build
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json tsconfig.build.json ./
RUN pnpm install --frozen-lockfile --ignore-scripts
COPY src ./src
RUN pnpm build

FROM base
ENV NODE_ENV=production PORT=8080 LISTEN=0.0.0.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --prod --frozen-lockfile --ignore-scripts
COPY --from=build /app/dist ./dist
COPY ui ./ui
COPY data /data
USER node
EXPOSE 8080
# The command (emulate | mock | snapshot) comes from the arguments, or from MODE.
ENTRYPOINT ["node", "dist/cli.js"]
