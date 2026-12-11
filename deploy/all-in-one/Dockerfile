# Mirabase in one container: PostgreSQL, the bundled embedding model and the engine, for trying Mirabase out with a
# single `docker run`, and for MCP directories that start the server as a local process (`mcp-stdio`). Not for
# production: there the database and the model run as their own services (compose.quickstart.yml, deploy/helm).
#
#   docker build -f deploy/all-in-one/Dockerfile -t mirabase-all-in-one .
#   docker run -p 127.0.0.1:4010:4010 -v mirabase:/var/lib/mirabase mirabase-all-in-one
#   docker run -i --rm -e MIRABASE_EMBEDDING=hash mirabase-all-in-one mcp-stdio
#
# The build context is the repository root. Everything the container keeps is under /var/lib/mirabase.
FROM ghcr.io/mirabase/mirabase-engine:0.11.3@sha256:63097a47d5af38c7727bb6cc9df906d3c23a10180005ddd1060d3b4caac2b8ef

LABEL org.opencontainers.image.title="mirabase" \
      org.opencontainers.image.description="Mirabase in one container: PostgreSQL, the embedding model and the engine, for trying Mirabase out. Not for production." \
      org.opencontainers.image.url="https://mirabase.io" \
      org.opencontainers.image.source="https://github.com/mirabase/mirabase" \
      org.opencontainers.image.licenses="Apache-2.0"

USER root
RUN apk add --no-cache \
      postgresql17=17.12-r0 \
      postgresql17-client=17.12-r0 \
      postgresql17-contrib=17.12-r0 \
      su-exec=0.3-r0 \
      ollama=0.13.0-r0 \
      curl=8.23.0-r0

COPY deploy/all-in-one/start.sh deploy/all-in-one/notice.sh deploy/all-in-one/embeddings.sh \
     deploy/all-in-one/mcp-stdio-bridge.mjs deploy/quickstart/initdb/01-roles.sh deploy/embeddings/fetch-model.sh \
     /opt/mirabase/all-in-one/
RUN chmod 0755 /opt/mirabase/all-in-one/start.sh /opt/mirabase/all-in-one/notice.sh

ENV MIRABASE_STORAGE_ROOT=/var/lib/mirabase
VOLUME /var/lib/mirabase
EXPOSE 4010
STOPSIGNAL SIGTERM
# start.sh runs as root only to start PostgreSQL as `postgres`; the engine, the model server and the MCP bridge run as
# `node` (su-exec).
ENTRYPOINT ["/opt/mirabase/all-in-one/start.sh"]
CMD ["serve"]
