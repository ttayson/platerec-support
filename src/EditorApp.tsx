import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import Editor, { type IncomingImage } from "./Editor";
import { DEFAULT_HOTKEY } from "./platform";
import "./App.css";

interface HotkeyInfo {
  hotkey: string;
  error: string | null;
}

/** Content of the standalone editor window (opened after every capture). */
export default function EditorApp() {
  const [incoming, setIncoming] = useState<IncomingImage | null>(null);
  const [hotkey, setHotkey] = useState(DEFAULT_HOTKEY);
  const [status, setStatus] = useState("");

  useEffect(() => {
    // Window just created: pick up the image that opened it
    invoke<string | null>("take_pending_image").then((src) => {
      if (src) setIncoming({ src, id: Date.now() });
    });
    // Window already open: later captures arrive as events
    const unlisten = listen<string>("editor-image", (event) =>
      setIncoming({ src: event.payload, id: Date.now() }),
    );
    invoke<HotkeyInfo>("get_hotkey_info").then((info) => setHotkey(info.hotkey));
    return () => {
      unlisten.then((fn) => fn());
    };
  }, []);

  useEffect(() => {
    if (!status) return;
    const timer = setTimeout(() => setStatus(""), 3000);
    return () => clearTimeout(timer);
  }, [status]);

  const startCapture = () => {
    invoke("start_capture_cmd").catch((error) => setStatus(`Capture failed: ${error}`));
  };

  return (
    <div className="container">
      {status && <div className="toast">{status}</div>}
      <Editor
        incoming={incoming}
        hotkey={hotkey}
        onCapture={startCapture}
        onStatus={setStatus}
      />
    </div>
  );
}
