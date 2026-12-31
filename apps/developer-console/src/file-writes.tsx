/**
 * Writing files from the Files page: the bar above the list (the folder you are in, Upload, New folder, New file), the
 * list of uploads with each file's progress and outcome, the new-folder form, the text editor and the drop zone.
 *
 * The requests are in `upload.ts` and `text-edit.ts`. Whether the actions are offered is decided before anything loads
 * (the edition, `Edition.fileWrites`) and narrowed by what the key may do (`writeReason`): an action that would return 403
 * is drawn disabled with the reason, never left to fail.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react"

import { ApiError } from "./api.ts"
import { readDraft } from "./drafts.ts"
import { sentenceGap, useI18n, type MessageKey } from "./i18n.ts"
import { formatBytes } from "./snippets.ts"
import {
  NotEditableError, isConflict, newFileType, openText, saveText, type NotEditable, type OpenedText,
} from "./text-edit.ts"
import { useErrorText } from "./ui.tsx"
import { mayLeave, useMayLeave, useUnsavedWork } from "./unsaved.ts"
import {
  PUT_MAX_BYTES, joinPath, nameProblem, type NameProblem, type Transport, type WriteReceipt,
} from "./upload.ts"
import { useDraft } from "./use-draft.ts"

// ---- who may write ----

const NAME_PROBLEM: Readonly<Record<NameProblem, MessageKey>> = {
  empty: "name.empty", slash: "name.slash", dots: "name.dots", control: "name.control", long: "name.long",
}

/** Errors of a write in words that fit the place they show up in (an upload row, the editor, the folder form). */
function useWriteErrorText(): (error: unknown) => string {
  const { t, language } = useI18n()
  const errorText = useErrorText()
  return useCallback((error: unknown) => {
    if (error instanceof ApiError) {
      if (error.code === "store_unreachable") return t("upload.storeUnreachable", { limit: formatBytes(PUT_MAX_BYTES, language) })
      if (error.status === 413) return t("upload.tooLarge")
      if (error.code === "outside_write_root") return t("perm.outsideWriteRoot")
      if (error.code === "proposal_required") return t("upload.proposalRequired")
      if (error.code === "path_conflict") return t("folder.conflict")
    }
    return errorText(error)
  }, [t, errorText])
}

// ---- uploads ----

export type EditTarget = { readonly kind: "edit"; readonly path: string } | { readonly kind: "new"; readonly folder: string }

const NOT_EDITABLE: Readonly<Record<NotEditable, MessageKey>> = {
  too_large: "editor.tooLarge", not_text: "editor.notText", mixed_line_endings: "editor.mixed",
}

/**
 * The editor takes the list's place while it is open: the file's path, its text, Save (the one solid action here) and
 * Close. Saving an opened file sends `If-Match`; when the file changed in between the save is refused, the text of the
 * file now is shown above the typed one, and the person saves again or discards. A new file is created only where no
 * file is. What is typed is kept as a draft (`drafts.ts`) until it is saved or thrown away; the place that draws the
 * leave question is the inspector's, or the new-file form's.
 */
export function TextEditor({ transport, spaceId, target, onBase, onSaved, onClose }: {
  readonly transport: Transport
  readonly spaceId: string
  readonly target: EditTarget
  /** Told the `ETag` of the version the text in the box was read or saved at. Keep it stable. */
  readonly onBase?: (etag: string) => void
  readonly onSaved: (receipt: WriteReceipt, path: string) => void
  readonly onClose: () => void
}) {
  const { t, language } = useI18n()
  const errorText = useWriteErrorText()
  const [opened, setOpened] = useState<OpenedText | undefined>(undefined)
  const [loading, setLoading] = useState(target.kind === "edit")
  const [blocked, setBlocked] = useState<string>("")
  const [text, setText] = useState(() => (target.kind === "new" ? readDraft("newFile", spaceId, target.folder)?.text ?? "" : ""))
  const [name, setName] = useState(() => (target.kind === "new" ? readDraft("newFile", spaceId, target.folder)?.extra ?? "" : ""))
  const [saved, setSaved] = useState("")
  const [status, setStatus] = useState<{ readonly text: string; readonly tone: "info" | "error"; readonly conflict?: boolean } | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const area = useRef<HTMLTextAreaElement>(null)
  const nameField = useRef<HTMLInputElement>(null)
  const base = opened?.etag
  useEffect(() => { if (base !== undefined) onBase?.(base) }, [base, onBase])
  const path = target.kind === "edit" ? target.path : opened?.path ?? joinPath(target.folder, name.trim())

  // ---- What is typed and not saved ----
  const kind = target.kind === "edit" ? "file" : "newFile"
  const id = target.kind === "edit" ? target.path : target.folder
  const [found] = useState(() => readDraft(kind, spaceId, id))
  /** The `ETag` of the text that was typed over: another one than `opened` has means that the file changed meanwhile. */
  const [over, setOver] = useState(found?.base)
  const naming = target.kind === "new" && opened === undefined
  const typed = text !== saved || (naming && name.trim() !== "")
  // A file that is not read yet, or cannot be, says nothing about its draft.
  const unknown = target.kind === "edit" && (loading || blocked !== "")
  const conflict = !unknown && opened !== undefined && text !== saved && over !== undefined && over !== opened.etag
  const settled = useRef(false)
  const drop = useDraft(kind, spaceId, id, unknown ? null : !typed ? undefined : { text, ...(over === undefined ? {} : { base: over }), ...(name === "" ? {} : { extra: name }) })
  useMayLeave(() => typed && !unknown && !settled.current, "file", drop)
  useUnsavedWork(typed && !unknown)

  const load = useCallback(async (editPath: string) => {
    setLoading(true)
    setBlocked("")
    try {
      const file = await openText(transport, spaceId, editPath)
      const draft = readDraft("file", spaceId, editPath)
      setOpened(file)
      setText(draft?.text ?? file.text)
      setOver(draft?.base ?? file.etag)
      setSaved(file.text)
      setStatus(undefined)
    } catch (caught) {
      setBlocked(caught instanceof NotEditableError ? t(NOT_EDITABLE[caught.reason]) : errorText(caught))
    } finally {
      setLoading(false)
    }
  }, [transport, spaceId, t, errorText])

  useEffect(() => { if (target.kind === "edit") void load(target.path) }, [target, load])
  useLayoutEffect(() => {
    if (loading) return
    if (target.kind === "new" && opened === undefined) nameField.current?.focus()
    else area.current?.focus()
  }, [loading, target.kind, opened])

  const dirty = text !== saved || (target.kind === "new" && opened === undefined)
  /** The file as it is now, beside the typed text, which stays as it is. */
  const compare = async (editPath: string) => {
    try {
      const file = await openText(transport, spaceId, editPath)
      setOpened(file)
      setSaved(file.text)
      setStatus(undefined)
    } catch (caught) {
      setStatus({ text: `${t("draft.kept")}${sentenceGap(language)}${caught instanceof NotEditableError ? t(NOT_EDITABLE[caught.reason]) : errorText(caught)}`, tone: "error", conflict: true })
    }
  }
  const discard = () => {
    drop()
    setText(saved)
    setOver(opened?.etag)
    setStatus(undefined)
  }
  const close = () => { if (mayLeave(onClose)) onClose() }
  const save = async () => {
    if (busy) return
    if (target.kind === "new" && opened === undefined) {
      const problem = nameProblem(name.trim())
      if (problem !== undefined) {
        setStatus({ text: t(NAME_PROBLEM[problem]), tone: "error" })
        return
      }
    }
    setBusy(true)
    setStatus({ text: t("editor.saving"), tone: "info" })
    try {
      const receipt = await saveText(transport, spaceId, path, text, opened, newFileType(name))
      if (receipt.proposal) {
        settled.current = true
        drop()
        setSaved(text)
        setStatus({ text: t("editor.proposal"), tone: "info" })
      } else {
        // The next save replaces what was just written, at its new ETag.
        const mediaType = opened?.mediaType ?? newFileType(name)
        setOpened({ text, eol: opened?.eol ?? "\n", bom: opened?.bom ?? false, path, etag: receipt.etag, mediaType })
        setSaved(text)
        setOver(receipt.etag)
        // Before the page hears of it: it may leave the editor at once, and saved text is not asked about.
        settled.current = true
        drop()
        // What was written is said by the page (`onSaved`).
        setStatus(receipt.created ? undefined : { text: t("editor.unchanged"), tone: "info" })
        onSaved(receipt, path)
      }
    } catch (caught) {
      if (isConflict(caught) && opened !== undefined) await compare(path)
      else setStatus({ text: `${t("draft.kept")}${sentenceGap(language)}${isConflict(caught) ? t("folder.conflict") : errorText(caught)}`, tone: "error" })
    } finally {
      setBusy(false)
    }
  }

  let body: ReactNode
  if (loading) body = <p className="muted small" role="status">{t("common.loading")}</p>
  else if (blocked !== "") {
    body = (
      <>
        <p className="note note-error small" role="alert">{blocked}</p>
        {found !== undefined && <><p className="editor-label">{t("draft.yours")}</p><pre className="editor-now">{found.text}</pre></>}
      </>
    )
  }
  else {
    body = (
      <>
        {target.kind === "new" && opened === undefined && (
          <label className="field editor-name">
            <span>{t("editor.name")}</span>
            <input ref={nameField} value={name} autoComplete="off" spellCheck={false} placeholder="notes.md" disabled={busy} onChange={(event) => { const problem = nameProblem(event.target.value.trim()); settled.current = false; setName(event.target.value); setStatus(problem === undefined || problem === "empty" ? undefined : { text: t(NAME_PROBLEM[problem]), tone: "error" }) }} />
          </label>
        )}
        {conflict && (
          <div className="editor-current" data-testid="current-text">
            <p className="editor-label" role="alert">{t("draft.current")}</p>
            <pre className="editor-now" tabIndex={0}>{saved}</pre>
          </div>
        )}
        <label className="field editor-field">
          <span className={conflict ? "editor-label" : "visually-hidden"}>{conflict ? t("draft.yours") : t("editor.content")}</span>
          <textarea
            ref={area} className="editor-text" value={text} spellCheck={false} disabled={busy}
            onChange={(event) => { settled.current = false; setText(event.target.value) }}
            onKeyDown={(event) => {
              if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") { event.preventDefault(); void save() }
            }}
          />
        </label>
      </>
    )
  }
  return (
    <section
      className="editor" aria-label={target.kind === "edit" ? t("editor.title", { path: target.path }) : t("editor.newTitle", { folder: target.folder })}
      onKeyDown={(event) => { if (event.key === "Escape" && !busy && !typed) { event.stopPropagation(); onClose() } }}
    >
      <header className="editor-head">
        <h2><span className="muted">{t(target.kind === "edit" || opened !== undefined ? "editor.editing" : "editor.creating")}</span> <code>{target.kind === "edit" || opened !== undefined ? path : joinPath(target.folder, nameProblem(name.trim()) === undefined ? name.trim() : "…")}</code></h2>
        {typed && !unknown && <span className="muted small">{t("editor.unsaved")}</span>}
      </header>
      {body}
      <div className="row editor-actions">
        {blocked === "" && !loading && (
          <button type="button" className="button button-small button-primary" disabled={busy || !dirty} onClick={() => { void save() }}>{t(conflict || status?.tone === "error" ? "draft.again" : "editor.save")}</button>
        )}
        {conflict && <button type="button" className="button button-small button-quiet" disabled={busy} onClick={discard}>{t("x.discard")}</button>}
        <button type="button" className="button button-small button-quiet" disabled={busy} onClick={close}>{t("editor.close")}</button>
        {status?.conflict === true && (
          <button type="button" className="button button-small button-quiet" disabled={busy} onClick={() => { setBusy(true); void compare(path).finally(() => { setBusy(false) }) }}>{t("common.retry")}</button>
        )}
        {status !== undefined && <span className={status.tone === "error" ? "small note-error-text" : "small muted"} role={status.tone === "error" ? "alert" : "status"}>{status.text}</span>}
      </div>
    </section>
  )
}

// ---- who may write, and drag and drop: `shell/drop.ts` (Home and the new Files page use them too) ----

