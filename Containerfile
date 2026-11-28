FROM docker.io/library/node:26.12.1-bookworm-slim@sha256:88e480776c6149ff1d098cd304f44bf18057fb5d284a3329b78162d29821e28c
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 && rm -rf /var/lib/apt/lists/*
COPY package.json ./
COPY src ./src
COPY web ./web
COPY dev ./dev
COPY tests ./tests
COPY bridge ./bridge
COPY hook ./hook
ENV POSTBOX_JOURNAL=/tmp/journal.db \
    POSTBOX_ASSISTANT=127.0.0.1:8470 \
    POSTBOX_DEV_NO_AUTH=1 \
    POSTBOX_ENROLL_FILE=/tmp/postbox-enroll \
    POSTBOX_PAGE=0.0.0.0:8000 \
    POSTBOX_JOURNAL_API=127.0.0.1:8461
CMD ["sh", "-c", "node dev/fake-assistant.ts & exec node src/main.ts"]
