import { geometry } from './compositor.js';

// Interactive 4-cut slot reordering on the live selection preview.
// Supports pointer drag-and-drop, tap-to-swap (touch accessibility), and keyboard
// Enter/Space selection + Escape cancel. Never mutates the 60s timer.

export function getRenderedCanvasBox(canvas) {
  const rect = canvas.getBoundingClientRect();
  if (!rect.width || !rect.height) {
    return { left: rect.left, top: rect.top, width: 0, height: 0 };
  }
  const cw = canvas.width || rect.width;
  const ch = canvas.height || rect.height;
  const canvasRatio = cw / ch;
  const boxRatio = rect.width / rect.height;
  let width = rect.width;
  let height = rect.height;
  let left = rect.left;
  let top = rect.top;
  if (Math.abs(boxRatio - canvasRatio) > 0.005) {
    if (boxRatio > canvasRatio) {
      width = rect.height * canvasRatio;
      left = rect.left + (rect.width - width) / 2;
    } else {
      height = rect.width / canvasRatio;
      top = rect.top + (rect.height - height) / 2;
    }
  }
  return { left, top, width, height };
}

export function computeSlotRects(layout, canvas) {
  const g = geometry(layout);
  const box = getRenderedCanvasBox(canvas);
  if (!box.width || !box.height) return [];
  return g.slots.map(({ x, y }, index) => ({
    index,
    left: box.left + (x / g.width) * box.width,
    top: box.top + (y / g.height) * box.height,
    width: (g.photoWidth / g.width) * box.width,
    height: (g.photoHeight / g.height) * box.height,
    pctLeft: (x / g.width) * 100,
    pctTop: (y / g.height) * 100,
    pctWidth: (g.photoWidth / g.width) * 100,
    pctHeight: (g.photoHeight / g.height) * 100
  }));
}

export function hitTestSlot(layout, canvas, clientX, clientY) {
  const rects = computeSlotRects(layout, canvas);
  for (const r of rects) {
    if (clientX >= r.left && clientX <= r.left + r.width && clientY >= r.top && clientY <= r.top + r.height) {
      return r.index;
    }
  }
  return -1;
}

export function createSlotSwapper({
  paper,
  canvas,
  overlay,
  getLayout,
  getSelectedIndices,
  isLocked = () => false,
  onSwap = () => {},
  onStatus = () => {}
}) {
  let pendingSlot = -1;
  let drag = null;
  let ghostEl = null;
  let suppressClickSlot = -1;
  const buttons = [];

  for (let i = 0; i < 4; i++) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'slot-hit';
    btn.dataset.slotIndex = String(i);
    btn.setAttribute('aria-label', `${i + 1}번 칸 비어 있음`);
    btn.setAttribute('aria-disabled', 'true');
    btn.tabIndex = -1;
    const tag = document.createElement('span');
    tag.className = 'slot-hit-badge';
    tag.setAttribute('aria-hidden', 'true');
    tag.textContent = String(i + 1);
    btn.append(tag);
    overlay.append(btn);
    buttons.push(btn);
  }

  function removeGhost() {
    if (ghostEl) {
      ghostEl.remove();
      ghostEl = null;
    }
  }

  function clearDropTargets() {
    buttons.forEach(btn => {
      delete btn.dataset.dropTarget;
      delete btn.dataset.dragging;
    });
  }

  function updateVisuals() {
    const indices = getSelectedIndices();
    const layout = getLayout();
    const g = geometry(layout);
    const locked = isLocked();
    if (pendingSlot >= indices.length || locked) pendingSlot = -1;

    buttons.forEach((btn, slot) => {
      const s = g.slots[slot];
      btn.style.left = `${(s.x / g.width) * 100}%`;
      btn.style.top = `${(s.y / g.height) * 100}%`;
      btn.style.width = `${(g.photoWidth / g.width) * 100}%`;
      btn.style.height = `${(g.photoHeight / g.height) * 100}%`;

      const filled = slot < indices.length;
      const canSwap = filled && indices.length >= 2 && !locked;
      btn.dataset.filled = String(filled);
      btn.dataset.swapSelected = String(pendingSlot === slot);
      btn.setAttribute('aria-disabled', String(!canSwap));
      btn.setAttribute('aria-pressed', String(pendingSlot === slot));
      btn.tabIndex = canSwap ? 0 : -1;
      if (!filled) {
        btn.setAttribute('aria-label', `${slot + 1}번 칸 비어 있음`);
      } else if (pendingSlot === slot) {
        btn.setAttribute('aria-label', `${slot + 1}번 칸 선택됨. 바꿀 다른 칸을 누르거나 Esc로 취소하세요.`);
      } else if (pendingSlot >= 0) {
        btn.setAttribute('aria-label', `${slot + 1}번 칸과 ${pendingSlot + 1}번 칸 위치 바꾸기`);
      } else {
        btn.setAttribute('aria-label', `${slot + 1}번 칸 (촬영 ${indices[slot] + 1}번 사진) 순서 바꾸기`);
      }
    });
    paper.dataset.swapPending = pendingSlot >= 0 ? String(pendingSlot) : '';
  }

  function performSwap(fromSlot, toSlot) {
    if (isLocked()) return false;
    const indices = getSelectedIndices();
    if (fromSlot === toSlot || fromSlot < 0 || toSlot < 0 || fromSlot >= indices.length || toSlot >= indices.length) {
      return false;
    }
    pendingSlot = -1;
    onSwap(fromSlot, toSlot);
    onStatus(`${fromSlot + 1}번 칸과 ${toSlot + 1}번 칸의 순서를 바꿨어요.`);
    updateVisuals();
    return true;
  }

  function handleSlotActivate(slot) {
    if (isLocked()) return;
    const indices = getSelectedIndices();
    if (slot < 0 || slot >= indices.length || indices.length < 2) return;
    if (pendingSlot === -1) {
      pendingSlot = slot;
      updateVisuals();
      onStatus(`${slot + 1}번 칸 선택됨 · 바꿀 칸을 눌러 주세요.`);
      return;
    }
    if (pendingSlot === slot) {
      pendingSlot = -1;
      updateVisuals();
      onStatus('');
      return;
    }
    performSwap(pendingSlot, slot);
  }

  function createGhost(sourceSlot, width, height) {
    removeGhost();
    const g = geometry(getLayout());
    const s = g.slots[sourceSlot];
    const el = document.createElement('canvas');
    el.className = 'slot-drag-ghost';
    el.width = Math.max(40, Math.round(width));
    el.height = Math.max(40, Math.round(height));
    el.style.width = `${width}px`;
    el.style.height = `${height}px`;
    const ctx = el.getContext('2d');
    if (canvas.width > 0 && canvas.height > 0) {
      const sx = (s.x / g.width) * canvas.width;
      const sy = (s.y / g.height) * canvas.height;
      const sw = (g.photoWidth / g.width) * canvas.width;
      const sh = (g.photoHeight / g.height) * canvas.height;
      ctx.drawImage(canvas, sx, sy, sw, sh, 0, 0, el.width, el.height);
    }
    document.body.append(el);
    ghostEl = el;
  }

  function finishDrag(commit, clientX, clientY) {
    if (!drag) return;
    const current = drag;
    drag = null;
    try {
      if (current.button.hasPointerCapture?.(current.pointerId)) {
        current.button.releasePointerCapture(current.pointerId);
      }
    } catch { /* Ignore capture release errors. */ }
    removeGhost();
    clearDropTargets();
    delete paper.dataset.draggingSlot;

    if (!current.moved) return;
    suppressClickSlot = current.sourceSlot;
    setTimeout(() => { if (suppressClickSlot === current.sourceSlot) suppressClickSlot = -1; }, 80);

    if (!commit || isLocked()) {
      updateVisuals();
      return;
    }
    const indices = getSelectedIndices();
    const targetSlot = hitTestSlot(getLayout(), canvas, clientX, clientY);
    if (targetSlot >= 0 && targetSlot < indices.length && targetSlot !== current.sourceSlot) {
      performSwap(current.sourceSlot, targetSlot);
    } else {
      updateVisuals();
    }
  }

  buttons.forEach((btn, slot) => {
    btn.addEventListener('pointerdown', event => {
      if (isLocked()) return;
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      const indices = getSelectedIndices();
      if (slot >= indices.length || indices.length < 2) return;
      drag = {
        sourceSlot: slot,
        pointerId: event.pointerId,
        button: btn,
        startX: event.clientX,
        startY: event.clientY,
        moved: false,
        rect: btn.getBoundingClientRect()
      };
      try { btn.setPointerCapture?.(event.pointerId); } catch { /* Optional on synthetic events. */ }
    });

    btn.addEventListener('pointermove', event => {
      if (!drag || drag.pointerId !== event.pointerId) return;
      if (isLocked()) { finishDrag(false, event.clientX, event.clientY); return; }
      const dx = event.clientX - drag.startX;
      const dy = event.clientY - drag.startY;
      if (!drag.moved && Math.hypot(dx, dy) >= 8) {
        drag.moved = true;
        pendingSlot = -1;
        paper.dataset.draggingSlot = String(drag.sourceSlot);
        btn.dataset.dragging = 'true';
        createGhost(drag.sourceSlot, drag.rect.width, drag.rect.height);
        updateVisuals();
      }
      if (!drag.moved) return;
      if (ghostEl) {
        ghostEl.style.transform = `translate3d(${Math.round(event.clientX - drag.rect.width / 2)}px, ${Math.round(event.clientY - drag.rect.height / 2)}px, 0) scale(1.04)`;
      }
      const indices = getSelectedIndices();
      const hovered = hitTestSlot(getLayout(), canvas, event.clientX, event.clientY);
      buttons.forEach((b, i) => {
        const valid = hovered === i && i < indices.length && i !== drag.sourceSlot;
        b.dataset.dropTarget = String(valid);
      });
    });

    btn.addEventListener('pointerup', event => {
      if (!drag || drag.pointerId !== event.pointerId) return;
      finishDrag(true, event.clientX, event.clientY);
    });

    btn.addEventListener('pointercancel', event => {
      if (!drag || drag.pointerId !== event.pointerId) return;
      finishDrag(false, event.clientX, event.clientY);
    });

    btn.addEventListener('click', () => {
      if (suppressClickSlot === slot) {
        suppressClickSlot = -1;
        return;
      }
      handleSlotActivate(slot);
    });

    btn.addEventListener('keydown', event => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Escape') {
        if (pendingSlot >= 0 || drag) {
          event.preventDefault();
          cancelPending();
        }
      } else if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        handleSlotActivate(slot);
      }
    });
  });

  function onGlobalKeyDown(event) {
    if (event.key === 'Escape' && (pendingSlot >= 0 || drag)) {
      event.preventDefault();
      cancelPending();
    }
  }
  document.addEventListener('keydown', onGlobalKeyDown);

  function cancelPending() {
    if (drag) finishDrag(false, 0, 0);
    if (pendingSlot >= 0) {
      pendingSlot = -1;
      onStatus('');
    }
    clearDropTargets();
    removeGhost();
    delete paper.dataset.draggingSlot;
    updateVisuals();
  }

  return {
    sync: updateVisuals,
    cancelPending,
    getPendingSlot: () => pendingSlot,
    dispose() {
      cancelPending();
      document.removeEventListener('keydown', onGlobalKeyDown);
      overlay.replaceChildren();
    }
  };
}
