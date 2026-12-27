#!/bin/sh
# Printed once the engine is ready in `serve` mode: how to connect, and what to change before real use.
port=${MIRABASE_PORT:-4010}
until node -e "fetch('http://127.0.0.1:$port/ready').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))" 2> /dev/null; do sleep 2; done
cat >&2 << NOTICE

Mirabase is ready on port $port.
  Your API key:   docker exec <container> /opt/mirabase/all-in-one/start.sh env
  MCP endpoint:   http://127.0.0.1:$port/mcp
  Your own file:  docker exec -i <container> node /app/dist/starter/main.js try --name FILE "QUESTION" < FILE

This all-in-one image is for trying Mirabase out. Recommended next steps:
  - Embeddings: the bundled model runs on the CPU and is slow on large imports. Point MIRABASE_EMBEDDING and
    MIRABASE_EMBED_URL at your own embedding service (docs/configuration.md, "Models").
  - Language model: none is connected, so answers and memory extraction are off. Set LLM_BASE_URL, LLM_MODEL and
    LLM_API_KEY to any OpenAI-compatible endpoint, or Ollama (docs/providers.md).
  - Production: run PostgreSQL and the model as their own services (compose.quickstart.yml, docs/self-hosting.md).
NOTICE
