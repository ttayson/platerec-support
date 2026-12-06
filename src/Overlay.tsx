import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import "./Overlay.css";

interface Preview {
  data_url: string;
  width: number;
  height: number;
}

interface Point {
  x: number;
  y: number;
}

/** Selection screen: shows the frozen monitor and lets the user drag an area. */
export default function Overlay({ index }: { index: number }) {
  const [preview, setPreview] = useState<Preview | null>(null);
  const [from, setFrom] = useState<Point | null>(null);
  const [to, setTo] = useState<Point | null>(null);
  const finished = useRef(false);
  const dpr = window.devicePixelRatio || 1;

  useEffect(() => {
    invoke<Preview>("get_capture_preview", { index })
      .then(setPreview)
      .catch(() => invoke("cancel_capture"));
  }, [index]);

  const cancel = () => {
    if (finished.current) return;
    finished.current = true;
    invoke("cancel_capture");
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") cancel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Frozen image size in CSS pixels. Using it (instead of the window size) keeps the selection
  // aligned with the pixels even if the window is slightly off from the monitor size.
  const cssW = preview ? preview.width / dpr : window.innerWidth;
  const cssH = preview ? preview.height / dpr : window.innerHeight;

  const finish = (fx: number, fy: number, fw: number, fh: number) => {
    if (finished.current) return;
    finished.current = true;
    invoke("finish_capture", { index, fx, fy, fw, fh });
  };

  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    setFrom({ x: e.clientX, y: e.clientY });
    setTo({ x: e.clientX, y: e.clientY });
  };

  const onPointerMove = (e: React.PointerEvent) => {
    if (from) setTo({ x: e.clientX, y: e.clientY });
  };

  const onPointerUp = (e: React.PointerEvent) => {
    if (!from) return;
    const w = Math.abs(e.clientX - from.x);
    const h = Math.abs(e.clientY - from.y);
    if (w < 6 || h < 6) {
      // a plain click captures the whole monitor
      finish(0, 0, 0, 0);
      return;
    }
    finish(
      Math.min(from.x, e.clientX) / cssW,
      Math.min(from.y, e.clientY) / cssH,
      w / cssW,
      h / cssH,
    );
  };

  const rect =
    from && to
      ? {
          left: Math.min(from.x, to.x),
          top: Math.min(from.y, to.y),
          width: Math.abs(to.x - from.x),
          height: Math.abs(to.y - from.y),
        }
      : null;

  return (
    <div
      className="overlay"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onContextMenu={(e) => {
        e.preventDefault();
        cancel();
      }}
    >
      {preview && (
        <img
          src={preview.data_url}
          draggable={false}
          alt=""
          style={{ width: cssW, height: cssH }}
          onLoad={() => invoke("overlay_ready", { index })}
        />
      )}

      {!rect && <div className="dim" />}

      {rect && (
        <div className="selection" style={rect}>
          {preview && (
            <span className="size-label">
              {Math.round((rect.width / cssW) * preview.width)} ×{" "}
              {Math.round((rect.height / cssH) * preview.height)}
            </span>
          )}
        </div>
      )}

      {!rect && (
        <div className="hint">
          Drag to select an area · Click to capture the whole monitor · Esc or right-click to cancel
        </div>
      )}
    </div>
  );
}
