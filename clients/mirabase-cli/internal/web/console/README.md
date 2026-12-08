# The console bundle

`mirabase web` serves the Mirabase console from this folder when it is here: the same application as the console of
Mirabase Cloud, built without the account system (`apps/developer-console`, the local edition).

The built files go to `dist/` and are not committed. Build them before building the CLI:

```bash
node scripts/build-console.mjs      # from clients/mirabase-cli/
go build -o bin/mirabase ./cmd/mirabase
```

A binary built without them (a plain `go build`, or `go install`) still has `mirabase web`: it serves the small
dashboard in `../assets/` instead, which `mirabase web --classic` also opens.
