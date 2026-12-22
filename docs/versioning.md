# Versioning and compatibility

How Mirabase is versioned, and what we promise not to break.

## One version number

The engine, the developer API document, the TypeScript, Python and Go SDKs, the integration packages (`integrations/`), and the CLI share one version number (the first public one is 0.11.0), reported by `GET /.well-known/mirabase` and in the SDKs' `User-Agent`. The Go module is also tagged with its directory as a prefix (sdk-go/vX.Y.Z), the form Go needs for a module in a subdirectory. Releases follow [Semantic Versioning](https://semver.org/). Before 1.0, a minor release (`0.x.0`) may contain breaking changes; each one is listed under "Breaking changes" in `CHANGELOG.md`.

To hear about new versions: on GitHub, choose Watch, Custom, Releases on this repository. Each final release (not a release candidate) also opens a discussion in [Announcements](https://github.com/mirabase/mirabase/discussions/categories/announcements), and [CHANGELOG.md](../CHANGELOG.md) lists what changed in each version.

## What counts as a breaking change

- Removing an operation, a field, an MCP tool or an enum value that clients can receive.
- Changing the type, meaning or default of a field, a status code, or an error `code`.
- Requiring a new request field or a new capability for an existing operation.

Not breaking: new operations, new optional request fields, new response fields, new error codes on new conditions, new enum values in fields documented as open. Clients should ignore what they do not know.

## Deprecation

From 1.0, a deprecated operation or field keeps working for at least 6 months after the release that deprecates it; before 1.0, for at least one minor release. Responses that use it carry `Deprecation` and `Sunset` headers, and the changelog names the replacement.

### Deprecated now

| What | Since | Replacement | What happens next |
| --- | --- | --- | --- |
| Citation ids `c1`, `c2`, ... whatever the source, in `/v2` search, context, answer and knowledge item search | 0.12.0 | `Prefer: citations=source`: `f1` a passage of a file or other Entry, `k1` knowledge extracted from them, `m1` a memory | In 0.13.0 a request without the header gets the new ids. `Prefer: citations=sequence` keeps `c1` at least until 30 June 2027, the date in `Sunset` |

The SDKs, the CLI's web page, the console, the MCP tools and the framework integrations of 0.12.0 ask for the new ids themselves. Clients of 0.11 send no such header and see no change until 0.13.0. A server before 0.12.0 ignores the header and answers `c1`, so read ids from the response instead of building them. Packs and answers made before keep their ids, and feedback accepts them.

## Database

Migrations only move forward. A release that cannot run next to the previous version during a rolling update says so under "Migrations" in the changelog.
