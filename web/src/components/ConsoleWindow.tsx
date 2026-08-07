import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type React from "react";
import { useStore } from "../state/store";

// STATUSTEXT belongs on the flying view, not buried in Setup: it is where the
// FCU says "PreArm: ..." or the Lua script says "KAM: target = mission item N".
// Two placements, operator's choice:
//   floating — a window over the map, dragged by its title bar, resized by the
//              bottom-right grip;
//   docked   — pinned to the bottom of the right side bar under the controls,
//              resized by its top edge.
const MARGIN = 12;
const MIN_W = 220;
const MIN_H = 110;

interface Size {
  w: number;
  h: number;
}

type MoveGesture = { px: number; py: number; x: number; y: number };
type SizeGesture = { px: number; py: number; w: number; h: number; edge: "corner" | "top" };

export default function ConsoleWindow() {
  const log = useStore((s) => s.log);
  const ref = useRef<HTMLDivElement>(null);
  const move = useRef<MoveGesture | null>(null);
  const resize = useRef<SizeGesture | null>(null);

  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  const [size, setSize] = useState<Size>({ w: 340, h: 220 });
  const [collapsed, setCollapsed] = useState(false);
  const [docked, setDocked] = useState(false);
  // The docked slot is created by App; it only exists in the DOM after the
  // first commit, so the portal target is resolved in a layout effect.
  const [dockEl, setDockEl] = useState<HTMLElement | null>(null);

  useLayoutEffect(() => setDockEl(document.getElementById("console-dock")), []);

  // Keep the floating window inside the map pane; one dragged past the edge (or
  // left there by a window resize) would be unreachable.
  const clamp = useCallback((x: number, y: number) => {
    const el = ref.current;
    const parent = el?.offsetParent as HTMLElement | null;
    if (!el || !parent) return { x, y };
    const maxX = Math.max(MARGIN, parent.clientWidth - el.offsetWidth - MARGIN);
    const maxY = Math.max(MARGIN, parent.clientHeight - el.offsetHeight - MARGIN);
    return { x: Math.min(Math.max(x, MARGIN), maxX), y: Math.min(Math.max(y, MARGIN), maxY) };
  }, []);

  // Park it bottom-left on first layout (measured, so it clears the cursor
  // readout), and re-clamp whenever its size or the window changes. Layout
  // effect: no first-paint flash.
  useLayoutEffect(() => {
    if (docked) return;
    const place = () =>
      setPos((p) => {
        const el = ref.current;
        const parent = el?.offsetParent as HTMLElement | null;
        if (!el || !parent) return p;
        return clamp(p?.x ?? MARGIN, p?.y ?? parent.clientHeight - el.offsetHeight - 34);
      });
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [clamp, collapsed, size, docked]);

  const endGesture = (e: React.PointerEvent<HTMLElement>) => {
    move.current = null;
    resize.current = null;
    // Not captured when the press started on a title-bar button.
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  };

  const applyMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const g = move.current;
    if (!g) return;
    setPos(clamp(g.x + (e.clientX - g.px), g.y + (e.clientY - g.py)));
  };

  const applyResize = (e: React.PointerEvent<HTMLDivElement>) => {
    const g = resize.current;
    if (!g) return;
    if (g.edge === "corner") {
      // Grow right/down from the window's own origin, stopping at the pane edge.
      const pane = ref.current?.offsetParent as HTMLElement | null;
      const maxW = pane && pos ? pane.clientWidth - pos.x - MARGIN : Infinity;
      const maxH = pane && pos ? pane.clientHeight - pos.y - MARGIN : Infinity;
      setSize({
        w: Math.min(Math.max(MIN_W, g.w + (e.clientX - g.px)), maxW),
        h: Math.min(Math.max(MIN_H, g.h + (e.clientY - g.py)), maxH),
      });
    } else {
      // Docked: the window is anchored to the bottom of the side bar, so its top
      // edge is what slides — up is taller. Leave room for the panel above it
      // rather than letting the log eat the whole side bar.
      const side = dockEl?.parentElement;
      const maxH = side ? side.clientHeight - 160 : Infinity;
      setSize((s) => ({ w: s.w, h: Math.min(Math.max(MIN_H, g.h - (e.clientY - g.py)), maxH) }));
    }
  };

  // The title bar is the big, obvious target, so it does whatever the current
  // placement needs: move the window when floating, slide the height up and
  // down when docked (where there is nowhere to move it to).
  const barHandlers = {
    onPointerDown: (e: React.PointerEvent<HTMLDivElement>) => {
      if ((e.target as HTMLElement).closest("button")) return;
      if (docked) {
        if (collapsed) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        resize.current = { px: e.clientX, py: e.clientY, w: size.w, h: size.h, edge: "top" };
      } else if (pos) {
        e.currentTarget.setPointerCapture(e.pointerId);
        move.current = { px: e.clientX, py: e.clientY, x: pos.x, y: pos.y };
      }
    },
    onPointerMove: (e: React.PointerEvent<HTMLDivElement>) => {
      applyMove(e);
      applyResize(e);
    },
    onPointerUp: endGesture,
    onPointerCancel: endGesture,
  };

  const resizeHandlers = (edge: SizeGesture["edge"]) => ({
    onPointerDown: (e: React.PointerEvent<HTMLDivElement>) => {
      e.currentTarget.setPointerCapture(e.pointerId);
      resize.current = { px: e.clientX, py: e.clientY, w: size.w, h: size.h, edge };
    },
    onPointerMove: applyResize,
    onPointerUp: endGesture,
    onPointerCancel: endGesture,
  });

  const bar = (
    <div
      className={docked ? "console-win-bar docked" : "console-win-bar"}
      title={docked && !collapsed ? "Drag up/down to resize" : undefined}
      {...barHandlers}
    >
      <span className="console-win-title">Messages</span>
      <span className="console-win-count">{log.length}</span>
      <button className="txt-btn" title={docked ? "Float over the map" : "Dock to the side bar"}
        onClick={() => setDocked((d) => !d)}>
        {docked ? "float" : "dock"}
      </button>
      <button className="icon-btn" title={collapsed ? "Expand" : "Collapse"}
        onClick={() => setCollapsed((c) => !c)}>
        {collapsed ? "▸" : "▾"}
      </button>
    </div>
  );

  const body = (
    <div className="console console-win-body">
      {log.length === 0 && <div className="muted">No messages yet.</div>}
      {log.map((e, i) => (
        <div key={i} className={`log-line log-${e.level}`}>
          <span className="log-lvl">{e.level}</span>
          <span className="log-text">{e.text}</span>
        </div>
      ))}
    </div>
  );

  if (docked) {
    if (!dockEl) return null;
    return createPortal(
      <div className="console-dock-win" style={{ height: collapsed ? undefined : size.h }}>
        {!collapsed && (
          <div className="console-grip-top" title="Drag up/down to resize" {...resizeHandlers("top")} />
        )}
        {bar}
        {!collapsed && body}
      </div>,
      dockEl,
    );
  }

  return (
    <div
      ref={ref}
      className="console-win"
      style={{
        left: pos?.x ?? MARGIN,
        top: pos?.y ?? MARGIN,
        width: size.w,
        height: collapsed ? undefined : size.h,
        visibility: pos ? "visible" : "hidden",
      }}
    >
      {bar}
      {!collapsed && body}
      {!collapsed && <div className="console-grip-corner" {...resizeHandlers("corner")} />}
    </div>
  );
}
