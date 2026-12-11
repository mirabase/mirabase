import { edition } from "#edition"
import { useI18n } from "../../i18n.ts"
import { StateBlock } from "../../ui.tsx"
import { ModuleFrame } from "../kit/ModuleFrame.tsx"

/**
 * For a Member: which parts of the Overview are an Owner's or Admin's, and whom to ask. Takes the place of Recent
 * activity. The local edition has no team: there it names the key `mirabase web` holds and what to start it with.
 */
export function AccessModule() {
  const { t } = useI18n()
  return (
    <ModuleFrame id="access" title={t("module.access.title")} className="access-module">
      {edition.name === "local"
        ? <StateBlock tone="limited" title={t("local.limited.title")}>{t("local.limited.body")}</StateBlock>
        : <StateBlock tone="limited" title={t("overview.limited.title")}>{t("overview.limited.body")}</StateBlock>}
    </ModuleFrame>
  )
}
