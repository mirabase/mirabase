import { edition } from "#edition"
import { addsContent } from "../../edition/types.ts"
import { useI18n } from "../../i18n.ts"
import { StateBlock } from "../../ui.tsx"
import { NextLink } from "./AppLink.tsx"

/**
 * The one state every page shows for a Space with nothing in it (Files, Knowledge, Memory, Context, Tasks),
 * drawn as the console's state block: what is the case on this page (`title`, for example "No files in this Space") and
 * one next step, the same on every page: the first-run block of Home (`/?start=add`), where content is added and asked
 * about. A person who opens the empty pages one after another is sent to one place, not to a key form here and a set of
 * commands there.
 *
 * `adds` is whether this console adds content itself (`addsContent`); where it does not, the next step is connecting the
 * agent that will. A Member does not add content to the Space, so they are told whom to ask.
 */
export function GetStartedEmpty({ title, manages = true, adds = addsContent(edition) }: {
  readonly title?: string | undefined
  readonly manages?: boolean
  readonly adds?: boolean
}) {
  const { t } = useI18n()
  const action = manages
    ? <NextLink href={adds ? "/?start=add" : "/?start=connect"}>{t(adds ? "guide.add.title" : "guide.connect.title")}</NextLink>
    : undefined
  return (
    <StateBlock className="get-started-empty" title={title ?? t("empty.title")} action={action}>
      {manages ? undefined : t("empty.member")}
    </StateBlock>
  )
}
