import { nameKey } from "./local-key.js"

/** A slice of the parsed document. Offsets are in the original string, before trimming or normalizing names. */
export type Span = { readonly text: string; readonly start: number }

const LABELS = {
  contract_no: ["合同编号", "合同号", "contract number", "contract no", "contract no.", "contract id"],
  title: ["合同名称", "contract title", "contract name"],
  signed_date: ["签订日期", "signed date"],
  effective_date: ["生效日期", "effective date"],
  expiry_date: ["到期日", "到期日期", "合同到期日", "expiry date", "expiration date"],
  amount: ["合同总价", "合同总额", "total amount", "contract total"],
  renewal: ["续签负责人", "续约负责人", "renewal owner"],
  execution: ["经办人", "execution owner"],
  party_a: ["甲方", "party a"],
  party_b: ["乙方", "party b"],
  person: ["员工姓名", "姓名", "员工", "employee", "employee name"],
  employee_id: ["工号", "员工编号", "employee id"],
  email: ["邮箱", "电子邮箱", "email"],
  manager: ["直属上级", "汇报给", "manager", "reports to"],
  department: ["所属部门", "部门", "部门名称", "department", "department name"],
  department_code: ["部门编码", "部门编号", "department code"],
  parent: ["上级部门", "parent department"],
} as const
type Tag = keyof typeof LABELS
const tags = new Map<string, Tag>()
for (const tag of Object.keys(LABELS) as Tag[]) for (const word of LABELS[tag]) tags.set(word, tag)

export type Field = { readonly source: Span; readonly value: Span; readonly prose?: true }
export type RecordFields = ReadonlyMap<Tag, Field>

/** Anchored clauses only. A capture is a complete field, never a search for a name or date inside an assertion. */
const CLAUSES: readonly (readonly [RegExp, readonly Tag[]])[] = [
  [/^contract\s+([\w./-]+)\s+expires on\s+(.+)$/diu, ["contract_no", "expiry_date"]],
  [/^(?:((?:采购|销售|服务|租赁)合同)|合同)\s*([\w./-]+)\s*于\s*(.+?)到期$/du, ["title", "contract_no", "expiry_date"]],
  [/^(?:((?:采购|销售|服务|租赁)合同)|合同)\s*([\w./-]+)\s*到期日(?:期)?为\s*(.+)$/du, ["title", "contract_no", "expiry_date"]],
  [/^(.+?)\s+is responsible for (?:the )?renewal of contract\s+([\w./-]+)$/diu, ["renewal", "contract_no"]],
  [/^(.+?)\s*负责续(?:签|约)合同\s*([\w./-]+)$/du, ["renewal", "contract_no"]],
  [/^合同\s*([\w./-]+)\s*的?续(?:签|约)负责人(?:为|是)\s*(.+)$/du, ["contract_no", "renewal"]],
  [/^(.+?)\s+reports to\s+(.+)$/diu, ["person", "manager"]],
  [/^(.+?)\s*汇报给\s*(.+)$/du, ["person", "manager"]],
  [/^(.+?)\s+is a member of (?:the )?(.+) department$/diu, ["person", "department"]],
  [/^(.+?)\s*隶属于\s*(.+部(?:门)?)$/du, ["person", "department"]],
]

function trim(text: string, start: number): Span {
  return { text: text.trim(), start: start + text.length - text.trimStart().length }
}

function prose(source: Span): RecordFields | undefined {
  const text = source.text.replace(/[。.]$/u, "")
  for (const [pattern, fields] of CLAUSES) {
    const match = pattern.exec(text)
    if (match === null) continue
    const row = new Map<Tag, Field>()
    fields.forEach((tag, index) => {
      const pos = match.indices?.[index + 1]
      if (pos !== undefined) row.set(tag, { source, value: trim(text.slice(...pos), source.start + pos[0]), prose: true })
    })
    return row
  }
  return undefined
}

// Bound both parsing and downstream work (including pairwise checks and evidence inserts). Never publish a prefix
// of an over-budget document: the missing records could contradict the ones read so far.
export const EXPLICIT_MAX_CONTENT = 128 * 1024
const MAX_LINE = 512
const MAX_FIELDS = 256

/** A run of labeled fields is one record. Independent blocks need a blank line between them. */
export function explicitRecords(content: string): readonly RecordFields[] {
  if (content.length > EXPLICIT_MAX_CONTENT || content.includes("\0")) return []
  const out: RecordFields[] = []
  let block = new Map<Tag, Field>()
  let duplicate = false
  const flush = (): void => {
    if (block.size > 0 && !duplicate) out.push(block)
    block = new Map()
    duplicate = false
  }
  let offset = 0, count = 0
  let fence: string | undefined
  for (const raw of content.split("\n")) {
    const line = trim(raw, offset)
    offset += raw.length + 1
    if (fence !== undefined) {
      if (line.text.startsWith(fence) && line.text.replace(/^`+|^~+/u, "") === "") fence = undefined
      continue
    }
    const marker = /^(?:`{3,}|~{3,})/u.exec(line.text)
    if (marker !== null) { flush(); fence = marker[0]; continue }
    if (line.text.length === 0 || /^(?: {4}|\t)/u.test(raw)) { flush(); continue }
    if (line.text.length > MAX_LINE) return []
    const fields: [Tag, Field][] = []
    for (const part of line.text.matchAll(/[^;；]+/gu)) {
      const source = trim(part[0], line.start + part.index)
      const separator = source.text.search(/[:：]/u)
      const tag = separator > 0 ? tags.get(nameKey(source.text.slice(0, separator).replace(/^[-*]\s+/u, ""))) : undefined
      if (tag === undefined) { fields.length = 0; break }
      const value = trim(source.text.slice(separator + 1), source.start + separator + 1)
      fields.push([tag, { source, value }])
    }
    if (fields.length === 0) {
      flush()
      const sentence = prose(line)
      if (sentence !== undefined) { out.push(sentence); count += sentence.size }
    } else {
      for (const [tag, field] of fields) {
        if (block.has(tag)) duplicate = true
        block.set(tag, field)
        count += 1
      }
    }
    if (count > MAX_FIELDS) return []
  }
  flush()
  return out
}
