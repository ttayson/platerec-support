import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import EditorApp from "./EditorApp";
import Overlay from "./Overlay";

// The same page serves every window; the query string picks what to render:
//   ?overlay=N  capture selection window for monitor N
//   ?editor=1   screenshot editor window
//   (nothing)   tray window (settings + plate reader)
const params = new URLSearchParams(window.location.search);
const overlay = params.get("overlay");

function Root() {
  if (overlay !== null) return <Overlay index={Number(overlay)} />;
  if (params.has("editor")) return <EditorApp />;
  return <App />;
}

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <Root />
  </React.StrictMode>,
);
