FROM node:22-alpine AS hub
RUN apk add --no-cache iputils iproute2
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY src ./src
ENV HUB_DATA=/data HUB_PORT=80
VOLUME /data
CMD ["node", "src/index.js"]

FROM hub AS vpn
RUN apk add --no-cache wireguard-go wireguard-tools nftables

FROM hub AS standard
