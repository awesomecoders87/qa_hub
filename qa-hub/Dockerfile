FROM node:24.11.1-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
ENV NODE_ENV=production
EXPOSE 4500
USER node
CMD ["npx", "tsx", "src/server.ts"]
