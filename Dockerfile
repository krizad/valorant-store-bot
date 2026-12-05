FROM node:22-bookworm-slim AS dependencies

RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /usr/app

# Copy dependency specifications first to leverage Docker layer caching
COPY package.json package-lock.json ./

# Install production dependencies inside the container
RUN npm ci --omit=dev

FROM node:22-bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends fontconfig fonts-dejavu-core fonts-thai-tlwg \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /usr/app
COPY --from=dependencies /usr/app/node_modules ./node_modules

# Copy all current source code (respecting .dockerignore)
COPY . .

# Package the browser extension so /download/extension works out of the box.
# The zip is excluded from the build context (*.zip in .dockerignore) and is
# not committed to git; the packaging script is pure Node.js with no extra
# dependencies and falls back to its own zip builder when the zip CLI is absent.
RUN node scripts/package-extension.js

# Set environment
ENV NODE_ENV=production

# Expose HTTP Keep-Alive & Web Auth Portal port
EXPOSE 3000

# Start bot
CMD ["node", "SkinPeek.js"]
