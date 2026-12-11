import { useEffect, useState } from "react"

const COARSE = "(pointer: coarse)"

/** Whether the main pointer is a finger (`pointer: coarse`); follows a change, as when a keyboard with a trackpad is attached. */
export function useCoarsePointer(): boolean {
  const [coarse, setCoarse] = useState(() => typeof matchMedia === "function" && matchMedia(COARSE).matches)
  useEffect(() => {
    if (typeof matchMedia !== "function") return
    const query = matchMedia(COARSE)
    const update = () => { setCoarse(query.matches) }
    update()
    query.addEventListener("change", update)
    return () => { query.removeEventListener("change", update) }
  }, [])
  return coarse
}
