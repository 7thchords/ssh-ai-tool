// Use the actual footer button as the origin, including after a window is moved.
export function animateDock(box: HTMLElement | null, trigger: HTMLElement | null, out: boolean) {
  if (!box || !trigger || !box.clientWidth || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const b = box.getBoundingClientRect();
  const icon = trigger.getBoundingClientRect();
  const dx = icon.left + icon.width / 2 - b.left - b.width / 2;
  const dy = icon.top + icon.height / 2 - b.top - b.height / 2;
  const tiny = { transform: 'translate(' + dx + 'px,' + dy + 'px) scale(.035)', opacity: .1 };
  const full = { transform: 'none', opacity: 1 };
  return box.animate(out ? [full, tiny] : [tiny, full], { duration: 210, easing: 'cubic-bezier(.22,.72,.22,1)' });
}
