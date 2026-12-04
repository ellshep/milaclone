// Task IDs can repeat across lists. Keep each retained ring attached to its row.
export const ringKey = task => JSON.stringify([task.listId ?? '', task.id]);

export function renderFocusRings(threeEl, tasks, { buildTask, meta, isHeld, clearHold }) {
  const children = [...threeEl.children];
  const keep = new Map(children.map(li => [li.dataset.key, li]));
  const next = tasks.map(task => {
    const key = ringKey(task);
    let li = keep.get(key);
    if (li) {
      keep.delete(key);
      li.querySelector('.title').textContent = task.text;
      li.querySelector('.meta').replaceWith(meta(task));
    } else {
      li = buildTask(task);
      if (threeEl.children.length) li.classList.add('enter');
    }
    li.querySelector('.tab').setAttribute('aria-label', `Hold to finish: ${task.text}`);
    return li;
  });
  for (const li of children) {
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

// A hold belongs to its ring and to the pointer or key that started it.
export function focusHolds({ holdMs, tapMs, onFinish, onEnd }) {
  const holds = new Map();

  function start(li, tab, owner) {
    if (holds.has(li) || li.classList.contains('charged')) return;
    if (typeof owner === 'number') tab.setPointerCapture(owner);
    li.classList.remove('hinting');
    li.classList.add('holding');
    const timer = setTimeout(() => onFinish(li), holdMs);
    holds.set(li, { tab, owner, timer, at: performance.now() });
  }

  function clear(li) {
    const hold = holds.get(li);
    if (!hold) return;
    holds.delete(li);
    clearTimeout(hold.timer);
    if (typeof hold.owner === 'number' && hold.tab.hasPointerCapture(hold.owner)) {
      hold.tab.releasePointerCapture(hold.owner);
    }
    li.classList.remove('holding');
  }

  function stop(li, owner) {
    const hold = holds.get(li);
    if (!hold || hold.owner !== owner) return;
    clear(li);
    if (performance.now() - hold.at < tapMs) {
      li.classList.add('hinting');
      setTimeout(() => li.classList.remove('hinting'), 1800);
    }
    onEnd();
  }

  function bind(li, tab) {
    tab.addEventListener('pointerdown', e => {
      if (e.button === 0) start(li, tab, e.pointerId);
    });
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
      tab.addEventListener(type, e => stop(li, e.pointerId));
    }
    tab.addEventListener('keydown', e => {
      if (e.key !== ' ' && e.key !== 'Enter') return;
      e.preventDefault();
      if (!e.repeat) start(li, tab, e.key);
    });
    tab.addEventListener('keyup', e => {
      if (e.key !== ' ' && e.key !== 'Enter') return;
      e.preventDefault();
      stop(li, e.key);
    });
    tab.addEventListener('blur', () => {
      const owner = holds.get(li)?.owner;
      if (typeof owner === 'string') stop(li, owner);
    });
    tab.addEventListener('contextmenu', e => e.preventDefault()); // a long press is ours
    // Screen readers activate with a click that no pointer or key made (detail 0).
    tab.addEventListener('click', e => {
      if (e.detail === 0 && !holds.has(li) && !li.classList.contains('charged')) onFinish(li);
    });
  }

  return { bind, clear, has: li => holds.has(li), size: () => holds.size };
}
