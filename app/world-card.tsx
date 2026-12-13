"use client";

import { useEffect, useState } from "react";
import { DEFAULTS, FIELDS, TUNABLE_KEYS, type Settings } from "@/lib/settings";
import {
  api, changedSettings, fmtDate, fmtStamp, fmtUptime, gb, isUp, stateLabel,
  type Access, type Backup, type ModeInfo, type Run, type World,
} from "./client";
import { ChipInput, CopyButton, SettingField, type Ask } from "./ui";

type Tab = "overview" | "performance" | "players" | "backups" | "logs";

const ACCESS_TEXT: Record<Access, string> = {
  locked: "The player list was fixed when the world was created.",
  editable: "You can add and remove players at any time.",
  flex: "You can edit the list, or open the world to anyone.",
};

export default function WorldCard({ w, info, running, busy, host, run, ask }: {
  w: World; info: ModeInfo; running: number; busy: boolean; host: string; run: Run; ask: Ask;
}) {
  const [tab, setTab] = useState<Tab | null>(null);
  const up = isUp(w);
  const full = !up && running >= info.max_running;
  const tabs: { id: Tab; label: string; show: boolean }[] = [
    { id: "overview", label: "Overview", show: true },
    { id: "performance", label: "Performance", show: true },
    { id: "players", label: "Players", show: true },
    { id: "backups", label: "Backups", show: w.allow_backups },
    { id: "logs", label: "Logs", show: true },
  ];
  const s = w.settings ?? {};
  const tags = [
    w.hardcore ? "Hardcore" : w.difficulty ?? "",
    String(s.gamemode ?? "survival"),
    s.cheats ? "Cheats on" : "",
    w.open ? "Open to anyone" : "",
  ].filter(Boolean);

  return (
    <article className={`world ${w.state === "failed" ? "failed" : up ? "up" : ""}`}>
      <header className="world-head">
        <div>
          <h2>{w.name}</h2>
          <p className="tags">{tags.join(", ")}</p>
        </div>
        <span className={`status ${w.state === "failed" ? "bad" : up ? "up" : ""}`}>{stateLabel(w)}</span>
      </header>

      <div className="join">
        <span className="muted">Join with</span>
        <code>{host}:{w.port}</code>
        <CopyButton text={`${host}:${w.port}`} />
      </div>

      <div className="world-actions">
        {up ? (
          <>
            <button className="btn" disabled={busy} onClick={() => run(`stop ${w.name}`, `worlds/${w.name}/stop`)}>Stop</button>
            <button className="btn" disabled={busy} onClick={async () => {
              if (await ask({ title: `Restart ${w.name}?`, body: <p>Everyone online is kicked while it restarts.</p>, confirm: "Restart" }))
                run(`restart ${w.name}`, `worlds/${w.name}/restart`);
            }}>Restart</button>
          </>
        ) : (
          <button className="btn primary" disabled={busy || full} onClick={() => run(`start ${w.name}`, `worlds/${w.name}/start`)}>Start</button>
        )}
        {full && (
          <span className="muted">
            {info.mode === "single"
              ? "Single server mode runs one world at a time. Stop the running world first."
              : `${info.max_running} worlds are already running. Stop one first.`}
          </span>
        )}
      </div>

      <nav className="tabs" role="tablist">
        {tabs.filter((t) => t.show).map((t) => (
          <button key={t.id} role="tab" aria-selected={tab === t.id} className={tab === t.id ? "on" : ""}
            onClick={() => setTab(tab === t.id ? null : t.id)}>{t.label}</button>
        ))}
      </nav>

      {tab === "overview" && <Overview w={w} info={info} busy={busy} run={run} ask={ask} />}
      {tab === "performance" && <Performance w={w} busy={busy} run={run} ask={ask} />}
      {tab === "players" && <Players w={w} busy={busy} run={run} ask={ask} />}
      {tab === "backups" && <Backups w={w} busy={busy} run={run} ask={ask} />}
      {tab === "logs" && <Logs name={w.name} />}
    </article>
  );
}

function Overview({ w, info, busy, run, ask }: { w: World; info: ModeInfo; busy: boolean; run: Run; ask: Ask }) {
  const custom = changedSettings(w.settings);
  return (
    <div className="tab-body">
      <dl className="facts">
        <dt>Version</dt><dd>{w.version}</dd>
        <dt>Running for</dt><dd>{fmtUptime(w.uptime_s)}</dd>
        <dt>Memory in use</dt>
        <dd>{w.memory_mb === null ? "-" : `${gb(w.memory_mb)} of ${gb(info.heap_mb)}`} <span className="muted">(includes file cache)</span></dd>
        <dt>Last backup</dt><dd>{w.allow_backups ? fmtDate(w.last_backup) : "backups are off"}</dd>
      </dl>
      {custom.length > 0 && (
        <details>
          <summary>{custom.length} rules differ from vanilla</summary>
          <ul className="plain">{custom.map((l) => <li key={l}>{l}</li>)}</ul>
        </details>
      )}
      <div className="row-actions">
        <button className="btn" disabled={busy || !w.allow_updates} onClick={() => run(`update ${w.name}`, `worlds/${w.name}/update`)}>
          Update Minecraft
        </button>
        {!w.allow_updates && <span className="muted">Updates were turned off when this world was created.</span>}
      </div>
      <div className="danger-zone">
        <div>
          <strong>Delete this world</strong>
          <p className="muted">
            Removes the world, its backups and its usage history. This can’t be undone.
            {w.cloud && " Its OneDrive file is overwritten and the old versions are removed."}
          </p>
        </div>
        <button className="btn danger" disabled={busy} onClick={async () => {
          if (await ask({
            title: `Delete ${w.name}?`, danger: true, confirm: "Delete world", typeToConfirm: w.name,
            body: <p>The world and all of its backups are permanently deleted.</p>,
          })) run(`delete ${w.name}`, `worlds/${w.name}/delete`, { confirm: w.name });
        }}>Delete</button>
      </div>
    </div>
  );
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Report = any;

function Performance({ w, busy, run, ask }: { w: World; busy: boolean; run: Run; ask: Ask }) {
  const up = isUp(w);
  const current = (k: string) => w.settings?.[k] ?? DEFAULTS[k];
  const fields = TUNABLE_KEYS.map((k) => FIELDS.find((f) => f.key === k)!);
  const [draft, setDraft] = useState<Settings>(() => Object.fromEntries(TUNABLE_KEYS.map((k) => [k, current(k)])));
  const changes = Object.fromEntries(TUNABLE_KEYS.filter((k) => draft[k] !== current(k)).map((k) => [k, draft[k]]));
  const n = Object.keys(changes).length;
  const valid = fields.every((f) => (f.type === "int" ? Number.isInteger(draft[f.key]) && (draft[f.key] as number) >= f.min && (draft[f.key] as number) <= f.max : true));

  async function apply(c: Settings) {
    const ok = await ask({
      title: `Apply to ${w.name}?`, confirm: up ? "Apply and restart" : "Apply",
      body: (
        <>
          <ul className="plain">{Object.entries(c).map(([k, v]) => <li key={k}>{FIELDS.find((f) => f.key === k)?.label}: {String(v)}</li>)}</ul>
          <p>{up ? "The world restarts and everyone online is kicked." : "The world is stopped, so this applies the next time it starts."}</p>
        </>
      ),
    });
    if (ok) run(`tune ${w.name}`, `worlds/${w.name}/tune`, { changes: c });
  }

  return (
    <div className="tab-body">
      <section className="stack">
        <h3>Settings you can change any time</h3>
        <p className="muted">Works on every world, hardcore included. Setting a view distance by hand turns auto view distance off.</p>
        <div className="fields">
          {fields.map((f) => (
            <SettingField key={f.key} field={f} value={draft[f.key]} onChange={(v) => setDraft({ ...draft, [f.key]: v })} />
          ))}
        </div>
        <div className="row-actions">
          <button className="btn primary" disabled={busy || n === 0 || !valid} onClick={() => apply(changes)}>
            {n ? `Apply ${n} change${n > 1 ? "s" : ""}` : "No changes"}
          </button>
        </div>
      </section>
      <MeasuredUsage name={w.name} busy={busy} onUse={(view) => apply({ view_distance: view })} />
    </div>
  );
}

function MeasuredUsage({ name, busy, onUse }: { name: string; busy: boolean; onUse: (view: number) => void }) {
  const [rep, setRep] = useState<Report>(null);
  const [err, setErr] = useState("");
  useEffect(() => {
    let alive = true;
    const load = async () => {
      const r = await api(`worlds/${name}/report`).catch(() => null);
      if (!alive || !r) return;
      if (r.ok) { setRep(r.data.data); setErr(""); } else setErr(r.data.error ?? "request failed");
    };
    const first = setTimeout(load, 0);
    const t = setInterval(load, 30000);
    return () => { alive = false; clearTimeout(first); clearInterval(t); };
  }, [name]);

  if (err) return <p className="error">{err}</p>;
  if (!rep) return <p className="muted">Loading measurements…</p>;
  const c = rep.current;
  const rec = rep.recommendation;
  const need = 30;
  return (
    <section className="stack">
      <h3>What the server has measured</h3>
      <p className="muted">
        One reading a minute while the world runs, kept separately for each view and simulation distance.
        {" "}{rep.observed_hours} hours so far, up to {rep.peak_players} players at once, {gb(rep.heap_mb)} memory limit, {rep.cores_per_world} CPU cores available.
      </p>
      {!c || c.samples === 0 ? (
        <p>No readings yet at view {rep.view_distance} and simulation {rep.simulation_distance}. Start the world and let people play.</p>
      ) : (
        <dl className="facts">
          <dt>Players online</dt><dd>{c.avg_players_online ?? "-"} on average</dd>
          <dt>Memory per player</dt><dd>{c.ram_per_player_mb === null ? "not enough data" : `${c.ram_per_player_mb} MB`}</dd>
          <dt>Memory empty / peak</dt><dd>{c.idle_mb === null ? "-" : `${c.idle_mb} MB${c.idle_is_floor ? " (lowest seen)" : ""}`} / {c.peak_mb} MB</dd>
          <dt>CPU per player</dt><dd>{c.cpu_per_player === null ? "not enough data" : `${c.cpu_per_player} cores`}, busiest minute {c.cpu_peak}</dd>
        </dl>
      )}
      <div className="advice">
        <div className="stack tight">
          <strong>
            {rec.view_distance === null ? "No view distance suggestion yet" : `Suggested view distance: ${rec.view_distance}`}
          </strong>
          {rec.view_distance === null && (
            <div className="progress" role="progressbar" aria-valuemin={0} aria-valuemax={need} aria-valuenow={Math.min(c?.online_samples ?? 0, need)}>
              <span style={{ width: `${Math.min(100, ((c?.online_samples ?? 0) / need) * 100)}%` }} />
            </div>
          )}
          <ul className="plain">{rec.reasons.map((r: string) => <li key={r}>{r}</li>)}</ul>
          <p className="muted">
            Auto view distance is {rep.auto_view ? `on, up to ${rep.auto_view_max}` : "off"}.
            {rep.last_auto && ` It last changed ${rep.last_auto.from} to ${rep.last_auto.to} on ${fmtDate(new Date(rep.last_auto.t * 1000).toISOString())}.`}
          </p>
        </div>
        {rec.view_distance !== null && rec.view_distance !== rep.view_distance && (
          <button className="btn" disabled={busy} onClick={() => onUse(rec.view_distance)}>Use {rec.view_distance}</button>
        )}
      </div>
      {rep.history.length > 1 && (
        <details>
          <summary>Earlier distance settings ({rep.history.length - 1})</summary>
          <ul className="plain">
            {rep.history.map((h: Report) => (
              <li key={`${h.view_distance}x${h.simulation_distance}`}>
                View {h.view_distance}, simulation {h.simulation_distance}: {h.online_samples} min with players, {h.ram_per_player_mb ?? "?"} MB per player, peak {h.peak_mb} MB
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

function Players({ w, busy, run, ask }: { w: World; busy: boolean; run: Run; ask: Ask }) {
  const [list, setList] = useState<string[]>(w.players);
  const changed = list.join(",") !== w.players.join(",");
  const locked = w.access === "locked";
  return (
    <div className="tab-body">
      <section className="stack">
        <h3>Allowed players</h3>
        <p className="muted">{ACCESS_TEXT[w.access]}{w.open && " Right now anyone can join, so this list is not checked."}</p>
        <ChipInput value={list} onChange={setList} disabled={locked} />
        {!locked && (
          <div className="row-actions">
            <button className="btn primary" disabled={busy || !changed || list.length === 0} onClick={async () => {
              if (await ask({
                title: `Save the player list for ${w.name}?`, confirm: isUp(w) ? "Save and restart" : "Save",
                body: <p>{isUp(w) ? "The world restarts so the list takes effect, which kicks everyone online." : "It takes effect the next time the world starts."}</p>,
              })) run(`players ${w.name}`, `worlds/${w.name}/players`, { players: list });
            }}>Save list</button>
            {changed && <button className="btn" onClick={() => setList(w.players)}>Undo</button>}
          </div>
        )}
      </section>
      {w.access === "flex" && (
        <section className="stack">
          <h3>Open to anyone</h3>
          <p className="muted">{w.open ? "Anyone with the address can join." : "Only the players above can join."}</p>
          <div className="row-actions">
            <button className="btn" disabled={busy} onClick={async () => {
              const open = !w.open;
              if (await ask({
                title: open ? `Let anyone join ${w.name}?` : `Only allow listed players in ${w.name}?`,
                confirm: open ? "Open to anyone" : "Only listed players",
                body: <p>{isUp(w) ? "The world restarts, which kicks everyone online." : "It takes effect the next time the world starts."}</p>,
              })) run(`${open ? "open" : "close"} ${w.name}`, `worlds/${w.name}/access`, { open });
            }}>{w.open ? "Only allow listed players" : "Open to anyone"}</button>
          </div>
        </section>
      )}
    </div>
  );
}

function Backups({ w, busy, run, ask }: { w: World; busy: boolean; run: Run; ask: Ask }) {
  async function restore(b: Backup) {
    if (await ask({
      title: `Restore ${w.name} to ${fmtStamp(b.stamp)}?`, confirm: "Restore", danger: true,
      body: (
        <>
          <p>Everything since then is replaced.{!w.hardcore && " If the current world is readable it is saved as a safety backup first."}</p>
          {isUp(w) && <p>Everyone online is kicked.</p>}
        </>
      ),
    })) run(`restore ${w.name}`, `worlds/${w.name}/restore`, { backup: b.file });
  }
  return (
    <div className="tab-body">
      <div className="row-actions">
        <button className="btn primary" disabled={busy} onClick={() => run(`backup ${w.name}`, `worlds/${w.name}/backup`)}>Back up now</button>
        <span className="muted">
          {w.cloud
            ? `Uploaded to OneDrive. ${w.cloud.versions ? `Keeps ${w.cloud.versions} older versions.` : "A single copy, no history."}`
            : `${isUp(w) ? "The world stops for a moment while it is copied. " : ""}Backups are kept on the same disk as the server.`}
        </span>
      </div>
      {w.cloud?.pending && <p className="muted">A copy is uploading to OneDrive…</p>}
      {w.cloud?.error && <p className="error">{w.cloud.error}</p>}
      {w.cloud?.restore_blocked && (w.backups?.length ?? 0) > 0 && <p className="muted">Restore is off: {w.cloud.restore_blocked}.</p>}
      {(w.backups?.length ?? 0) === 0 ? (
        <p className="muted">No backups yet.</p>
      ) : (
        <ul className="list">
          {w.backups?.map((b) => (
            <li key={b.file}>
              <span>{fmtStamp(b.stamp)} <span className="muted">({b.kind}, {(b.size / 1048576).toFixed(1)} MB)</span></span>
              <button className="btn small" disabled={busy || !!w.cloud?.restore_blocked} onClick={() => restore(b)}>Restore</button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Logs({ name }: { name: string }) {
  const [lines, setLines] = useState<string[] | null>(null);
  useEffect(() => {
    let alive = true;
    const load = async () => {
      const r = await api(`worlds/${name}/logs?lines=100`).catch(() => null);
      if (alive && r?.ok) setLines(r.data.data.lines);
    };
    const first = setTimeout(load, 0);
    const t = setInterval(load, 6000);
    return () => { alive = false; clearTimeout(first); clearInterval(t); };
  }, [name]);
  return (
    <div className="tab-body">
      <pre className="logs">{lines === null ? "Loading…" : lines.join("\n") || "No log lines yet."}</pre>
    </div>
  );
}
