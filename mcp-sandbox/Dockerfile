FROM node:20-bookworm-slim

# Install Python3, pip, venv, git, dan utilities yang dibutuhkan
RUN apt-get update && apt-get install -y --no-install-recommends \
    python3 \
    python3-pip \
    python3-venv \
    git \
    curl \
    ca-certificates \
    procps \
    fonts-dejavu-core \
    fonts-freefont-ttf \
    && rm -rf /var/lib/apt/lists/*

# Buat direktori server dan workspace
WORKDIR /app

# Salin package.json & install dependencies server
COPY package.json ./
RUN npm install --omit=dev

# Salin source code server
COPY src/ ./src/

# Siapkan direktori workspace eksekusi sandbox dan Python venv di luar /workspace (agar tidak tertimpa volume)
RUN mkdir -p /workspace /opt/venv && chown -R node:node /workspace /opt/venv /app

# Inisialisasi Python virtual environment di /opt/venv dan pasang library standar
USER node
RUN python3 -m venv /opt/venv \
    && /opt/venv/bin/pip install --no-cache-dir pillow matplotlib requests beautifulsoup4

# Set environment PATH agar default menggunakan python venv
ENV PATH="/opt/venv/bin:$PATH"
ENV SANDBOX_VENV_DIR="/opt/venv"
ENV NODE_ENV=production
ENV PORT=4000
ENV WORKSPACE_DIR=/workspace

EXPOSE 4000

CMD ["node", "src/index.js"]
