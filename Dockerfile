FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY index.html tsconfig.json vite.config.ts ./
COPY src/ ./src/
COPY public/ ./public/
COPY LICENSE CONTENT_LICENSE.md ./
RUN npm run build:static

FROM nginx:stable-alpine
COPY deploy/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist/ /var/www/word-atlas/
COPY --from=build /app/LICENSE /app/CONTENT_LICENSE.md /var/www/word-atlas/
EXPOSE 80
