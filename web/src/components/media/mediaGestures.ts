import { createSignal } from "solid-js";

function distance(a: PointerEvent, b: PointerEvent) {
  return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
}

export function createMediaGestures(move: (step: number) => void, close: () => void) {
  let image: HTMLImageElement | undefined;
  const [view, setView] = createSignal({ scale: 1, x: 0, y: 0 });
  const pointers = new Map<number, PointerEvent>();
  let start: PointerEvent | undefined;
  let lastTap: PointerEvent | undefined;
  let dragged = false;
  let backgroundTap = false;

  // Keep the content under the pointer (or pinch midpoint) stationary, and
  // stop at the edges so a small image can never be dragged out of view.
  function transform(scale: number, cx: number, cy: number, dx = 0, dy = 0) {
    if (!image?.parentElement) return;
    const rect = image.parentElement.getBoundingClientRect();
    const prev = view();
    const zoom = Math.max(1, Math.min(8, scale));
    const offset = (before: number, center: number, delta: number, size: number, viewport: number) => {
      const limit = Math.max(0, (size * zoom - viewport) / 2);
      const next = center + (before - center + delta) * zoom / prev.scale;
      return Math.max(-limit, Math.min(next, limit));
    };
    setView({
      scale: zoom,
      x: offset(prev.x, cx - rect.left - rect.width / 2, dx, image.offsetWidth, rect.width),
      y: offset(prev.y, cy - rect.top - rect.height / 2, dy, image.offsetHeight, rect.height),
    });
  }

  function down(event: PointerEvent) {
    backgroundTap = false;
    if (document.fullscreenElement || event.button !== 0 || !(event.currentTarget instanceof HTMLElement)) return;
    if (event.target instanceof HTMLVideoElement && (event.pointerType !== "touch" ||
      event.clientY > event.target.getBoundingClientRect().bottom - 56)) return;
    if (!pointers.size) {
      start = event;
      dragged = false;
    } else {
      start = undefined;
      lastTap = undefined;
    }
    pointers.set(event.pointerId, event);
    if (!(event.target instanceof HTMLVideoElement)) event.currentTarget.setPointerCapture(event.pointerId);
  }

  function drag(event: PointerEvent) {
    const prev = pointers.get(event.pointerId);
    if (!prev || document.fullscreenElement) return;
    pointers.set(event.pointerId, event);
    const dx = event.clientX - prev.clientX;
    const dy = event.clientY - prev.clientY;
    if (start && distance(start, event) > 6) dragged = true;
    if (pointers.size === 2) {
      const other = Array.from(pointers.values()).find(p => p !== event);
      if (!other) return;
      const ratio = distance(event, other) / Math.max(1, distance(prev, other));
      transform(view().scale * ratio, (event.clientX + other.clientX) / 2, (event.clientY + other.clientY) / 2, dx / 2, dy / 2);
    } else if (view().scale > 1) {
      transform(view().scale, event.clientX, event.clientY, dx, dy);
    }
  }

  function up(event: PointerEvent) {
    if (!pointers.delete(event.pointerId) || pointers.size || document.fullscreenElement) return;
    if (!start) {
      if (view().scale < 1.05) setView({ scale: 1, x: 0, y: 0 });
      return;
    }
    const dx = event.clientX - start.clientX;
    const dy = event.clientY - start.clientY;
    if (dragged || distance(start, event) > 6) {
      lastTap = undefined;
      if (view().scale !== 1 || event.pointerType !== "touch") return;
      if (Math.abs(dx) > Math.max(48, Math.abs(dy) * 1.5)) {
        move(dx < 0 ? 1 : -1);
      } else if (dy > Math.max(100, Math.abs(dx) * 2)) {
        close();
      }
    } else if (start.target === event.currentTarget) {
      // Keep the stage mounted until the browser delivers the tap's click.
      backgroundTap = true;
    } else if (start.target === image) {
      if (event.pointerType === "touch" && (!lastTap || event.timeStamp - lastTap.timeStamp > 350 || distance(lastTap, event) > 32)) {
        lastTap = event;
        return;
      }
      lastTap = undefined;
      transform(view().scale > 1 ? 1 : 3, event.clientX, event.clientY);
    }
  }

  return {
    zoomed: () => view().scale > 1,
    toggleZoom() {
      const rect = image?.parentElement?.getBoundingClientRect();
      if (rect) transform(view().scale > 1 ? 1 : 3, rect.left + rect.width / 2, rect.top + rect.height / 2);
    },
    image: (element: HTMLImageElement) => { image = element; },
    style: () => ({
      transform: `translate(${view().x}px, ${view().y}px) scale(${view().scale})`,
      cursor: view().scale > 1 ? "grab" : "zoom-in",
    }),
    handlers: {
      onClick: () => {
        if (backgroundTap) close();
        backgroundTap = false;
      },
      onPointerDown: down,
      onPointerMove: drag,
      onPointerUp: up,
      onPointerCancel: (event: PointerEvent) => { pointers.delete(event.pointerId); start = undefined; },
      onWheel: (event: WheelEvent) => {
        if (!image || document.fullscreenElement) return;
        event.preventDefault();
        transform(view().scale * Math.exp(-event.deltaY / 400), event.clientX, event.clientY);
      },
    },
  };
}
