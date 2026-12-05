// Dragging, with pointer events so a finger works as well as a mouse. The row
// follows the pointer; the movable row beneath it shows where it will land; near
// the top or bottom of the window the page scrolls.
const EDGE = 64;

export function attachFocusDrag(listEl, { onDrop, onEnd }) {
  let drag = null;

  function clearMarks() {
    for (const n of listEl.querySelectorAll('.drop-before, .drop-after'))
      n.classList.remove('drop-before', 'drop-after');
  }

  function trackDrag() {
    const { li, x, y } = drag;
    li.style.transform = `translateY(${y + scrollY - drag.startY}px)`;
    // the dragged row ignores the pointer (focus.css .dragging), so this finds the row beneath it
    const over = document.elementFromPoint(x, y)?.closest('.row.movable');
    clearMarks();
    drag.target = null;
    if (!over || over === li || !listEl.contains(over)) return;
    const box = over.getBoundingClientRect();
    drag.target = { li: over, after: y > box.top + box.height / 2 };
    over.classList.add(drag.target.after ? 'drop-after' : 'drop-before');
  }

  function scrollFrame() {
    if (!drag) return;
    const { y } = drag;
    const step = y < EDGE ? -(EDGE - y) / 4 : y > innerHeight - EDGE ? (y - innerHeight + EDGE) / 4 : 0;
    if (step) {
      scrollBy(0, Math.round(step));
      trackDrag();
    }
    drag.raf = requestAnimationFrame(scrollFrame);
  }

  function cancelDrag() {
    if (!drag) return null;
    const ended = drag;
    const { li, grip, pointerId, raf } = ended;
    drag = null;
    cancelAnimationFrame(raf);
    if (grip.hasPointerCapture(pointerId)) grip.releasePointerCapture(pointerId);
    li.classList.remove('dragging');
    li.style.transform = '';
    clearMarks();
    return ended;
  }

  function endDrag(drop) {
    const ended = cancelDrag();
    if (!ended) return;
    const { id, target } = ended;
    if (drop && target) onDrop(id, target.li.dataset.id, target.after);
    onEnd();
  }

  listEl.addEventListener('pointerdown', e => {
    const grip = e.target.closest('.grip');
    const li = grip?.closest('.row.movable');
    if (!li || e.button !== 0 || drag) return;
    e.preventDefault();
    grip.setPointerCapture(e.pointerId);
    li.classList.add('dragging');
    drag = {
      li,
      grip,
      pointerId: e.pointerId,
      id: li.dataset.id,
      x: e.clientX,
      y: e.clientY,
      startY: e.clientY + scrollY,
      target: null,
    };
    drag.raf = requestAnimationFrame(scrollFrame);
  });
  listEl.addEventListener('pointermove', e => {
    if (e.pointerId !== drag?.pointerId) return;
    drag.x = e.clientX;
    drag.y = e.clientY;
    trackDrag();
  });
  listEl.addEventListener('pointerup', e => {
    if (e.pointerId === drag?.pointerId) endDrag(true);
  });
  listEl.addEventListener('pointercancel', e => {
    if (e.pointerId === drag?.pointerId) endDrag(false);
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') endDrag(false);
  });

  return { isDragging: () => drag !== null, cancelDrag };
}
