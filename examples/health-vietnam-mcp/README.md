# Health Vietnam Zero-Auth MCP + Mirabase Memory Example

Connects an agent to [Health Vietnam](https://github.com/healthvietnam/healthvietnam.com)'s zero-auth Streamable HTTP MCP server (`https://healthvietnam.com/mcp`) and stores fetched non-PHI medical reference summaries as versioned files in a Mirabase Space.

## What it shows

1. **Zero-auth Streamable HTTP MCP client (`health-client.mjs`)**: zero-dependency Node.js ESM client handling both JSON and SSE responses.
2. **Live clinical reference & synthetic calculator check (`--live`)**: discovers the 12 read-only tools, retrieves a medical guide + BMI methodology, runs a synthetic `calculate_health_metric` check, and optionally saves the summary to Mirabase when `MIRABASE_API_URL` and `AGENT_KEY` are configured.
3. **Deterministic offline tests (`health-client.test.mjs`)**: runs against an in-process mock `127.0.0.1` server via `node --test` with zero external network calls.

## Run

```bash
# Run offline unit tests (no API keys or network required)
node --test examples/health-vietnam-mcp/health-client.test.mjs

# Print offline sample note
node examples/health-vietnam-mcp/demo.mjs

# Query https://healthvietnam.com/mcp live (zero auth required)
node examples/health-vietnam-mcp/demo.mjs --live

# Optional: persist reference summary to your Mirabase Space
cp examples/health-vietnam-mcp/.env.example examples/health-vietnam-mcp/.env
node --env-file-if-exists=examples/health-vietnam-mcp/.env examples/health-vietnam-mcp/demo.mjs --live
```

## Disclaimer

Health Vietnam resources (`CC BY 4.0`) are for general educational and reference use only (non-diagnostic). Do not transmit personal health information (PHI/PII) in public MCP calls.
