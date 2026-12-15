// Task IDs can repeat across lists. Keep each retained ring attached to its row.
export const ringKey = task => JSON.stringify([task.listId, task.id]);

export function currentDoneRow(row, tasks, tasksTruncated) {
  const matches = tasks.filter(task => task.id === row.id);
  const exact = matches.find(task => task.listId === row.listId);
  if (exact) return exact;
  const moves = matches.filter(
    task => Number.isFinite(task.moved?.at) && task.moved.at > (row.moved?.at ?? 0) && task.createdAt === row.createdAt
  );
  const direct = moves.filter(task => task.moved.from === row.listId);
  if (direct.length === 1) return direct[0];
  // When only the most recent hop is known, keep the warning named, not on a guessed row.
  if (tasksTruncated || moves.length) return row;
}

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
export function focusHolds({ holdMs, tapMs, onFinish, onEnd, canFinish }) {
  // The Done endpoint takes only a task ID, so two rings cannot own it together.
  const holds = new Map();
  const holdFor = li => {
    const hold = holds.get(li.dataset.id);
    return hold?.li === li ? hold : null;
  };
  const available = li => !holds.has(li.dataset.id) && canFinish(li.dataset.id);

  function start(li, tab, owner) {
    if (!available(li)) return;
    if (typeof owner === 'number') tab.setPointerCapture(owner);
    li.classList.remove('hinting');
    li.classList.add('holding');
    const timer = setTimeout(() => onFinish(li), holdMs);
    holds.set(li.dataset.id, { li, tab, owner, timer, at: performance.now() });
  }

  function clear(li) {
    const hold = holdFor(li);
    if (!hold) return;
    holds.delete(li.dataset.id);
    clearTimeout(hold.timer);
    if (typeof hold.owner === 'number' && hold.tab.hasPointerCapture(hold.owner)) {
      hold.tab.releasePointerCapture(hold.owner);
    }
    li.classList.remove('holding');
  }

  function stop(li, owner) {
    const hold = holdFor(li);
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
      if (!e.repeat) start(li, tab, e.code);
    });
    tab.addEventListener('keyup', e => {
      if (e.key !== ' ' && e.key !== 'Enter') return;
      e.preventDefault();
      stop(li, e.code);
    });
    tab.addEventListener('blur', () => {
      const owner = holdFor(li)?.owner;
      if (typeof owner === 'string') stop(li, owner);
    });
    tab.addEventListener('contextmenu', e => e.preventDefault()); // a long press is ours
    // Screen readers activate with a click that no pointer or key made (detail 0).
    tab.addEventListener('click', e => {
      if (e.detail === 0 && available(li)) onFinish(li);
    });
  }

  return { bind, clear, has: li => holdFor(li) !== null, size: () => holds.size };
}
