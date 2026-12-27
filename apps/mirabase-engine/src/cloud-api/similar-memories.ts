import type { AuthContext } from "../access/auth/index.js"
import { hasCapability } from "../access/auth/index.js"
import type { Engine } from "../engine.js"
import type { DeveloperMemory, SimilarMemory } from "./memory-governance.js"
import { listDeveloperMemories, withAuthors } from "./memory-view.js"

/** The most memories a receipt names. */
export const MAX_SIMILAR_MEMORIES = 3

/** How many of the Space's newest confirmed team memories are compared. An older one is not found. */
const COMPARED_MEMORIES = 200

/** The share of the shorter statement's words both statements must have. */
const MIN_SHARED = 0.4

const WORD = /[\p{L}\p{N}]+/gu
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u
/** Words that say nothing about the topic; two statements that share only these are not about the same thing. */
const COMMON = new Set([
  "a", "an", "the", "of", "in", "on", "at", "to", "for", "and", "or", "is", "are", "was", "be", "we", "our", "it", "this", "that", "with", "by", "as", "from",
  "not", "no", "use", "uses", "should", "must", "will", "always", "never", "now",
  ..."的了是在有我们你他它和与或就都要把被这那个不用从到对为以后",
])

type Terms = { readonly units: ReadonlySet<string>; readonly pairs: ReadonlySet<string> }

/** Latin words without a plural `s`; for Chinese, Japanese and Korean the characters, and their pairs. */
function termsOf(text: string): Terms {
  const units = new Set<string>()
  const pairs = new Set<string>()
  for (const [word] of text.normalize("NFKC").toLowerCase().matchAll(WORD)) {
    if (!CJK.test(word)) {
      const stem = word.length > 3 && word.endsWith("s") ? word.slice(0, -1) : word
      if (!COMMON.has(word)) { units.add(stem); pairs.add(stem) }
      continue
    }
    const characters = [...word]
    characters.forEach((character, index) => {
      if (!COMMON.has(character)) units.add(character)
      const next = characters[index + 1]
      if (next !== undefined && !(COMMON.has(character) || COMMON.has(next))) pairs.add(`${character}${next}`)
    })
  }
  return { units, pairs }
}

function shared(left: ReadonlySet<string>, right: ReadonlySet<string>): number {
  let count = 0
  for (const item of left) if (right.has(item)) count += 1
  return count
}

/** From 0 (not about the same thing) to 1. Words only: the same decision in quite different words is not recognised. */
export function statementSimilarity(left: string, right: string): number {
  const a = termsOf(left)
  const b = termsOf(right)
  const common = shared(a.units, b.units)
  // One word in common, or single characters that happen to occur in both, is chance.
  if (common < 2 || shared(a.pairs, b.pairs) === 0) return 0
  const share = common / Math.min(a.units.size, b.units.size)
  return share < MIN_SHARED ? 0 : share
}

/**
 * The first few, the last of them a colleague's when all would be the writer's own: several near copies of one's own
 * statement must not hide the one that somebody else decided differently.
 */
function closestWithAColleague(ranked: readonly DeveloperMemory[], own: string | undefined): readonly DeveloperMemory[] {
  const first = ranked.slice(0, MAX_SIMILAR_MEMORIES)
  if (own === undefined || first.some((memory) => memory.author !== own)) return first
  const colleague = ranked.find((memory) => memory.author !== own)
  return colleague === undefined ? first : [...first.slice(0, MAX_SIMILAR_MEMORIES - 1), colleague]
}

/**
 * The confirmed team memories closest to one that was just written, for its receipt: two people who decide the same
 * thing differently otherwise both count and nobody is told. Nothing is replaced: whoever wrote it decides whether to
 * correct one. Only memories the caller can list are named, so a key without `knowledge:read` gets none.
 *
 * Runs after the write is committed and never fails it: without the comparison the receipt has no `similar`.
 */
export async function similarTeamMemories(engine: Engine, auth: AuthContext, written: DeveloperMemory): Promise<readonly SimilarMemory[]> {
  if (written.scope !== "project" || written.space_id === undefined || !hasCapability(auth, "knowledge:read")) return []
  try {
    const { data } = await listDeveloperMemories(engine, auth, {
      limit: COMPARED_MEMORIES, scope: "project", status: "confirmed", spaceId: written.space_id,
    })
    const ranked = data
      .filter((memory) => memory.id !== written.id && memory.valid_to === undefined)
      .map((memory) => ({ memory, score: statementSimilarity(written.text, memory.text) }))
      .filter(({ score }) => score > 0)
      .sort((left, right) => right.score - left.score || right.memory.created_at.localeCompare(left.memory.created_at))
      .map(({ memory }) => memory)
    const [own, ...named] = await withAuthors(engine, auth, [written, ...ranked])
    return closestWithAColleague(named, own?.author).map((memory) => ({
      id: memory.id, text: memory.text, ...(memory.author === undefined ? {} : { author: memory.author }), created_at: memory.created_at,
    }))
  } catch {
    // Best effort: the memory is stored either way, and a failed comparison must not make the caller write it again.
    return []
  }
}
