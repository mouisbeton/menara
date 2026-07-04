import { useEffect, useState } from "react";
import HudBar from "./components/HudBar";
import MapView from "./components/MapView";
import MissionPanel from "./components/MissionPanel";
import FlyPanel from "./components/FlyPanel";
import ServerPanel from "./components/ServerPanel";
import CameraSettings from "./components/CameraSettings";
import { api, WsClient } from "./api/client";
import { useStore } from "./state/store";

// Few tabs on purpose. "Fly" is the monitor-and-control view (camera + control
// + behavior together); "Mission" is planning; "Setup" is config + log.
const TABS = ["Fly", "Mission", "Setup"] as const;
type Tab = (typeof TABS)[number];

function Console() {
  const log = useStore((s) => s.log);
  return (
    <div className="console">
      {log.length === 0 && <div className="muted">No messages yet.</div>}
      {log.map((e, i) => (
        <div key={i} className={`log-line log-${e.level}`}>
          <span className="log-lvl">{e.level}</span>
          <span className="log-text">{e.text}</span>
        </div>
      ))}
    </div>
  );
}

export default function App() {
  const [tab, setTab] = useState<Tab>("Fly");
  const setWsConnected = useStore((s) => s.setWsConnected);
  const setConfig = useStore((s) => s.setConfig);
  const ingest = useStore((s) => s.ingest);

  useEffect(() => {
    api.config().then(setConfig).catch(() => undefined);
    const client = new WsClient(ingest, setWsConnected);
    client.start();
    return () => client.stop();
  }, [ingest, setWsConnected, setConfig]);

  const link = useStore((s) => s.link);

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark" />
          MIRAKSA
          <span className="brand-sub">GCS</span>
        </div>
        <HudBar />
        <nav className="tabs">
          {TABS.map((t) => (
            <button key={t} className={t === tab ? "tab active" : "tab"} onClick={() => setTab(t)}>
              {t}
            </button>
          ))}
        </nav>
      </header>
      {link?.lost && (
        <div className="link-banner">
          PLANE LINK LOST
          {link.ground_link.telemetry_age != null ? ` — no telemetry for ${link.ground_link.telemetry_age.toFixed(0)}s` : ""}
          {" — controls disabled; onboard autonomy continues"}
        </div>
      )}
      <div className="body">
        <main className="map-pane">
          <MapView />
        </main>
        <aside className="side">
          <div className={tab === "Fly" ? "panel panel-fly" : "panel"}>
            {tab === "Fly" ? (
              <FlyPanel />
            ) : tab === "Mission" ? (
              <MissionPanel />
            ) : (
              <div className="setup">
                <ServerPanel />
                <div className="section-label">Camera</div>
                <CameraSettings />
                <div className="section-label">Console</div>
                <Console />
              </div>
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}
