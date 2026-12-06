import { useState, useEffect, useCallback, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { listen } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { disable, enable, isEnabled } from "@tauri-apps/plugin-autostart";
import { DEFAULT_HOTKEY, formatKey, metaName, modKey } from "./platform";
import "./App.css";

// Must match the Rust AppConfig struct
interface AppConfig {
  api_token: string | null;
  capture_hotkey: string | null;
  upload_url: string | null;
  upload_key: string | null;
}

interface HotkeyInfo {
  hotkey: string;
  error: string | null;
}

type HotkeyFeedback = { kind: "ok" | "error" | "info"; text: string } | null;


// Converts a pressed key into the format accepted by the global shortcut
function keyName(code: string): string | null {
  let m = /^Key([A-Z])$/.exec(code);
  if (m) return m[1];
  m = /^Digit(\d)$/.exec(code);
  if (m) return m[1];
  if (/^F([1-9]|1\d|2[0-4])$/.test(code)) return code;
  const allowed = ["PrintScreen", "Space", "Insert", "Delete", "Home", "End", "PageUp", "PageDown"];
  return allowed.includes(code) ? code : null;
}

// ---------- Small inline icons ----------

const Svg = ({ children, size = 18 }: { children: React.ReactNode; size?: number }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    {children}
  </svg>
);

const IconCapture = ({ size }: { size?: number }) => (
  <Svg size={size}>
    <path d="M4 8V6a2 2 0 012-2h2M16 4h2a2 2 0 012 2v2M20 16v2a2 2 0 01-2 2h-2M8 20H6a2 2 0 01-2-2v-2" />
    <circle cx="12" cy="12" r="3" />
  </Svg>
);
const IconMinus = () => (
  <Svg size={16}>
    <path d="M5 12h14" />
  </Svg>
);
const IconImage = () => (
  <Svg size={26}>
    <rect x="3" y="4" width="18" height="16" rx="2" />
    <circle cx="9" cy="10" r="1.5" />
    <path d="M21 16l-5-5-8 8" />
  </Svg>
);
const IconEye = ({ off }: { off: boolean }) => (
  <Svg size={16}>
    {off ? (
      <path d="M3 3l18 18M10.6 6.2A9.8 9.8 0 0112 6c5 0 9 6 9 6a15 15 0 01-3.2 3.7M6.4 7.7A15 15 0 003 12s4 6 9 6c1.4 0 2.700-.4 3.900-1M9.900 9.900a3 3 0 004.200 4.200" />
    ) : (
      <>
        <path d="M3 12s4-6 9-6 9 6 9 6-4 6-9 6-9-6-9-6z" />
        <circle cx="12" cy="12" r="3" />
      </>
    )}
  </Svg>
);
const IconCheck = () => (
  <Svg size={14}>
    <path d="M5 12l5 5L20 7" />
  </Svg>
);
const IconAlert = () => (
  <Svg size={14}>
    <circle cx="12" cy="12" r="9" />
    <path d="M12 8v5M12 16.500v.01" />
  </Svg>
);

const looksLikeError = (msg: string) =>
  /^(error|failed|please|use at least)|could not|not set|failed to/i.test(msg);

/** Tray window: capture button, plate reader and settings. The editor is its own window. */
function App() {
  const [activeTab, setActiveTab] = useState<"config" | "dragdrop">("dragdrop");
  const [apiToken, setApiToken] = useState<string>("");
  const [showKey, setShowKey] = useState(false);
  const [showToken, setShowToken] = useState(false);
  const [uploadUrl, setUploadUrl] = useState<string>("");
  const [uploadKey, setUploadKey] = useState<string>("");
  const [hotkey, setHotkey] = useState<string>(DEFAULT_HOTKEY); // field being edited
  const [appliedHotkey, setAppliedHotkey] = useState<string>(DEFAULT_HOTKEY); // active hotkey
  const [hotkeyFeedback, setHotkeyFeedback] = useState<HotkeyFeedback>(null);
  const [hotkeyBusy, setHotkeyBusy] = useState(false);
  const [launchAtLogin, setLaunchAtLogin] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string>("");
  const [apiResult, setApiResult] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [isDragging, setIsDragging] = useState(false);
  // Bumped on every reset; a plate request that finishes after a reset is ignored
  const cycleRef = useRef(0);

  // Sends an image (base64) to the plate recognition API and shows the result
  const readPlate = useCallback(
    async (base64Image: string) => {
      setApiResult(null);
      setStatusMessage("");

      if (!apiToken) {
        setStatusMessage("Please set the API token in the 'Settings' tab.");
        return;
      }

      const cycle = cycleRef.current;
      setIsLoading(true);
      try {
        const result: string = await invoke("upload_image_to_platerecognizer", {
          imageDataBase64: base64Image,
          apiToken: apiToken,
        });
        if (cycle !== cycleRef.current) return; // window was hidden meanwhile: start over
        setApiResult(JSON.stringify(JSON.parse(result), null, 2));
        setStatusMessage("Image processed successfully!");
      } catch (error) {
        if (cycle !== cycleRef.current) return;
        console.error("Upload error:", error);
        setStatusMessage(`Error processing image: ${error}`);
      } finally {
        if (cycle === cycleRef.current) setIsLoading(false);
      }
    },
    [apiToken],
  );

  // Reads an image file from disk (drag and drop or file dialog)
  const handleFileUpload = useCallback(
    async (filePath: string) => {
      if (!filePath) return;
      try {
        const base64Image: string = await invoke("read_file_as_base64", {
          path: filePath,
        });
        await readPlate(base64Image);
      } catch (error) {
        console.error("Failed to read file:", error);
        setStatusMessage(`Error reading image: ${error}`);
      }
    },
    [readPlate],
  );

  // Every time the user opens the window (tray icon) the plate reader starts clean.
  useEffect(() => {
    const unlisten = listen("main-opened", () => {
      cycleRef.current += 1; // also discards any request still in flight
      setApiResult(null);
      setIsLoading(false);
      setIsDragging(false);
      setStatusMessage("");
      setHotkeyFeedback(null);
      setShowKey(false);
      setShowToken(false);
      setActiveTab("dragdrop");
    });
    return () => {
      unlisten.then((fn) => fn());
    };
  }, []);

  // A capture started from the plate reader arrives here, as if the image had been dropped
  useEffect(() => {
    const unlisten = listen<string>("capture-for-plates", (event) => {
      setActiveTab("dragdrop");
      readPlate(event.payload);
    });
    return () => {
      unlisten.then((fn) => fn());
    };
  }, [readPlate]);

  // Native Tauri 2 drag and drop listener
  useEffect(() => {
    let unlisten: (() => void) | undefined;

    getCurrentWindow()
      .onDragDropEvent((event) => {
        if (event.payload.type === "drop") {
          if (event.payload.paths && event.payload.paths.length > 0) {
            handleFileUpload(event.payload.paths[0]);
          }
          setIsDragging(false);
        } else if (event.payload.type === "over") {
          setIsDragging(true);
        } else if (event.payload.type === "leave") {
          setIsDragging(false);
        }
      })
      .then((fn) => {
        unlisten = fn;
      })
      .catch((err) => console.error("Failed to setup listeners:", err));

    return () => {
      if (unlisten) unlisten();
    };
  }, [handleFileUpload]);

  // The launch-at-login state lives in the OS, so read it from there
  useEffect(() => {
    isEnabled()
      .then(setLaunchAtLogin)
      .catch((error) => console.error("Failed to read launch at login:", error));
  }, []);

  const toggleLaunchAtLogin = async (shouldLaunch: boolean) => {
    try {
      if (shouldLaunch) {
        await enable();
      } else {
        await disable();
      }
      setLaunchAtLogin(await isEnabled());
    } catch (error) {
      setStatusMessage(`Could not change launch at login: ${error}`);
    }
  };

  // Load the saved settings
  useEffect(() => {
    invoke<AppConfig>("get_app_config")
      .then((config) => {
        if (config.api_token) {
          setApiToken(config.api_token);
        }
        setUploadUrl(config.upload_url ?? "");
        setUploadKey(config.upload_key ?? "");
      })
      .catch((error) => {
        console.error("Failed to load config:", error);
        setStatusMessage("Error loading settings.");
      });
  }, []);

  // Active hotkey; if registering it failed at startup, warn the user
  useEffect(() => {
    invoke<HotkeyInfo>("get_hotkey_info")
      .then((info) => {
        setHotkey(info.hotkey);
        setAppliedHotkey(info.hotkey);
        if (info.error) {
          setHotkeyFeedback({ kind: "error", text: info.error });
          setActiveTab("config");
        }
      })
      .catch((error) => console.error("Failed to load hotkey:", error));
  }, []);

  const applyHotkey = async () => {
    setHotkeyBusy(true);
    try {
      await invoke("set_capture_hotkey", { hotkey });
      setAppliedHotkey(hotkey);
      setHotkeyFeedback({ kind: "ok", text: `Hotkey ${hotkey} applied.` });
    } catch (error) {
      setHotkeyFeedback({
        kind: "error",
        text: `${error}. The hotkey ${appliedHotkey} is still active.`,
      });
    } finally {
      setHotkeyBusy(false);
    }
  };

  // Registers the hotkey for real and waits for the user to press it
  const testHotkey = async () => {
    setHotkeyBusy(true);
    setHotkeyFeedback(null);
    let unlisten: (() => void) | undefined;
    try {
      await invoke("begin_hotkey_test", { hotkey });
      setHotkeyFeedback({
        kind: "info",
        text: `Registered. Press ${hotkey} now (8 seconds)...`,
      });
      const pressed = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), 8000);
        listen("hotkey-test-pressed", () => {
          clearTimeout(timer);
          resolve(true);
        }).then((fn) => {
          unlisten = fn;
        });
      });
      setHotkeyFeedback(
        pressed
          ? { kind: "ok", text: "It works! The hotkey is free and responding." }
          : {
              kind: "error",
              text: "Hotkey press not detected. Another program may be intercepting this combination.",
            },
      );
    } catch (error) {
      setHotkeyFeedback({ kind: "error", text: `${error}` });
    } finally {
      unlisten?.();
      await invoke("end_hotkey_test").catch(() => {});
      setHotkeyBusy(false);
    }
  };

  // target: "editor" opens the screenshot editor, "plates" sends the capture to the plate reader
  const startCapture = (target: "editor" | "plates" = "editor") => {
    invoke("start_capture_cmd", { target }).catch((error) =>
      setStatusMessage(`Capture failed: ${error}`),
    );
  };

  const recordHotkey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    e.preventDefault();
    const key = keyName(e.code);
    if (!key) return;
    const mods = [
      e.ctrlKey && "Ctrl",
      e.altKey && "Alt",
      e.shiftKey && "Shift",
      e.metaKey && metaName,
    ].filter(Boolean) as string[];
    const isSpecial = key === "PrintScreen" || /^F\d+$/.test(key);
    if (mods.length === 0 && !isSpecial) {
      setStatusMessage(`Use at least one modifier (${modKey}, Alt, Shift).`);
      return;
    }
    setHotkey([...mods, key].join("+"));
  };

  // Clear status messages after 3 seconds
  useEffect(() => {
    if (statusMessage) {
      const timer = setTimeout(() => {
        setStatusMessage("");
      }, 3000);
      return () => clearTimeout(timer);
    }
  }, [statusMessage]);

  const openFileDialog = async () => {
    try {
      const selected = await open({
        multiple: false,
        filters: [
          {
            name: "Image",
            extensions: ["png", "jpg", "jpeg", "bmp", "webp"],
          },
        ],
      });
      if (selected && typeof selected === "string") {
        handleFileUpload(selected);
      }
    } catch (error) {
      console.error("Failed to open file dialog:", error);
      setStatusMessage("Error opening the file dialog.");
    }
  };

  const handleSaveConfig = async () => {
    try {
      await invoke("set_app_config", {
        newConfig: {
          api_token: apiToken,
          capture_hotkey: appliedHotkey,
          upload_url: uploadUrl.trim(),
          upload_key: uploadKey.trim(),
        },
      });
      setStatusMessage("Settings saved!");
    } catch (error) {
      setStatusMessage(`Error saving settings: ${error}`);
    }
  };

  const copyToClipboard = () => {
    if (apiResult) {
      navigator.clipboard
        .writeText(apiResult)
        .then(() => setStatusMessage("JSON copied to the clipboard!"))
        .catch(() => setStatusMessage("Failed to copy JSON."));
    }
  };

  const hotkeyParts = appliedHotkey.split("+");

  return (
    <div className="container app-shell">
      {statusMessage && (
        <div className={`toast ${looksLikeError(statusMessage) ? "toast-error" : "toast-ok"}`}>
          <span className="toast-dot" />
          {statusMessage}
        </div>
      )}

      <header className="titlebar" data-tauri-drag-region>
        <div className="brand">
          <span className="brand-mark">
            <IconCapture size={15} />
          </span>
          <span className="brand-name">Platerec Support</span>
        </div>
        <button
          className="win-btn"
          title="Hide to tray"
          aria-label="Hide to tray"
          onClick={() => invoke("hide_main_window")}
        >
          <IconMinus />
        </button>
      </header>

      <main className="content">
        <section className="hero">
          <button className="btn btn-primary btn-lg" onClick={() => startCapture("editor")}>
            <IconCapture />
            <span>Capture screen</span>
            <span className="keys">
              {hotkeyParts.map((k) => (
                <kbd key={k}>{formatKey(k)}</kbd>
              ))}
            </span>
          </button>
          <p className="hint">Drag to select an area, or click to capture a whole monitor.</p>
        </section>

        <nav className="segmented" role="tablist">
          <button
            role="tab"
            aria-selected={activeTab === "dragdrop"}
            className={activeTab === "dragdrop" ? "active" : ""}
            onClick={() => setActiveTab("dragdrop")}
          >
            Plate reader
          </button>
          <button
            role="tab"
            aria-selected={activeTab === "config"}
            className={activeTab === "config" ? "active" : ""}
            onClick={() => setActiveTab("config")}
          >
            Settings
          </button>
        </nav>

        {activeTab === "dragdrop" && (
          <section className="panel">
            {isLoading ? (
              <div className="dropzone busy">
                <span className="spinner" />
                <p>Processing image...</p>
              </div>
            ) : apiResult ? (
              (() => {
                try {
                  const data = JSON.parse(apiResult);
                  const result = data.results?.[0];

                  if (!result) {
                    return (
                      <div className="result-card">
                        <p className="empty-result">No plate detected</p>
                        <button className="btn btn-secondary" onClick={() => setApiResult(null)}>
                          Try another image
                        </button>
                      </div>
                    );
                  }

                  const confidence = Math.round(result.score * 100);
                  return (
                    <div className="result-card">
                      <div className="plate">
                        <span className="plate-band">{result.region?.code?.toUpperCase() ?? "—"}</span>
                        <span className="plate-number">{result.plate.toUpperCase()}</span>
                      </div>

                      <div className="confidence">
                        <div className="confidence-head">
                          <span>Confidence</span>
                          <strong>{confidence}%</strong>
                        </div>
                        <div className="bar">
                          <span style={{ width: `${confidence}%` }} />
                        </div>
                      </div>

                      {result.model_make?.[0] && (
                        <dl className="details">
                          <div>
                            <dt>Vehicle</dt>
                            <dd>
                              {result.model_make[0].make} {result.model_make[0].model}
                            </dd>
                          </div>
                        </dl>
                      )}

                      <div className="row">
                        <button className="btn btn-secondary" onClick={copyToClipboard}>
                          Copy JSON
                        </button>
                        <button className="btn btn-secondary" onClick={() => startCapture("plates")}>
                          <IconCapture size={15} />
                          Capture
                        </button>
                        <button
                          className="btn btn-ghost"
                          onClick={() => {
                            setApiResult(null);
                            setStatusMessage("");
                          }}
                        >
                          New image
                        </button>
                      </div>
                    </div>
                  );
                } catch (error) {
                  return <p className="empty-result">Error processing the result</p>;
                }
              })()
            ) : (
              <div
                className={`dropzone ${isDragging ? "dragging" : ""}`}
                onClick={openFileDialog}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => e.key === "Enter" && openFileDialog()}
              >
                <IconImage />
                <p className="dz-title">
                  {isDragging ? "Drop the image here" : "Drop a vehicle image"}
                </p>
                <p className="dz-sub">or click to browse &middot; PNG, JPG, WEBP, BMP</p>
              </div>
            )}

            {!isLoading && !apiResult && (
              <div className="or-capture">
                <span>or</span>
                <button className="btn btn-secondary btn-block" onClick={() => startCapture("plates")}>
                  <IconCapture size={16} />
                  Capture from screen
                </button>
                <p className="hint">The selected area is read automatically.</p>
              </div>
            )}
          </section>
        )}

        {activeTab === "config" && (
          <section className="panel settings">
            <div className="card">
              <h3>Startup</h3>
              <label className="check-row">
                <input
                  type="checkbox"
                  checked={launchAtLogin}
                  onChange={(e) => toggleLaunchAtLogin(e.currentTarget.checked)}
                />
                <span>Start with the system (tray only)</span>
              </label>
            </div>

            <div className="card">
              <h3>Capture hotkey</h3>
              <p className="card-sub">Works from anywhere, even when the app is hidden.</p>
              <input
                id="hotkey"
                className="input hotkey-input"
                type="text"
                readOnly
                value={hotkey}
                onKeyDown={recordHotkey}
                aria-label="Capture hotkey: click and press the keys"
                placeholder="Click and press the keys"
              />
              <div className="row">
                <button className="btn btn-secondary" onClick={testHotkey} disabled={hotkeyBusy}>
                  Test
                </button>
                <button
                  className="btn btn-primary"
                  onClick={applyHotkey}
                  disabled={hotkeyBusy || hotkey === appliedHotkey}
                >
                  Apply
                </button>
              </div>
              {hotkeyFeedback && (
                <p className={`feedback ${hotkeyFeedback.kind}`}>
                  {hotkeyFeedback.kind === "ok" && <IconCheck />}
                  {hotkeyFeedback.kind === "error" && <IconAlert />}
                  <span>{hotkeyFeedback.text}</span>
                </p>
              )}
            </div>

            <div className="card">
              <h3>Screenshot upload</h3>
              <p className="card-sub">Where the editor's Upload button sends images.</p>
              <label className="field-label" htmlFor="upload-url">
                Server URL
              </label>
              <input
                id="upload-url"
                className="input"
                type="text"
                value={uploadUrl}
                onChange={(e) => setUploadUrl(e.currentTarget.value)}
                placeholder="https://img.example.com"
              />
              <label className="field-label" htmlFor="upload-key">
                Upload key
              </label>
              <div className="input-wrap">
                <input
                  id="upload-key"
                  className="input"
                  type={showKey ? "text" : "password"}
                  value={uploadKey}
                  onChange={(e) => setUploadKey(e.currentTarget.value)}
                  placeholder="Shared team key"
                />
                <button
                  className="eye"
                  type="button"
                  title={showKey ? "Hide" : "Show"}
                  onClick={() => setShowKey((v) => !v)}
                >
                  <IconEye off={showKey} />
                </button>
              </div>
            </div>

            <div className="card">
              <h3>Snapshot Cloud</h3>
              <p className="card-sub">API token used by the plate reader tab.</p>
              <label className="field-label" htmlFor="api-token">
                API token
              </label>
              <div className="input-wrap">
                <input
                  id="api-token"
                  className="input"
                  type={showToken ? "text" : "password"}
                  value={apiToken}
                  onChange={(e) => setApiToken(e.currentTarget.value)}
                  placeholder="Your API token"
                />
                <button
                  className="eye"
                  type="button"
                  title={showToken ? "Hide" : "Show"}
                  onClick={() => setShowToken((v) => !v)}
                >
                  <IconEye off={showToken} />
                </button>
              </div>
            </div>
          </section>
        )}
      </main>

      {activeTab === "config" && (
        <footer className="footer">
          <button className="btn btn-primary btn-block" onClick={handleSaveConfig}>
            Save settings
          </button>
        </footer>
      )}
    </div>
  );
}

export default App;
