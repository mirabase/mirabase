/**
 * 登录页上的“同意服务条款和隐私政策”勾选框。勾上之后才能继续（GitHub 或邮箱验证码）；勾选本身只记在本标签页的
 * sessionStorage 里，登录回来、会话还没接受过当前版本的条款时，条款页拿它直接替用户提交 `POST /v2/auth/terms`，
 * 不再让刚勾过的人再勾一遍。服务端记的仍是那次提交（版本和时间），这里不另起一套记录。
 *
 * 只认 30 分钟内的勾选：GitHub 授权或收验证码用不了更久，过期的、别的标签页的都不算，条款页照常让人自己勾。
 */
const STORAGE_KEY = "mirabase-console-signup-agreement"
export const AGREEMENT_TTL_MS = 30 * 60 * 1000

type AgreementStore = Pick<Storage, "getItem" | "setItem" | "removeItem">

export function rememberAgreement(store: AgreementStore | undefined, now: number = Date.now()): void {
  try {
    store?.setItem(STORAGE_KEY, String(now))
  } catch {
    // 存不下只是登录后要在条款页再勾一次。
  }
}

/** 看一眼有没有有效的勾选，不清掉（条款页决定先显示“正在继续”还是表单）。 */
export function hasAgreement(store: AgreementStore, now: number = Date.now()): boolean {
  try {
    const raw = store.getItem(STORAGE_KEY)
    if (raw === null || !/^\d{1,16}$/u.test(raw)) return false
    const at = Number(raw)
    return at <= now && now - at <= AGREEMENT_TTL_MS
  } catch {
    return false
  }
}

/** 取出并清掉：一次勾选只替用户提交一次。 */
export function takeAgreement(store: AgreementStore, now: number = Date.now()): boolean {
  const valid = hasAgreement(store, now)
  try {
    store.removeItem(STORAGE_KEY)
  } catch {
    // 没有可清的。
  }
  return valid
}

/** 清掉：取消勾选、或会话已经接受了当前条款时调，免得留着的勾选替以后换版的条款提交。 */
export function forgetAgreement(store: AgreementStore | undefined): void {
  try {
    store?.removeItem(STORAGE_KEY)
  } catch {
    // 没有可清的。
  }
}

/** 本标签页的 sessionStorage；被浏览器禁用（读它就抛错）或不在浏览器里时是 undefined。 */
export function tabStorage(): AgreementStore | undefined {
  try {
    return typeof sessionStorage === "undefined" ? undefined : sessionStorage
  } catch {
    return undefined
  }
}

/**
 * 隐私政策的地址：构建时给了 `VITE_MIRABASE_PRIVACY_URL` 就用它，否则和条款放在同一目录下
 * （`https://mirabase.io/developers/terms` → `…/developers/privacy`）。条款地址不是以 `/terms` 结尾时没有隐私政策链接。
 */
export function privacyUrlFor(termsUrl: string | undefined, configured: string | undefined): string | undefined {
  if (configured !== undefined && /^https:\/\//u.test(configured)) return configured
  if (termsUrl === undefined) return undefined
  try {
    const url = new URL(termsUrl)
    if (!/\/terms\/?$/u.test(url.pathname)) return undefined
    url.pathname = url.pathname.replace(/\/terms(\/?)$/u, "/privacy$1")
    return url.href
  } catch {
    return undefined
  }
}
