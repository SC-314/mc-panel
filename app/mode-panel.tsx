"use client";

import { useState } from "react";
import { gb, isUp, type ModeInfo, type Run, type World } from "./client";
import { Modal, type Ask } from "./ui";

export default function ModePanel({ info, worlds, busy, run, ask }: {
  info: ModeInfo; worlds: World[]; busy: boolean; run: Run; ask: Ask;
}) {
  const [choosing, setChoosing] = useState(false);
  const single = info.mode === "single";
  const slots = Array.from({ length: info.max_running }, (_, i) => i);
  const perWorld = info.heap_mb;
  const total = info.mem_total_mb || 1;

  async function toShared() {
    const running = worlds.filter(isUp);
    const ok = await ask({
      title: "Switch to shared mode?",
      body: (
        <p>
          Up to 2 worlds can run at once, each with a {gb(info.shared_heap_mb)} memory limit.
          {running.length > 0 && ` ${running.map((w) => w.name).join(", ")} will restart and kick everyone online.`}
        </p>
      ),
      confirm: "Switch to shared mode",
    });
    if (ok) run("shared mode", "mode", { mode: "shared" });
  }

  return (
    <section className="panel mode">
      <div className="mode-head">
        <div>
          <h2>Server mode</h2>
          <p className="muted">
            {single
              ? `One world runs at a time and gets ${gb(info.heap_mb)} of memory and all ${info.cores} CPU cores.`
              : `Up to ${info.max_running} worlds run at once, each limited to ${gb(info.heap_mb)} of memory.`}
          </p>
        </div>
        <div className="segmented" role="radiogroup" aria-label="Server mode">
          <button role="radio" aria-checked={!single} disabled={busy} className={!single ? "on" : ""}
            onClick={() => { if (single) toShared(); }}>Shared</button>
          <button role="radio" aria-checked={single} disabled={busy || worlds.length === 0} className={single ? "on" : ""}
            onClick={() => { if (!single) setChoosing(true); }}>Single server</button>
        </div>
      </div>
      <div className="meter" role="img"
        aria-label={`${slots.length} memory slot${slots.length > 1 ? "s" : ""} of ${gb(perWorld)} on a ${gb(info.mem_total_mb)} machine`}>
        {slots.map((i) => (
          <span key={i} style={{ width: `${(perWorld / total) * 100}%` }}>{gb(perWorld)}</span>
        ))}
        <span className="rest" />
      </div>
      <p className="muted small-text">
        Machine: {gb(info.mem_total_mb)} memory, {info.cores} CPU cores. The rest of the memory is kept for the system.
        {!single && worlds.length > 0 && ` Single server mode would give one world ${gb(info.single_heap_mb)} instead.`}
      </p>
      {choosing && (
        <SingleDialog info={info} worlds={worlds} onClose={() => setChoosing(false)}
          onConfirm={(name, maximize) => {
            setChoosing(false);
            run(`single server mode: ${name}`, "mode", { mode: "single", name, maximize });
          }} />
      )}
    </section>
  );
}

function SingleDialog({ info, worlds, onClose, onConfirm }: {
  info: ModeInfo; worlds: World[]; onClose: () => void; onConfirm: (name: string, maximize: boolean) => void;
}) {
  const [name, setName] = useState((worlds.find(isUp) ?? worlds[0]).name);
  const [maximize, setMaximize] = useState(true);
  const others = worlds.filter((w) => w.name !== name && isUp(w));
  return (
    <Modal title="Give one world everything" onClose={onClose}>
      <div className="stack">
        <label className="field">
          <span className="field-label">World that gets the whole machine</span>
          <select value={name} onChange={(e) => setName(e.target.value)}>
            {worlds.map((w) => <option key={w.name} value={w.name}>{w.name}</option>)}
          </select>
        </label>
        <label className="switch">
          <input type="checkbox" role="switch" checked={maximize} onChange={(e) => setMaximize(e.target.checked)} />
          <span className="track" aria-hidden />
          <span className="switch-text">
            Push its settings as high as they safely go
            <small>
              View distance at least 16, simulation distance at least 12, and auto view distance on with a ceiling of 32.
              Check the Performance tab afterwards: if CPU runs hot, lower simulation distance.
            </small>
          </span>
        </label>
        <ul className="plain">
          <li>{name} restarts with {gb(info.single_heap_mb)} of memory instead of {gb(info.shared_heap_mb)}.</li>
          {others.length > 0 && <li>{others.map((w) => w.name).join(", ")} will be stopped. Nothing is deleted.</li>}
          <li>Everyone online in {name} is kicked once during the restart.</li>
        </ul>
      </div>
      <div className="modal-actions">
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn primary" onClick={() => onConfirm(name, maximize)}>Switch to single server</button>
      </div>
    </Modal>
  );
}
