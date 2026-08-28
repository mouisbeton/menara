import { useEffect, useState } from "react";
import HudBar from "./components/HudBar";
import MapView from "./components/MapView";
import MissionPanel from "./components/MissionPanel";
import GeofencePanel from "./components/GeofencePanel";
import ParamsPanel from "./components/ParamsPanel";
import FlyPanel from "./components/FlyPanel";
import ServerPanel from "./components/ServerPanel";
import CameraSettings from "./components/CameraSettings";
import ConsoleWindow from "./components/ConsoleWindow";
import ReplayBar from "./components/ReplayBar";
import ReplayPanel from "./components/ReplayPanel";
import { api, WsClient } from "./api/client";
import { usePlayback } from "./state/playback";
import { useStore } from "./state/store";

// Few tabs on purpose. "Fly" is the monitor-and-control view (camera + control
// + behavior together); "Mission" is planning; "Fence" is the geofence editor;
// "Params" is the FC parameter editor; "Setup" is config. The message log is
// not a tab — it floats over the map so it is readable while flying.
const TABS = ["Fly", "Mission", "Fence", "Params", "Setup"] as const;
type Tab = (typeof TABS)[number];

export default function App() {
  const [tab, setTab] = useState<Tab>("Fly");
  const setWsConnected = useStore((s) => s.setWsConnected);
  const setConfig = useStore((s) => s.setConfig);
  const ingest = useStore((s) => s.ingest);
  // While a recording is open the player owns the store; a live socket writing
  // into it at the same time would interleave the aircraft with the replay.
  const replaying = usePlayback((s) => s.recording !== null);

  useEffect(() => {
    api.config().then(setConfig).catch(() => undefined);
  }, [setConfig]);

  useEffect(() => {
    if (replaying) return;
    const client = new WsClient(ingest, setWsConnected);
    client.start();
    return () => client.stop();
  }, [replaying, ingest, setWsConnected]);

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <img className="brand-mark" src="/lela.png" alt="LELA" />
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
      <ReplayBar />
      <div className="body">
        {/* The parameter editor covers the whole body — table plus its detail
            pane need the width, and the side column has nothing to say while
            it is open. Everything underneath stays mounted: Leaflet re-measures
            badly after an unmount, and returning to Fly should be instant. */}
        {tab === "Params" && (
          <div className="body-overlay">
            <ParamsPanel />
          </div>
        )}
        <main className="map-pane">
          <MapView />
          <ConsoleWindow />
        </main>
        <aside className="side">
          <div className={tab === "Fly" ? "panel panel-fly" : "panel"}>
            {tab === "Fly" ? (
              <FlyPanel />
            ) : tab === "Mission" ? (
              <MissionPanel />
            ) : tab === "Fence" ? (
              <GeofencePanel />
            ) : (
              <div className="setup">
                <ServerPanel />
                <div className="section-label">Camera</div>
                <CameraSettings />
                <ReplayPanel />
              </div>
            )}
          </div>
          {/* Slot the message log portals into when docked; collapses away when
              it is floating over the map instead. */}
          <div className="side-dock" id="console-dock" />
        </aside>
      </div>
    </div>
  );
}
