// Reads a library over the REST API: every Entry of a Space, and the whole text of each. It never writes.
import { Stopped } from "./model.mjs";

const PAGE = 100;
const TEXT_WINDOW = 100_000;
const TRIES = 5;

export const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** Seconds to wait before trying again: what the server asks for, at most a minute, or a growing pause. */
export const waitSeconds = (response, attempt) => {
  const asked = Number(response?.headers.get("retry-after"));
  return asked > 0 ? Math.min(asked, 60) : 2 ** attempt * 0.5;
};

export function openLibrary({ url, key, space }) {
  const origin = url.replace(/\/+$/u, "");
  async function get(path, params) {
    for (let attempt = 1; ; attempt++) {
      let response;
      let reason;
      try {
        response = await fetch(`${origin}${path}?${new URLSearchParams(params)}`, {
          headers: { authorization: `Bearer ${key}` }, redirect: "manual", signal: AbortSignal.timeout(60_000),
        });
        if (response.ok) return await response.json();
        const { error } = await response.json().catch(() => ({}));
        // A server can repeat the key that it was sent.
        reason = String(error?.message ?? `HTTP ${response.status}`).replaceAll(key, "[key]");
        if (response.status === 401 || response.status === 403) throw new Stopped(`Mirabase refuses the key: ${reason}`);
        if (response.status !== 429 && response.status < 500) throw Object.assign(new Error(reason), { code: error?.code ?? "refused" });
      } catch (error) {
        if (error instanceof Stopped || (response && !response.ok && error.code)) throw error;
        reason = error.cause?.code ?? error.name;
      }
      if (attempt === TRIES) throw Object.assign(new Error(`Mirabase does not answer: ${reason}`), { down: true });
      await pause(waitSeconds(response, attempt - 1) * 1000);
    }
  }

  /** Every Entry of the Space, with or without a path, the oldest first. A listing, not a search: nothing ranks low. */
  async function list() {
    const entries = new Map();
    for (let cursor; ; ) {
      const page = await get("/v2/entries", { space_id: space, limit: PAGE, ...(cursor && { cursor }) });
      for (const entry of page.data) entries.set(entry.id, entry);
      if (!page.next_cursor) return [...entries.values()].reverse();
      cursor = page.next_cursor;
    }
  }

  /** The whole text of the version that was listed. Throws with the server's reason when there is none. */
  async function read(entry) {
    let text = "";
    for (let offset = 0; ; ) {
      const part = await get(`/v2/entries/${encodeURIComponent(entry.id)}/content`, {
        view: "text", version: entry.latest_version_id, offset, max_chars: TEXT_WINDOW,
      });
      text += part.text ?? "";
      if (!part.content_window?.truncated) return text;
      offset = part.content_window.next_offset;
    }
  }
  /** One small request that fails when Mirabase does not answer. */
  const check = () => get("/v2/entries", { space_id: space, limit: 1 });
  return { list, read, check };
}
