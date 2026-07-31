import { useMemo } from "react";
import { targetAction, useStore } from "../state/store";

function num(v: number | string | undefined): number | null {
  return typeof v === "number" ? v : null;
}
function fmt(n: number | null | undefined, digits = 0): string {
  return n === null || n === undefined ? "––" : n.toFixed(digits);
}

function Cell({ label, value, unit, tone }: { label: string; value: string; unit?: string; tone?: string }) {
  return (
    <div className={tone ? `inst-cell inst-${tone}` : "inst-cell"}>
      <span className="inst-label">{label}</span>
      <span className="inst-value">
        {value}
        {unit ? <span className="inst-unit">{unit}</span> : null}
      </span>
    </div>
  );
}

// The primary monitoring surface: large, glanceable flight instruments.
export default function Instruments() {
  const v = useStore((s) => s.vehicle);
  const actionsMap = useStore((s) => s.actions);
  const tgtAction = useMemo(() => targetAction(actionsMap), [actionsMap]);
  const tgt = tgtAction ? num(tgtAction.feedback?.distance_to_target_m) : null;

  const battPct = v?.battery?.percentage;
  const battV = v?.battery?.voltage;
  const battTone = battPct != null && battPct < 20 ? "bad" : undefined;

  return (
    <div className="instruments">
      <Cell label="ALT" value={fmt(v?.position?.rel_alt)} unit="m" />
      <Cell label="AIRSPD" value={fmt(v?.airspeed, 1)} unit="m/s" />
      <Cell label="GNDSPD" value={fmt(v?.groundspeed, 1)} unit="m/s" />
      <Cell label="HDG" value={fmt(v?.heading)} unit="°" />

      <Cell label="V/S" value={fmt(v?.climb, 1)} unit="m/s" />
      <Cell label="THR" value={v?.throttle != null ? `${Math.round(v.throttle * 100)}` : "––"} unit="%" />
      <Cell
        label="BATT"
        value={battV != null ? fmt(battV, 1) : (battPct != null ? `${battPct}` : "––")}
        unit={battV != null ? "V" : "%"}
        tone={battTone}
      />
      {tgt != null ? (
        <Cell label="TARGET" value={fmt(tgt)} unit="m" tone="signal" />
      ) : (
        <Cell label="WP" value={`${v?.mission?.current_seq ?? 0}/${v?.mission?.count ?? 0}`} />
      )}
    </div>
  );
}
