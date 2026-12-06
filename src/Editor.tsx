import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import { formatKey, modKey, pathSeparator } from "./platform";
import "./Editor.css";

type Tool = "arrow" | "rect" | "ellipse" | "text" | "blur";

type Shape =
  | {
      type: Exclude<Tool, "text">;
      x1: number;
      y1: number;
      x2: number;
      y2: number;
      color: string;
      thickness: number;
    }
  | { type: "text"; x: number; y: number; text: string; color: string; thickness: number };

type TextShape = Extract<Shape, { type: "text" }>;

export interface IncomingImage {
  src: string;
  id: number;
}

interface Props {
  incoming: IncomingImage | null;
  hotkey: string;
  onCapture: () => void;
  onStatus: (message: string) => void;
}

const COLORS = ["#ef4444", "#f59e0b", "#22c55e", "#3b82f6", "#ffffff", "#111827"];

// Preferences survive closing the editor window (stored in the webview's localStorage)
const PREFS_KEY = "editor.prefs";
const LAST_DIR_KEY = "editor.lastDir";

interface Prefs {
  tool: Tool;
  color: string;
  thickness: number;
}

function loadPrefs(): Prefs {
  const fallback: Prefs = { tool: "arrow", color: COLORS[0], thickness: DEFAULT_THICKNESS };
  try {
    const saved = JSON.parse(localStorage.getItem(PREFS_KEY) ?? "null");
    if (!saved) return fallback;
    return {
      tool: ["arrow", "rect", "ellipse", "text", "blur"].includes(saved.tool) ? saved.tool : fallback.tool,
      color: COLORS.includes(saved.color) ? saved.color : fallback.color,
      thickness:
        typeof saved.thickness === "number" && saved.thickness >= 1 && saved.thickness <= 12
          ? saved.thickness
          : fallback.thickness,
    };
  } catch {
    return fallback;
  }
}

const timestampName = () => {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `screenshot-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.png`;
};

const MIN_THICKNESS = 1;
const MAX_THICKNESS = 12;
const DEFAULT_THICKNESS = 4; // same weight the arrow always had

// Text height follows the same slider as the strokes
const textPixelSize = (thickness: number, unit: number) => unit * (5 + thickness * 3.75);
const fontFor = (size: number) => `bold ${size}px "Segoe UI", sans-serif`;

/** Bounding box of a text annotation (used to grab and move it). */
function textBounds(ctx: CanvasRenderingContext2D, s: TextShape, unit: number) {
  const size = textPixelSize(s.thickness, unit);
  ctx.save();
  ctx.font = fontFor(size);
  const w = ctx.measureText(s.text).width;
  ctx.restore();
  return { x: s.x, y: s.y, w, h: size * 1.2 };
}

// ---------- Drawing ----------

function drawShape(
  ctx: CanvasRenderingContext2D,
  canvas: HTMLCanvasElement,
  s: Shape,
  unit: number,
) {
  ctx.save();
  ctx.strokeStyle = s.color;
  ctx.fillStyle = s.color;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  const lineWidth = unit * s.thickness;
  ctx.lineWidth = lineWidth;

  if (s.type === "text") {
    const size = textPixelSize(s.thickness, unit);
    ctx.font = fontFor(size);
    ctx.textBaseline = "top";
    ctx.lineWidth = size / 6;
    ctx.strokeStyle = s.color === "#111827" ? "rgba(255,255,255,.85)" : "rgba(0,0,0,.65)";
    ctx.strokeText(s.text, s.x, s.y);
    ctx.fillText(s.text, s.x, s.y);
    ctx.restore();
    return;
  }

  const x = Math.min(s.x1, s.x2);
  const y = Math.min(s.y1, s.y2);
  const w = Math.abs(s.x2 - s.x1);
  const h = Math.abs(s.y2 - s.y1);

  if (s.type === "rect") {
    ctx.strokeRect(x, y, w, h);
  } else if (s.type === "ellipse") {
    ctx.beginPath();
    ctx.ellipse(x + w / 2, y + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2);
    ctx.stroke();
  } else if (s.type === "blur") {
    ctx.beginPath();
    ctx.rect(x, y, w, h);
    ctx.clip();
    ctx.filter = `blur(${Math.max(6, canvas.width / 110)}px)`;
    ctx.drawImage(canvas, 0, 0);
  } else if (s.type === "arrow") {
    const angle = Math.atan2(s.y2 - s.y1, s.x2 - s.x1);
    const head = lineWidth * 4;
    // the line stops at the base of the head so it does not poke through the triangle
    const bx = s.x2 - Math.cos(angle) * head * 0.8;
    const by = s.y2 - Math.sin(angle) * head * 0.8;
    ctx.beginPath();
    ctx.moveTo(s.x1, s.y1);
    ctx.lineTo(bx, by);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(s.x2, s.y2);
    ctx.lineTo(
      s.x2 - head * Math.cos(angle - Math.PI / 7),
      s.y2 - head * Math.sin(angle - Math.PI / 7),
    );
    ctx.lineTo(
      s.x2 - head * Math.cos(angle + Math.PI / 7),
      s.y2 - head * Math.sin(angle + Math.PI / 7),
    );
    ctx.closePath();
    ctx.fill();
  }
  ctx.restore();
}

// ---------- Icons ----------

const Icon = ({ d, children }: { d?: string; children?: React.ReactNode }) => (
  <svg
    width="18"
    height="18"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
  >
    {d && <path d={d} />}
    {children}
  </svg>
);

const TOOLS: { id: Tool; label: string; icon: React.ReactNode }[] = [
  { id: "arrow", label: "Arrow", icon: <Icon d="M5 19L19 5M19 5H9M19 5v10" /> },
  {
    id: "rect",
    label: "Rectangle",
    icon: (
      <Icon>
        <rect x="4" y="5" width="16" height="14" rx="1" />
      </Icon>
    ),
  },
  {
    id: "ellipse",
    label: "Circle",
    icon: (
      <Icon>
        <ellipse cx="12" cy="12" rx="9" ry="7" />
      </Icon>
    ),
  },
  { id: "text", label: "Text", icon: <Icon d="M5 6h14M12 6v13M9 19h6" /> },
  {
    id: "blur",
    label: "Blur",
    icon: (
      <Icon>
        <rect x="4" y="4" width="16" height="16" rx="2" strokeDasharray="3 3" />
        <circle cx="9" cy="9" r="1" />
        <circle cx="15" cy="9" r="1" />
        <circle cx="9" cy="15" r="1" />
        <circle cx="15" cy="15" r="1" />
      </Icon>
    ),
  },
];

// ---------- Component ----------

export default function Editor({ incoming, hotkey, onCapture, onStatus }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const textRef = useRef<HTMLInputElement>(null);
  const start = useRef<{ x: number; y: number } | null>(null);
  const textBoxRef = useRef<{ x: number; y: number } | null>(null);

  const [image, setImage] = useState<HTMLImageElement | null>(null);
  const [shapes, setShapes] = useState<Shape[]>([]);
  const shapesRef = useRef<Shape[]>([]); // always mirrors `shapes` (read inside event handlers)
  const historyRef = useRef<Shape[][]>([]); // snapshots for undo
  const dragRef = useRef<{
    index: number;
    dx: number;
    dy: number;
    sx: number;
    sy: number;
    moved: boolean;
  } | null>(null);
  const [canUndo, setCanUndo] = useState(false);
  const [overText, setOverText] = useState(false);
  const [draft, setDraft] = useState<Shape | null>(null);
  const [initialPrefs] = useState(loadPrefs);
  const [tool, setTool] = useState<Tool>(initialPrefs.tool);
  const [color, setColor] = useState(initialPrefs.color);
  const [uploading, setUploading] = useState(false);
  const [link, setLink] = useState<string | null>(null);
  const [thickness, setThickness] = useState(initialPrefs.thickness);
  const [scale, setScale] = useState(1);
  // Device pixel ratio of the monitor the window is on (1.25 at 125% Windows scaling)
  const [dpr, setDpr] = useState(window.devicePixelRatio || 1);

  // Keep dpr in sync when the window is dragged to a monitor with a different scale
  useEffect(() => {
    const mq = window.matchMedia(`(resolution: ${dpr}dppx)`);
    const onChange = () => setDpr(window.devicePixelRatio || 1);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [dpr]);
  const [textBox, setTextBox] = useState<{ x: number; y: number } | null>(null);

  // Replaces the annotations without touching the undo history
  const setShapesNow = useCallback((next: Shape[]) => {
    shapesRef.current = next;
    setShapes(next);
  }, []);

  // Replaces the annotations and records the previous state so it can be undone
  const update = useCallback(
    (next: Shape[]) => {
      historyRef.current.push(shapesRef.current);
      setShapesNow(next);
      setCanUndo(true);
    },
    [setShapesNow],
  );

  const undo = useCallback(() => {
    const previous = historyRef.current.pop();
    if (previous) setShapesNow(previous);
    setCanUndo(historyRef.current.length > 0);
  }, [setShapesNow]);

  const loadSrc = useCallback((src: string) => {
    const img = new Image();
    img.onload = () => {
      historyRef.current = [];
      setLink(null);
      setCanUndo(false);
      setShapesNow([]);
      setDraft(null);
      textBoxRef.current = null;
      setTextBox(null);
      setImage(img);
    };
    img.onerror = () => onStatus("Could not load the image.");
    img.src = src;
  }, [onStatus, setShapesNow]);

  useEffect(() => {
    localStorage.setItem(PREFS_KEY, JSON.stringify({ tool, color, thickness }));
  }, [tool, color, thickness]);

  // Image delivered from outside (new capture)
  useEffect(() => {
    if (incoming) loadSrc(incoming.src);
  }, [incoming, loadSrc]);

  // Paste an image with Ctrl+V (Cmd+V on macOS)
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const item = Array.from(e.clipboardData?.items ?? []).find((i) =>
        i.type.startsWith("image/"),
      );
      const file = item?.getAsFile();
      if (!file) return;
      e.preventDefault();
      const reader = new FileReader();
      reader.onload = () => loadSrc(String(reader.result));
      reader.readAsDataURL(file);
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [loadSrc]);

  // Ctrl+Z
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
        if (document.activeElement instanceof HTMLInputElement) return;
        e.preventDefault();
        undo();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [undo]);

  // Fit the image to the available space
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const fit = () => {
      if (!image || stage.clientWidth === 0) return;
      const pad = 32;
      // Never enlarge past 1:1 *physical* pixels. At 125% scaling one CSS pixel is 1.25
      // physical pixels, so the cap is 1/dpr; otherwise the capture looks zoomed in.
      setScale(
        Math.min(
          (stage.clientWidth - pad) / image.naturalWidth,
          (stage.clientHeight - pad) / image.naturalHeight,
          1 / dpr,
        ),
      );
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(stage);
    return () => ro.disconnect();
  }, [image, dpr]);

  // Redraw everything
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !image) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(image, 0, 0);
    const unit = Math.max(1, canvas.width / 500);
    const all = draft ? [...shapes, draft] : shapes;
    all.forEach((s) => drawShape(ctx, canvas, s, unit));
  }, [image, shapes, draft]);

  useEffect(() => {
    if (textBox) textRef.current?.focus();
  }, [textBox]);

  // ---------- Text ----------

  const commitText = (cancel = false) => {
    const box = textBoxRef.current;
    if (!box) return;
    textBoxRef.current = null;
    const value = textRef.current?.value.trim() ?? "";
    setTextBox(null);
    if (!cancel && value) {
      update([
        ...shapesRef.current,
        { type: "text", x: box.x, y: box.y, text: value, color, thickness },
      ]);
    }
  };

  // ---------- Pointer ----------

  const toCanvas = (e: React.PointerEvent) => {
    const canvas = canvasRef.current!;
    const r = canvas.getBoundingClientRect();
    return {
      x: ((e.clientX - r.left) * canvas.width) / r.width,
      y: ((e.clientY - r.top) * canvas.height) / r.height,
    };
  };

  // Index of the topmost text annotation under the point, or -1
  const hitText = (p: { x: number; y: number }) => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return -1;
    const unit = Math.max(1, canvas.width / 500);
    const list = shapesRef.current;
    for (let i = list.length - 1; i >= 0; i--) {
      const s = list[i];
      if (s.type !== "text") continue;
      const b = textBounds(ctx, s, unit);
      const pad = unit * 3;
      if (p.x >= b.x - pad && p.x <= b.x + b.w + pad && p.y >= b.y - pad && p.y <= b.y + b.h + pad) {
        return i;
      }
    }
    return -1;
  };

  const onPointerDown = (e: React.PointerEvent) => {
    commitText();
    e.currentTarget.setPointerCapture(e.pointerId);
    const p = toCanvas(e);

    // Grabbing an existing text starts moving it, whatever tool is active
    const index = hitText(p);
    if (index >= 0) {
      const t = shapesRef.current[index] as TextShape;
      dragRef.current = { index, dx: p.x - t.x, dy: p.y - t.y, sx: p.x, sy: p.y, moved: false };
      return;
    }
    start.current = p;
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const p = toCanvas(e);

    const drag = dragRef.current;
    if (drag) {
      if (!drag.moved) {
        if (Math.hypot(p.x - drag.sx, p.y - drag.sy) < 3) return;
        drag.moved = true;
        historyRef.current.push(shapesRef.current); // one undo step per move
        setCanUndo(true);
      }
      setShapesNow(
        shapesRef.current.map((s, i) =>
          i === drag.index && s.type === "text" ? { ...s, x: p.x - drag.dx, y: p.y - drag.dy } : s,
        ),
      );
      return;
    }

    if (!start.current) {
      const over = hitText(p) >= 0;
      if (over !== overText) setOverText(over);
      return;
    }
    if (tool === "text") return;
    setDraft({
      type: tool,
      x1: start.current.x,
      y1: start.current.y,
      x2: p.x,
      y2: p.y,
      color,
      thickness,
    });
  };

  const onPointerUp = (e: React.PointerEvent) => {
    if (dragRef.current) {
      dragRef.current = null;
      return;
    }
    const origin = start.current;
    start.current = null;
    if (!origin) return;
    const p = toCanvas(e);
    if (tool === "text") {
      textBoxRef.current = p;
      setTextBox(p);
      return;
    }
    setDraft(null);
    if (Math.hypot(p.x - origin.x, p.y - origin.y) < 4) return;
    update([
      ...shapesRef.current,
      { type: tool, x1: origin.x, y1: origin.y, x2: p.x, y2: p.y, color, thickness },
    ]);
  };

  // ---------- Actions ----------

  const copyImage = async () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    try {
      const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, "image/png"));
      if (!blob) throw new Error("failed to generate PNG");
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      onStatus("Image copied!");
    } catch (error) {
      onStatus(`Copy failed: ${error}`);
    }
  };

  const saveImage = async () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    try {
      const lastDir = localStorage.getItem(LAST_DIR_KEY);
      const name = timestampName();
      const path = await save({
        defaultPath: lastDir ? `${lastDir}${pathSeparator(lastDir)}${name}` : name,
        filters: [{ name: "PNG", extensions: ["png"] }],
      });
      if (!path) return;
      const cut = Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/"));
      if (cut > 0) localStorage.setItem(LAST_DIR_KEY, path.slice(0, cut));
      const dataBase64 = canvas.toDataURL("image/png").split(",")[1];
      await invoke("save_file_base64", { path, dataBase64 });
      onStatus("Image saved!");
    } catch (error) {
      onStatus(`Save failed: ${error}`);
    }
  };

  const uploadImage = async () => {
    const canvas = canvasRef.current;
    if (!canvas || uploading) return;
    setUploading(true);
    try {
      const pngBase64 = canvas.toDataURL("image/png").split(",")[1];
      const url = await invoke<string>("upload_screenshot", { pngBase64 });
      setLink(url);
      await navigator.clipboard.writeText(url);
      onStatus("Link copied to the clipboard!");
    } catch (error) {
      onStatus(`${error}`);
    } finally {
      setUploading(false);
    }
  };

  const copyLink = () => {
    if (!link) return;
    navigator.clipboard
      .writeText(link)
      .then(() => onStatus("Link copied to the clipboard!"))
      .catch((error) => onStatus(`Copy failed: ${error}`));
  };

  const textSize = image
    ? textPixelSize(thickness, Math.max(1, image.naturalWidth / 500)) * scale
    : 16;

  return (
    <div className="editor">
      <div className="editor-toolbar">
        <div className="group">
          {TOOLS.map((t) => (
            <button
              key={t.id}
              className={`icon-btn ${tool === t.id ? "on" : ""}`}
              title={t.label}
              onClick={() => setTool(t.id)}
              disabled={!image}
            >
              {t.icon}
            </button>
          ))}
        </div>

        <div className="group">
          {COLORS.map((c) => (
            <button
              key={c}
              className={`swatch ${color === c ? "on" : ""}`}
              style={{ background: c }}
              title={c}
              onClick={() => setColor(c)}
            />
          ))}
        </div>

        <div className="group thickness">
          <span className="dot-slot">
            <span
              className="dot-preview"
              style={{ width: 3 + thickness * 1.5, height: 3 + thickness * 1.5, background: color }}
            />
          </span>
          <input
            type="range"
            min={MIN_THICKNESS}
            max={MAX_THICKNESS}
            step={0.5}
            value={thickness}
            title={`Thickness: ${thickness}`}
            onChange={(e) => setThickness(Number(e.target.value))}
          />
        </div>

        <div className="group">
          <button className="icon-btn" title={`Undo (${modKey}+Z)`} disabled={!canUndo} onClick={undo}>
            <Icon d="M9 14L4 9l5-5M4 9h10a6 6 0 010 12h-3" />
          </button>
          <button
            className="icon-btn"
            title="Clear annotations"
            disabled={shapes.length === 0}
            onClick={() => update([])}
          >
            <Icon d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13" />
          </button>
        </div>

        <div className="spacer" />

        <button className="text-btn" onClick={onCapture}>New capture</button>
        <button className="text-btn" onClick={copyImage} disabled={!image}>Copy</button>
        {link && (
          <button className="link-chip" onClick={copyLink} title="Click to copy the link again">
            {link.replace(/^https?:\/\//, "")}
          </button>
        )}
        <button className="text-btn" onClick={saveImage} disabled={!image}>Save</button>
        <button className="text-btn primary" onClick={uploadImage} disabled={!image || uploading}>
          {uploading ? "Uploading..." : "Upload"}
        </button>
      </div>

      <div className="editor-stage" ref={stageRef}>
        {image ? (
          <div className="canvas-wrap" style={{ width: image.naturalWidth * scale, height: image.naturalHeight * scale }}>
            <canvas
              ref={canvasRef}
              width={image.naturalWidth}
              height={image.naturalHeight}
              style={{
                width: "100%",
                height: "100%",
                cursor: overText ? "move" : tool === "text" ? "text" : "crosshair",
              }}
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerUp}
            />
            {textBox && (
              <input
                ref={textRef}
                className="text-input"
                style={{
                  left: textBox.x * scale,
                  top: textBox.y * scale,
                  fontSize: textSize,
                  color,
                }}
                placeholder="Type and press Enter"
                onKeyDown={(e) => {
                  if (e.key === "Enter") commitText();
                  if (e.key === "Escape") commitText(true);
                }}
                onBlur={() => commitText()}
              />
            )}
          </div>
        ) : (
          <div className="editor-empty">
            <p>
              Press <kbd>{hotkey.split("+").map(formatKey).join("+")}</kbd> anywhere to capture the screen
            </p>
            <button className="text-btn primary" onClick={onCapture}>Capture now</button>
          </div>
        )}
      </div>
    </div>
  );
}
