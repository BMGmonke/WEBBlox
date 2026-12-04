FROM oven/bun:1
WORKDIR /app

COPY package.json ./
RUN bun install

COPY . .
# Fetch the official WebClientApp engine from Roblox's CDN into the image.
# This keeps the ~255 MB engine out of GitHub while making it available to WEBBlox.
RUN bun run fetch:webblox

ENV HOST=0.0.0.0
CMD ["bun", "run", "start"]
