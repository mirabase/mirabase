# mirabase-review

GitHub agent for [mirabase/mirabase](https://github.com/mirabase/mirabase).

- Triages new issues, suggests labels, and @-mentions `@wanikua`
- Reviews opened / ready-for-review pull requests, tallies existing
  review comments, and requests a maintainer review
- On `@mirabase-review tally` under a PR, posts a review-comment count

## Deploy

1. Enable Bugbot for `mirabase/mirabase` at
   [cursor.com/automations](https://cursor.com/automations) (repo rules
   live in `.cursor/BUGBOT.md` and `.cursor/config/bugbot.yaml`).
2. Connect the GitHub App for the org if it is not already connected.
3. Deploy this agent with Cursor hosting, watching `mirabase/mirabase`:

```bash
cd agents/mirabase-review
npx @grok/agent-sdk@0.7.8 validate --dir .
npx @grok/agent-sdk@0.7.8 deploy --dir . --cursor-events-repo mirabase/mirabase
```

## Local checks

```bash
cd agents/mirabase-review
npx @grok/agent-sdk@0.7.8 validate --dir .
npx tsc --noEmit
npx @grok/agent-sdk@0.7.8 eval --list --dir .
```
