import { Fragment, memo, useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../api/client";
import type { ParamInfo, ParamWriteResult } from "../api/types";
import { SERVO_FIELDS, scriptGroups, servoChannels, tuningGroups } from "../mission/paramViews";
import { useStore } from "../state/store";

// Mission Planner's parameter pages, over the live list from the aircraft.
// Nothing here knows which params a firmware has: the full list is whatever the
// FC reported, and the curated views (Servo, Tuning) filter names against it, so
// a param the firmware lacks is absent rather than shown empty.

type View = "all" | "edited" | "nondefault" | "script" | "servo" | "tuning";

const VIEWS: { key: View; label: string }[] = [
  { key: "all", label: "All" },
  { key: "edited", label: "Edited" },
  { key: "nondefault", label: "Non-default" },
  { key: "script", label: "Script" },
  { key: "servo", label: "Servo" },
  { key: "tuning", label: "Tuning" },
];

// Values arrive as doubles even when the param is an int, so trailing float
// noise (2.9999999) is trimmed rather than shown as-is in an editable field.
function fmt(value: number | null | undefined): string {
  if (value == null) return "";
  if (Number.isInteger(value)) return String(value);
  return String(Number(value.toFixed(6)));
}

// The FC stores most params as float32, so a value that IS the default comes
// back as 1.2000000476837158. An exact compare would paint half the aircraft as
// modified, so equality is judged at float32 precision.
function sameValue(a: number | null | undefined, b: number | null | undefined): boolean {
  if (a == null || b == null) return false;
  return Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(b));
}

function outOfRange(p: ParamInfo, value: number): boolean {
  if (p.range == null) return false;
  // 0 means "disabled" or "automatic" on a great many ArduPilot params whose
  // documented range starts above it (AIRSPEED_STALL, ARSPD_*, ...). Flagging
  // those paints half the list amber and teaches the operator to ignore the
  // colour, so a bare 0 below the minimum is left alone; a real typo — 500 into
  // a 0..100 param — still shows.
  if (value === 0 && p.range[0] > 0) return false;
  return value < p.range[0] || value > p.range[1];
}

function setBits(p: ParamInfo, value: number): string | null {
  if (!p.bitmask) return null;
  const on = Object.entries(p.bitmask)
    .filter(([bit]) => (value & (1 << Number(bit))) !== 0)
    .map(([, label]) => label);
  return on.length ? on.join(", ") : "none";
}

// --- shared editable cell ----------------------------------------------------

interface ValueProps {
  param: ParamInfo;
  draft: string | undefined;
  onEdit: (name: string, raw: string) => void;
}

function ValueInput({ param, draft, onEdit }: ValueProps) {
  const current = fmt(param.value);
  const shown = draft ?? current;
  const edited = draft != null && draft !== current;
  const numeric = Number(shown);
  const bad = shown.trim() !== "" && Number.isNaN(numeric);
  const warn = !bad && outOfRange(param, numeric);

  if (param.values) {
    return (
      <select className={edited ? "edited" : ""} value={shown}
        onChange={(e) => onEdit(param.name, e.target.value)}>
        {/* A value the FC holds that isn't a documented option still has to be
            selectable, or opening the dropdown would silently change it. */}
        {!(shown in param.values) && shown !== "" && <option value={shown}>{shown}</option>}
        {Object.entries(param.values).map(([code, label]) => (
          <option key={code} value={code}>{code} — {label}</option>
        ))}
      </select>
    );
  }
  return (
    <input
      type="text"
      inputMode="decimal"
      className={[edited ? "edited" : "", bad ? "bad" : warn ? "warn" : ""].join(" ").trim()}
      value={shown}
      title={warn && param.range ? `outside documented range ${param.range[0]}..${param.range[1]}` : undefined}
      onChange={(e) => onEdit(param.name, e.target.value)}
    />
  );
}

// --- live output bar ---------------------------------------------------------

// Mission Planner's Servo Output bar: where this channel currently sits between
// its own configured MIN and MAX. Scaled to the channel's limits rather than a
// fixed 1000-2000, because a surface with MIN 1100 / MAX 1900 would otherwise
// never reach either end of the bar.
function ServoBar({ pwm, min, max }: { pwm: number | null; min?: number; max?: number }) {
  if (pwm == null) return <span className="muted">—</span>;
  const lo = min ?? 1000;
  const hi = max ?? 2000;
  const span = hi - lo;
  const pct = span > 0 ? Math.min(100, Math.max(0, ((pwm - lo) / span) * 100)) : 0;
  // A channel the board is not driving reads 0, which is not "hard against the
  // low stop" — it is no output at all, and is shown as such.
  const idle = pwm === 0;
  return (
    <div className="servo-bar" title={`${pwm} us (range ${lo}-${hi})`}>
      <div className="servo-bar-track">
        {!idle && <div className="servo-bar-fill" style={{ width: `${pct}%` }} />}
      </div>
      <span className={idle ? "servo-pwm muted" : "servo-pwm"}>{idle ? "off" : pwm}</span>
    </div>
  );
}

// --- full-list row -----------------------------------------------------------

interface RowProps extends ValueProps {
  selected: boolean;
  onSelect: (name: string) => void;
  result: ParamWriteResult | undefined;
}

// Memoised so typing in one field doesn't re-render the other ~1400 rows.
const ParamRow = memo(function ParamRow(
  { param, draft, selected, onSelect, onEdit, result }: RowProps,
) {
  const current = fmt(param.value);
  const edited = draft != null && draft !== current;
  const atDefault = sameValue(param.value, param.default);

  const classes = ["param-row"];
  if (edited) classes.push("edited");
  if (selected) classes.push("selected");
  if (result && !result.success) classes.push("write-failed");

  return (
    <tr className={classes.join(" ")} onClick={() => onSelect(param.name)}>
      <td className="p-name">
        {param.name}
        {param.source === "lua" && <span className="p-tag" title={param.script}>lua</span>}
        {param.reboot_required && <span className="p-tag reboot" title="Reboot required to take effect">rb</span>}
      </td>
      <td className="p-value"><ValueInput param={param} draft={draft} onEdit={onEdit} /></td>
      <td className="p-units">{param.units ?? ""}</td>
      <td className={atDefault ? "p-default" : "p-default off"}>
        {param.default != null ? fmt(param.default) : "—"}
        {param.default != null && !atDefault && (
          <button className="icon-btn" title="Reset to default"
            onClick={(e) => { e.stopPropagation(); onEdit(param.name, fmt(param.default)); }}>↺</button>
        )}
      </td>
      <td className="p-desc">
        <div className="p-desc-clamp">
          {param.description || <span className="muted">no description</span>}
        </div>
        {result && !result.success && (
          <div className="note note-bad">write failed: {result.error ?? "rejected by FC"}</div>
        )}
      </td>
    </tr>
  );
});

// --- detail pane -------------------------------------------------------------

function DetailPane(
  { param, draft, onEdit }: { param: ParamInfo | null; draft: string | undefined;
                             onEdit: (name: string, raw: string) => void },
) {
  if (!param) {
    return (
      <aside className="param-detail-pane empty">
        <div className="section-label">Parameter</div>
        <p className="muted">
          Select a row to see its full description, range and options. Edits are
          held locally and highlighted until you press Write.
        </p>
      </aside>
    );
  }

  const atDefault = sameValue(param.value, param.default);
  const bits = setBits(param, Number(draft ?? fmt(param.value)));

  return (
    <aside className="param-detail-pane">
      <div className="pd-head">
        <span className="pd-name">{param.name}</span>
        {param.source === "lua" && <span className="p-tag">lua</span>}
        {param.reboot_required && <span className="p-tag reboot">reboot</span>}
      </div>
      {param.display_name && <div className="pd-title">{param.display_name}</div>}

      <div className="pd-edit">
        <label>Value</label>
        <ValueInput param={param} draft={draft} onEdit={onEdit} />
      </div>

      <dl className="pd-facts">
        <dt>Default</dt>
        <dd>
          {param.default != null ? fmt(param.default) : "unknown"}
          {param.default != null && !atDefault && (
            <button className="icon-btn" title="Reset to default"
              onClick={() => onEdit(param.name, fmt(param.default))}>↺</button>
          )}
          {atDefault && <span className="muted"> (at default)</span>}
        </dd>
        {param.unit_text && <><dt>Units</dt><dd>{param.unit_text}</dd></>}
        {param.range && <><dt>Range</dt><dd>{param.range[0]} … {param.range[1]}</dd></>}
        {param.increment != null && <><dt>Step</dt><dd>{param.increment}</dd></>}
        {param.user && <><dt>Level</dt><dd>{param.user}</dd></>}
        {param.script && <><dt>Script</dt><dd>{param.script}</dd></>}
        {bits && <><dt>Bits set</dt><dd>{bits}</dd></>}
      </dl>

      {param.values && (
        <>
          <div className="section-label">Options</div>
          <ul className="pd-options">
            {Object.entries(param.values).map(([code, label]) => (
              <li key={code}><b>{code}</b> {label}</li>
            ))}
          </ul>
        </>
      )}
      {param.bitmask && (
        <>
          <div className="section-label">Bitmask</div>
          <ul className="pd-options">
            {Object.entries(param.bitmask).map(([bit, label]) => (
              <li key={bit}><b>{bit}</b> {label}</li>
            ))}
          </ul>
        </>
      )}

      <div className="section-label">Description</div>
      <p className="pd-desc">
        {param.description || <span className="muted">
          Not documented. Script params are documented by the comment block above
          their add_param line in the .lua source.
        </span>}
      </p>
    </aside>
  );
}

// --- panel -------------------------------------------------------------------

export default function ParamsPanel() {
  const [params, setParams] = useState<ParamInfo[]>([]);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [results, setResults] = useState<Record<string, ParamWriteResult>>({});
  const [selected, setSelected] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [view, setView] = useState<View>("all");
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ text: string; ok: boolean } | null>(null);
  // Live outputs ride the 5 Hz telemetry snapshot already in the store.
  const servoOutput = useStore((s) => s.vehicle?.servo_output ?? null);

  const read = useCallback(async (refresh: boolean) => {
    setBusy(refresh ? "Re-reading from aircraft…" : "Reading…");
    setMsg(null);
    try {
      const data = await api.params.list(refresh);
      setParams(data.params);
      setResults({});
      const counts = data.meta;
      setMsg({
        ok: true,
        text: `${data.params.length} parameters` +
          (data.pull ? ` (aircraft sent ${data.pull.param_received})` : "") +
          ` — ${counts.ardupilot ?? 0} documented, ${counts.lua ?? 0} from scripts`,
      });
    } catch (e) {
      setMsg({ text: e instanceof Error ? e.message : String(e), ok: false });
    } finally {
      setBusy(null);
    }
  }, []);

  useEffect(() => { read(false); }, [read]);

  const onEdit = useCallback((name: string, raw: string) => {
    setDrafts((d) => ({ ...d, [name]: raw }));
  }, []);

  const onSelect = useCallback((name: string) => setSelected(name), []);

  const byName = useMemo(() => {
    const m = new Map<string, ParamInfo>();
    for (const p of params) m.set(p.name, p);
    return m;
  }, [params]);

  // An edit that types the current value back is not a change to write.
  const modified = useMemo(() => {
    const out: Record<string, number> = {};
    for (const p of params) {
      const draft = drafts[p.name];
      if (draft == null || draft.trim() === "") continue;
      const value = Number(draft);
      if (Number.isNaN(value) || sameValue(value, p.value)) continue;
      out[p.name] = value;
    }
    return out;
  }, [params, drafts]);

  const modifiedCount = Object.keys(modified).length;

  const onWrite = async () => {
    if (modifiedCount === 0) return;
    setBusy(`Writing ${modifiedCount}…`);
    setMsg(null);
    try {
      const res = await api.params.write(modified);
      const byResult: Record<string, ParamWriteResult> = {};
      for (const r of res.results) byResult[r.name] = r;
      setResults(byResult);
      // Keep failed edits in the draft so they can be corrected and retried;
      // clear the ones the FC accepted and fold their new value into the table.
      setParams((prev) => prev.map((p) => {
        const r = byResult[p.name];
        return r?.success && r.value != null ? { ...p, value: r.value } : p;
      }));
      setDrafts((prev) => {
        const next = { ...prev };
        for (const r of res.results) if (r.success) delete next[r.name];
        return next;
      });
      const failed = res.results.length - res.written;
      setMsg({
        ok: failed === 0,
        text: failed === 0
          ? `Wrote ${res.written} parameter${res.written === 1 ? "" : "s"}`
          : `Wrote ${res.written}, ${failed} failed — see the highlighted rows`,
      });
    } catch (e) {
      setMsg({ text: e instanceof Error ? e.message : String(e), ok: false });
    } finally {
      setBusy(null);
    }
  };

  const matchesSearch = useCallback((p: ParamInfo) => {
    const needle = search.trim().toLowerCase();
    if (!needle) return true;
    return p.name.toLowerCase().includes(needle)
      || (p.description ?? "").toLowerCase().includes(needle)
      || (p.display_name ?? "").toLowerCase().includes(needle);
  }, [search]);

  // Flat views: a filtered run of rows.
  const flat = useMemo(() => {
    if (view === "script" || view === "servo" || view === "tuning") return [];
    return params.filter((p) => {
      if (view === "edited" && !(p.name in modified)) return false;
      if (view === "nondefault" && (p.default == null || sameValue(p.value, p.default))) return false;
      return matchesSearch(p);
    });
  }, [params, view, modified, matchesSearch]);

  // Grouped views: named sections, each a run of rows.
  const grouped = useMemo(() => {
    if (view !== "script" && view !== "tuning") return [];
    const groups = view === "script" ? scriptGroups(params) : tuningGroups(params);
    return groups
      .map((g) => ({
        label: g.label,
        rows: g.names
          .map((n) => byName.get(n))
          .filter((p): p is ParamInfo => p != null && matchesSearch(p)),
      }))
      .filter((g) => g.rows.length > 0);
  }, [view, params, byName, matchesSearch]);

  const servo = useMemo(
    () => (view === "servo" ? servoChannels(params) : []), [view, params]);

  const rowProps = (p: ParamInfo) => ({
    key: p.name,
    param: p,
    draft: drafts[p.name],
    selected: selected === p.name,
    onSelect,
    onEdit,
    result: results[p.name],
  });

  const header = (
    <thead>
      <tr>
        <th className="p-name">Parameter</th>
        <th className="p-value">Value</th>
        <th className="p-units">Units</th>
        <th className="p-default">Default</th>
        <th className="p-desc">Description</th>
      </tr>
    </thead>
  );

  return (
    <div className="params">
      <div className="params-bar">
        <input
          className="params-search"
          placeholder="Search name or description…"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <div className="params-filters">
          {VIEWS.map((v) => (
            <button key={v.key} className={view === v.key ? "chip on" : "chip"}
              onClick={() => setView(v.key)}>
              {v.label}
              {v.key === "edited" && modifiedCount > 0 ? ` ${modifiedCount}` : ""}
            </button>
          ))}
        </div>
        <div className="params-actions">
          <button disabled={busy != null} onClick={() => read(false)}>Read</button>
          <button disabled={busy != null} onClick={() => read(true)}
            title="Full PARAM_REQUEST_LIST from the aircraft — 30 s on the bench, longer over the air link">
            Re-read
          </button>
          <button className="primary" disabled={busy != null || modifiedCount === 0} onClick={onWrite}>
            Write modified{modifiedCount > 0 ? ` (${modifiedCount})` : ""}
          </button>
          <button disabled={modifiedCount === 0} onClick={() => setDrafts({})}>Revert</button>
        </div>
      </div>

      {busy && <div className="note">{busy}</div>}
      {msg && <div className={msg.ok ? "note note-ok" : "note note-bad"}>{msg.text}</div>}

      <div className="params-main">
        <div className="params-scroll">
          {view === "servo" ? (
            <>
            {servoOutput == null && (
              <div className="note note-bad">
                No live output data. The Output bars need <code>/plane1/rc/out</code>:
                check the backend is running a build that subscribes to it, and that
                the topic is allowed across the zenoh link.
              </div>
            )}
            <table className="params-table servo-table">
              <thead>
                <tr>
                  <th className="sv-ch">Ch</th>
                  <th className="sv-out">Output</th>
                  {SERVO_FIELDS.map((f) => <th key={f}>{f}</th>)}
                </tr>
              </thead>
              <tbody>
                {servo.map((ch) => (
                  <tr key={ch.channel}
                    className={selected?.startsWith(`SERVO${ch.channel}_`) ? "param-row selected" : "param-row"}>
                    <td className="sv-ch">{ch.channel}</td>
                    <td className="sv-out">
                      <ServoBar
                        pwm={servoOutput?.[ch.channel - 1] ?? null}
                        min={ch.params.MIN?.value ?? undefined}
                        max={ch.params.MAX?.value ?? undefined}
                      />
                    </td>
                    {SERVO_FIELDS.map((f) => {
                      const p = ch.params[f];
                      return (
                        <td key={f} onClick={() => p && onSelect(p.name)}>
                          {p
                            ? <ValueInput param={p} draft={drafts[p.name]} onEdit={onEdit} />
                            : <span className="muted">—</span>}
                        </td>
                      );
                    })}
                  </tr>
                ))}
                {servo.length === 0 && (
                  <tr><td colSpan={7} className="muted">
                    No SERVOn_* parameters reported by this aircraft.
                  </td></tr>
                )}
              </tbody>
            </table>
            </>
          ) : view === "script" || view === "tuning" ? (
            <table className="params-table">
              {header}
              <tbody>
                {grouped.map((g) => (
                  <Fragment key={g.label}>
                    <tr className="group-head"><td colSpan={5}>{g.label}</td></tr>
                    {g.rows.map((p) => <ParamRow {...rowProps(p)} />)}
                  </Fragment>
                ))}
                {grouped.length === 0 && (
                  <tr><td colSpan={5} className="muted">
                    {view === "script"
                      ? "No script parameters on this aircraft. Lua tables appear here once a script registers them."
                      : "None of the tuning parameters were reported by this aircraft."}
                  </td></tr>
                )}
              </tbody>
            </table>
          ) : (
            <table className="params-table">
              {header}
              <tbody>
                {flat.map((p) => <ParamRow {...rowProps(p)} />)}
                {flat.length === 0 && (
                  <tr><td colSpan={5} className="muted">
                    {params.length === 0 ? "No parameters read yet." : "Nothing matches this filter."}
                  </td></tr>
                )}
              </tbody>
            </table>
          )}
        </div>

        <DetailPane
          param={selected ? byName.get(selected) ?? null : null}
          draft={selected ? drafts[selected] : undefined}
          onEdit={onEdit}
        />
      </div>
    </div>
  );
}
