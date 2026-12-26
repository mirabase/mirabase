# Scanning for leaked Mirabase keys

A Mirabase API key is `mb_live_` followed by 43 characters; a management key starts with `mb_manage_` instead. GitHub's secret scanning does not recognise them, and gitleaks' default rules find them only next to a word such as `api_key=`: they miss a key in an MCP client config (`"Authorization": "Bearer mb_live_…"`, Codex's `http_headers`) or in a string constant. The two files here add a rule for the key's exact shape:

- [`gitleaks.toml`](gitleaks.toml): gitleaks' default rules plus `mirabase-api-key`. Checked with gitleaks 8.30.
- [`trufflehog.yaml`](trufflehog.yaml): a TruffleHog custom detector with the same pattern. Not yet run by the maintainers.

Copy the file you use into your repository, or point at a copy of this checkout.

```bash
gitleaks git -c gitleaks.toml .                  # every commit of the repository in the current directory
gitleaks dir -c gitleaks.toml ~/.config          # files, without git
trufflehog git file://. --config trufflehog.yaml --no-verification
```

To stop a commit that adds a key, run gitleaks on what is staged from a git hook, `.git/hooks/pre-commit` (make it executable):

```sh
#!/bin/sh
exec gitleaks git --pre-commit --staged -c "$(git rev-parse --show-toplevel)/gitleaks.toml"
```

`--no-verification` keeps TruffleHog from sending what it finds to third parties to test it; the Mirabase detector has no verification step either. A key that a scan finds has leaked: [Troubleshooting](../troubleshooting.md#a-key-leaked) says what to do.
