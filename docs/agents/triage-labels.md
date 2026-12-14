# Triage Labels

The skills speak in terms of five canonical triage state roles (and two category roles). This file maps those roles to the actual label strings defined in `.github/labels.yml` and described in `docs/community/triage.md`.

## State roles

| Label in mattpocock/skills | Label in our tracker | Meaning                                                                                      |
| -------------------------- | -------------------- | -------------------------------------------------------------------------------------------- |
| `needs-triage`             | `triage`             | New, or the author replied; a maintainer needs to evaluate this issue                        |
| `needs-info`               | `needs-info`         | Waiting on reporter for more information (also see `needs-repro` when repro steps are missing) |
| `ready-for-agent`          | `ready-for-agent`    | Fully specified, ready for an AFK agent (not yet in `.github/labels.yml`; see note below)    |
| `ready-for-human`          | `ready-for-human`    | Requires human implementation (not yet in `.github/labels.yml`; see note below)              |
| `wontfix`                  | `wontfix`            | Will not be actioned                                                                         |

## Category roles

| Label in mattpocock/skills | Label in our tracker | Meaning                                      |
| -------------------------- | -------------------- | -------------------------------------------- |
| `bug`                      | `type/bug`           | Something does not work as documented        |
| `enhancement`              | `type/feature`       | A new capability or change in behaviour      |

When a skill mentions a role (e.g. "apply the AFK-ready triage label"), use the corresponding label string from these tables. Also apply the appropriate `area/*` label(s) from `.github/labels.yml`.

## Note on `ready-for-agent` and `ready-for-human`

Repository labels are managed declaratively in `.github/labels.yml` and synced with `.github/sync-labels.sh`. Today `.github/labels.yml` uses `accepted` (optionally with `good first issue` or `help wanted`) rather than separate `ready-for-agent` / `ready-for-human` labels. Either add `ready-for-agent` and `ready-for-human` to `.github/labels.yml` and run `.github/sync-labels.sh`, or edit the "Label in our tracker" column above to map both to `accepted`.
