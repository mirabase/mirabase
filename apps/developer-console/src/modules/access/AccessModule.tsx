import { useI18n } from "../../i18n.ts"
import { StateBlock } from "../../ui.tsx"
import { ModuleFrame } from "../kit/ModuleFrame.tsx"

/** For a Member: which parts of the Overview are an Owner's or Admin's, and whom to ask. Takes the place of Recent activity. */
export function AccessModule() {
  const { t } = useI18n()
  return (
    <ModuleFrame id="access" title={t("module.access.title")} className="access-module">
      <StateBlock tone="limited" title={t("overview.limited.title")}>{t("overview.limited.body")}</StateBlock>
    </ModuleFrame>
  )
}
