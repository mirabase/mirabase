const CONTROL = 'a[href], summary, button, [role="button"], [role="link"], input:is([type="button"], [type="submit"], [type="reset"], [type="checkbox"], [type="radio"])';

export function installCursorFeedback(): () => void {
  const effectsAllowed = matchMedia("(prefers-reduced-motion: no-preference) and (forced-colors: none)");
  let active: Animation | undefined;

  function flash(event: PointerEvent) {
    if (event.pointerType !== "mouse" || event.button !== 0 || !effectsAllowed.matches) return;
    if (!(event.target instanceof Element) || typeof Element.prototype.animate !== "function") return;
    const control = event.target.closest(CONTROL);
    if (!control || event.target.closest(':disabled, [aria-disabled="true"], [aria-busy="true"], .is-disabled, [inert]')) return;
    if (!getComputedStyle(event.target).cursor.trimEnd().endsWith("pointer")) return;

    active?.cancel();
    const dot = document.createElement("span");
    dot.setAttribute("aria-hidden", "true");
    Object.assign(dot.style, {
      position: "fixed",
      pointerEvents: "none",
      zIndex: "2147483647",
      left: `${event.clientX}px`,
      top: `${event.clientY}px`,
      width: "13px",
      height: "13px",
      background: "#046af9",
    });
    document.body.append(dot);
    const animation = dot.animate([
      { transform: "translate(-50%, -50%) scale(.25)", opacity: 1 },
      { opacity: .9, offset: .4 },
      { transform: "translate(-50%, -50%) scale(1)", opacity: 0 },
    ], { duration: 220, easing: "ease-out" });
    active = animation;
    const cleanup = () => {
      dot.remove();
      if (active === animation) active = undefined;
    };
    void animation.finished.then(cleanup, cleanup);
  }

  document.addEventListener("pointerdown", flash, { passive: true, capture: true });
  return () => {
    document.removeEventListener("pointerdown", flash, true);
    active?.cancel();
  };
}
