// Keyed by task id, so tasks that stay keep their place and state while a new
// one slides in.
export function renderFocusRings(threeEl, tasks, { buildTask, meta, isHeld, clearHold }) {
  const keep = new Map([...threeEl.children].map(li => [li.dataset.id, li]));
  const next = tasks.map(task => {
    let li = keep.get(task.id);
    if (li) {
      li.querySelector('.title').textContent = task.text;
      li.querySelector('.meta').replaceWith(meta(task));
    } else {
      li = buildTask(task);
      if (threeEl.children.length) li.classList.add('enter');
    }
    li.querySelector('.tab').setAttribute('aria-label', `Hold to finish: ${task.text}`);
    return li;
  });
  for (const li of keep.values()) {
    if (next.includes(li)) continue;
    clearHold(li);
    li.remove();
  }
  const held = [...threeEl.children].filter(isHeld);
  let heldIndex = 0;
  let deferred = false;
  for (const [i, li] of next.entries()) {
    if (!isHeld(li)) continue;
    const retained = held[heldIndex++];
    deferred ||= li !== retained;
    next[i] = retained;
  }
  // Do not detach a retained ring: that would release pointer capture.
  for (let i = next.length - 1, anchor = null; i >= 0; i--) {
    const li = next[i];
    if (!isHeld(li) && (li.parentNode !== threeEl || li.nextSibling !== anchor)) threeEl.insertBefore(li, anchor);
    anchor = li;
  }
  return deferred;
}
