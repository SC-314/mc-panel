"use client";

import { useCallback, useEffect, useState } from "react";
import { DEFAULTS, FIELDS, GROUPS, PRESETS, type Field, type Settings, type Value } from "@/lib/settings";

type Access = "locked" | "editable" | "flex";
const ACCESS: { value: Access; label: string; help: string }[] = [
  { value: "locked", label: "Locked list", help: "The players you list now are final." },
  { value: "editable", label: "Editable list", help: "You can add and remove players later." },
  { value: "flex", label: "Open or list", help: "Switch between anyone and your list at any time, and edit the list." },
];
type World = {
  name: string;
  state: string;
  substate: string;
  port: number | null;
  version: string | null;
  difficulty: string | null;
  hardcore: boolean | null;
  players: string[];
  access: Access;
  open: boolean;
  allow_updates: boolean;
  allow_backups: boolean;
  settings?: Settings;
  backups?: Backup[];
  memory_mb: number | null;
  uptime_s: number | null;
  last_backup: string | null;
};
type Backup = { file: string; stamp: string; kind: string; size: number };
type Activity = { key: string; label: string; status: "running" | "done" | "failed"; error?: string };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Resp = { ok: boolean; status: number; data: any };

async function api(path: string, init?: RequestInit): Promise<Resp> {
  const res = await fetch(`/api/mc/${path}`, {
    ...init,
    headers: { "Content-Type": "application/json" },
    cache: "no-store",
  });
  if (res.status === 401) {
    window.location.href = "/login";
    throw new Error("signed out");
  }
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const isUp = (w: World) => w.state === "active" || w.state === "activating";
const fmtDate = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : "never");
function fmtUptime(s: number | null) {
  if (s === null) return "-";
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
}

function changedSettings(s: Settings = {}) {
  return FIELDS.filter((f) => f.key in s && s[f.key] !== f.def).map((f) => {
    const v = s[f.key];
    return `${f.label}: ${v === true ? "on" : v === false ? "off" : v}`;
  });
}

function SettingInput({ field: f, value, locked, onChange }: {
  field: Field; value: Value; locked: boolean; onChange: (v: Value) => void;
}) {
  if (f.type === "bool") {
    return (
      <label className="check">
        <input type="checkbox" checked={value as boolean} onChange={(e) => onChange(e.target.checked)} />
        {f.label}
      </label>
    );
  }
  return (
    <label>
      {f.label}
      {f.type === "choice" ? (
        <select value={value as string} disabled={locked} onChange={(e) => onChange(e.target.value)}>
          {f.options.map((o) => (
            <option key={o} value={o}>{o.replaceAll("_", " ")}</option>
          ))}
        </select>
      ) : f.type === "int" ? (
        <input type="number" min={f.min} max={f.max} step={1} required value={value as number}
          onChange={(e) => onChange(e.target.value === "" ? "" : Number(e.target.value))} />
      ) : (
        <input value={value as string} maxLength={f.max} pattern={f.pattern}
          onChange={(e) => onChange(e.target.value)} />
      )}
    </label>
  );
}

const fmtStamp = (s: string) =>
  fmtDate(s.replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, "$1-$2-$3T$4:$5:$6Z"));

export default function Dashboard({ host }: { host: string }) {
  const [worlds, setWorlds] = useState<World[] | null>(null);
  const [maxRunning, setMaxRunning] = useState(2);
  const [error, setError] = useState("");
  const [activity, setActivity] = useState<Activity[]>([]);
  const [logsFor, setLogsFor] = useState<string | null>(null);
  const [logs, setLogs] = useState<string[]>([]);
  const [form, setForm] = useState({
    name: "",
    difficulty: "normal",
    hardcore: false,
    players: "",
    access: "editable" as Access,
    open: false,
    allow_updates: true,
    allow_backups: false,
    settings: DEFAULTS,
  });

  const refresh = useCallback(async () => {
    try {
      const r = await api("worlds");
      if (r.ok) {
        setWorlds(r.data.data.worlds);
        setMaxRunning(r.data.data.max_running);
        setError("");
      } else {
        setError(r.data.error ?? "request failed");
      }
    } catch {
      /* redirected to /login, or the panel itself is unreachable */
    }
  }, []);

  useEffect(() => {
    refresh();
    const t = setInterval(refresh, 6000);
    return () => clearInterval(t);
  }, [refresh]);

  useEffect(() => {
    if (!logsFor) return;
    let alive = true;
    const load = async () => {
      const r = await api(`worlds/${logsFor}/logs?lines=100`).catch(() => null);
      if (alive && r?.ok) setLogs(r.data.data.lines);
    };
    load();
    const t = setInterval(load, 6000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [logsFor]);

  const busy = activity.some((a) => a.status === "running");
  const running = worlds?.filter(isUp).length ?? 0;

  async function run(label: string, path: string, body: object = {}): Promise<boolean> {
    const key = `${Date.now()}-${Math.random()}`;
    const set = (patch: Partial<Activity>) =>
      setActivity((a) => a.map((x) => (x.key === key ? { ...x, ...patch } : x)));
    setActivity((a) => [{ key, label, status: "running" as const }, ...a].slice(0, 8));
    const r = await api(path, { method: "POST", body: JSON.stringify(body) }).catch(() => null);
    if (!r || !r.ok) {
      set({ status: "failed", error: r?.data?.error ?? "request failed" });
      return false;
    }
    const id: string = r.data.job;
    for (let i = 0; i < 300; i++) {
      await sleep(2000);
      const j = await api(`jobs/${id}`).catch(() => null);
      if (j?.status === 404) {
        set({ status: "failed", error: "job lost (server restarted?)" });
        refresh();
        return false;
      }
      const job = j?.data?.job;
      if (job?.status === "done") {
        set({ status: "done" });
        refresh();
        return true;
      }
      if (job?.status === "failed") {
        set({ status: "failed", error: job.error });
        refresh();
        return false;
      }
    }
    set({ status: "failed", error: "timed out waiting for the job" });
    return false;
  }

  async function create(e: React.FormEvent) {
    e.preventDefault();
    if (
      !window.confirm(
        `These settings are LOCKED forever once the world exists:\n\n` +
          [`Difficulty: ${form.hardcore ? "HARDCORE" : form.difficulty}`, ...changedSettings(form.settings)].join("\n") +
          "\n\nCreate this world?",
      )
    )
      return;
    const players = form.players.split(",").map((p) => p.trim()).filter(Boolean);
    const ok = await run(`create ${form.name}`, "worlds", {
      name: form.name,
      rules: {
        difficulty: form.difficulty,
        hardcore: form.hardcore,
        players,
        access: form.access,
        open: form.access === "flex" && form.open,
        allow_updates: form.allow_updates,
        allow_backups: form.allow_backups && !form.hardcore,
        settings: form.settings,
      },
    });
    if (ok) setForm({ ...form, name: "", players: "" });
  }

  function del(name: string) {
    const typed = window.prompt(
      `This permanently deletes "${name}" and its backups.\nType the world name to confirm.`,
    );
    if (typed === name) run(`delete ${name}`, `worlds/${name}/delete`, { confirm: name });
  }

  function editPlayers(w: World) {
    const typed = window.prompt(
      `Whitelist for "${w.name}" (comma separated, replaces the current list).\n` +
        (isUp(w) ? "The world is running and will restart, kicking everyone online." : ""),
      w.players.join(", "),
    );
    if (typed === null) return;
    const players = typed.split(",").map((p) => p.trim()).filter(Boolean);
    if (players.length === 0) return;
    run(`players ${w.name} → ${players.join(", ")}`, `worlds/${w.name}/players`, { players });
  }

  function setOpen(w: World, open: boolean) {
    const warning = isUp(w) ? " The world will restart, kicking everyone online." : "";
    const question = open ? `Let ANYONE join "${w.name}"?` : `Only allow listed players on "${w.name}"?`;
    if (!window.confirm(question + warning)) return;
    run(`${open ? "open" : "close"} ${w.name}`, `worlds/${w.name}/access`, { open });
  }

  function restore(w: World, b: Backup) {
    const question =
      `Put "${w.name}" back to how it was at ${fmtStamp(b.stamp)}?\n\n` +
      "Everything since then is replaced. The current world is saved as a safety backup first." +
      (isUp(w) ? "\nEveryone online will be kicked." : "");
    if (window.confirm(question)) run(`restore ${w.name}`, `worlds/${w.name}/restore`, { backup: b.file });
  }

  function toggleLogs(name: string) {
    setLogs([]);
    setLogsFor(logsFor === name ? null : name);
  }

  async function signOut() {
    await fetch("/api/logout", { method: "POST" }).catch(() => null);
    window.location.href = "/login";
  }

  return (
    <main>
      <header>
        <h1>Worlds</h1>
        <button className="ghost" onClick={signOut}>
          Sign out
        </button>
      </header>
      {error && <p className="error">{error}</p>}
      {worlds === null && !error && <p className="muted">Loading…</p>}
      {worlds?.length === 0 && <p className="muted">No worlds yet.</p>}

      <div className="grid">
        {worlds?.map((w) => (
          <section className="card" key={w.name}>
            <div className="row">
              <h2>{w.name}</h2>
              <span className={`badge ${isUp(w) ? "up" : w.state === "failed" ? "bad" : ""}`}>
                {w.state}
              </span>
            </div>
            <dl>
              <dt>Join</dt>
              <dd>
                {host}:{w.port}
              </dd>
              <dt>Version</dt>
              <dd>{w.version}</dd>
              <dt>Players</dt>
              <dd>
                {w.open ? "anyone can join" : w.players.join(", ")}
                {w.access === "locked" && " (locked)"}
              </dd>
              <dt>Memory</dt>
              <dd>{w.memory_mb === null ? "-" : `${w.memory_mb} MB`}</dd>
              <dt>Uptime</dt>
              <dd>{fmtUptime(w.uptime_s)}</dd>
              <dt>Last backup</dt>
              <dd>{w.allow_backups ? fmtDate(w.last_backup) : "disabled"}</dd>
              <dt>Rules</dt>
              <dd>
                {w.hardcore ? "hardcore" : w.difficulty}, {String(w.settings?.gamemode ?? "survival")}, updates{" "}
                {w.allow_updates ? "on" : "off"}
                {changedSettings(w.settings).length > 0 && (
                  <details>
                    <summary>{changedSettings(w.settings).length} custom settings</summary>
                    {changedSettings(w.settings).map((line) => (
                      <div key={line}>{line}</div>
                    ))}
                  </details>
                )}
              </dd>
            </dl>
            <div className="actions">
              {isUp(w) ? (
                <>
                  <button disabled={busy} onClick={() => run(`stop ${w.name}`, `worlds/${w.name}/stop`)}>
                    Stop
                  </button>
                  <button disabled={busy} onClick={() => run(`restart ${w.name}`, `worlds/${w.name}/restart`)}>
                    Restart
                  </button>
                </>
              ) : (
                <button
                  disabled={busy || running >= maxRunning}
                  onClick={() => run(`start ${w.name}`, `worlds/${w.name}/start`)}
                >
                  Start
                </button>
              )}
              <button
                disabled={busy || !w.allow_updates}
                onClick={() => run(`update ${w.name}`, `worlds/${w.name}/update`)}
              >
                Update
              </button>
              <button
                disabled={busy || !w.allow_backups}
                onClick={() => run(`backup ${w.name}`, `worlds/${w.name}/backup`)}
              >
                Backup
              </button>
              <button disabled={busy || w.access === "locked"} onClick={() => editPlayers(w)}>
                Players
              </button>
              {w.access === "flex" && (
                <button disabled={busy} onClick={() => setOpen(w, !w.open)}>
                  {w.open ? "Only listed players" : "Open to anyone"}
                </button>
              )}
              <button onClick={() => toggleLogs(w.name)}>Logs</button>
              <button className="danger" disabled={busy} onClick={() => del(w.name)}>
                Delete
              </button>
            </div>
            {w.allow_backups && (
              <details>
                <summary>Backups ({w.backups?.length ?? 0})</summary>
                {w.backups?.map((b) => (
                  <div className="row backup" key={b.file}>
                    <span>
                      {fmtStamp(b.stamp)} · {b.kind} · {(b.size / 1048576).toFixed(1)} MB
                    </span>
                    <button className="ghost" disabled={busy} onClick={() => restore(w, b)}>
                      Restore
                    </button>
                  </div>
                ))}
              </details>
            )}
            {logsFor === w.name && <pre className="logs">{logs.join("\n") || "(no log lines)"}</pre>}
          </section>
        ))}
      </div>

      {activity.length > 0 && (
        <section className="card">
          <h2>Activity</h2>
          <ul className="activity">
            {activity.map((a) => (
              <li key={a.key}>
                <span className={`badge ${a.status === "done" ? "up" : a.status === "failed" ? "bad" : ""}`}>
                  {a.status}
                </span>{" "}
                {a.label}
                {a.error && <span className="error"> {a.error}</span>}
              </li>
            ))}
          </ul>
        </section>
      )}

      <form className="card" onSubmit={create}>
        <h2>New world</h2>
        <p className="muted">
          Rules are fixed at creation, Everything here is locked once the world is created; only the player list can change, if the access type allows it. Commands only exist in creative worlds with cheats on.
          {running >= maxRunning && ` ${maxRunning} worlds are already running; stop one first.`}
        </p>
        <div className="actions">
          {PRESETS.map((p) => (
            <button type="button" className="ghost" key={p.label}
              onClick={() => setForm({ ...form, difficulty: p.difficulty, hardcore: p.hardcore, settings: { ...DEFAULTS, ...p.settings } })}>
              {p.label}
            </button>
          ))}
        </div>
        <label>
          Name
          <input
            value={form.name}
            pattern="[a-z0-9-]{1,24}"
            title="lowercase letters, digits and dashes, up to 24"
            onChange={(e) => setForm({ ...form, name: e.target.value })}
            required
          />
        </label>
        <label>
          Difficulty
          <select value={form.hardcore ? "hard" : form.difficulty} disabled={form.hardcore} onChange={(e) => setForm({ ...form, difficulty: e.target.value })}>
            <option>peaceful</option>
            <option>easy</option>
            <option>normal</option>
            <option>hard</option>
          </select>
        </label>
        <fieldset className="segmented">
          <legend>Who can join</legend>
          {ACCESS.map((o) => (
            <label key={o.value}>
              <input
                type="radio"
                name="access"
                checked={form.access === o.value}
                onChange={() => setForm({ ...form, access: o.value })}
              />
              <span>{o.label}</span>
            </label>
          ))}
        </fieldset>
        <p className="muted">{ACCESS.find((o) => o.value === form.access)?.help}</p>
        {form.access === "flex" && (
          <label className="check">
            <input
              type="checkbox"
              checked={form.open}
              onChange={(e) => setForm({ ...form, open: e.target.checked })}
            />
            Start open to anyone
          </label>
        )}
        <label>
          Whitelisted players (comma separated){form.access === "flex" && form.open && " - optional"}
          <input
            value={form.players}
            placeholder="player1, player2"
            onChange={(e) => setForm({ ...form, players: e.target.value })}
            required={!(form.access === "flex" && form.open)}
          />
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={form.hardcore}
            onChange={(e) =>
              setForm({
                ...form,
                hardcore: e.target.checked,
                settings: e.target.checked ? { ...form.settings, gamemode: "survival", cheats: false } : form.settings,
              })
            }
          />
          Hardcore (survival, hard difficulty, death is permanent)
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={form.allow_updates}
            onChange={(e) => setForm({ ...form, allow_updates: e.target.checked })}
          />
          Allow updates
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={form.allow_backups && !form.hardcore}
            disabled={form.hardcore}
            onChange={(e) => setForm({ ...form, allow_backups: e.target.checked })}
          />
          Allow backups and restore{form.hardcore && " (not for hardcore: it would revive the dead)"}
        </label>
        {GROUPS.map((g) => (
          <details className="group" key={g.title}>
            <summary>{g.title}</summary>
            <div className="fields">
              {g.fields.map((f) => (
                <SettingInput
                  key={f.key}
                  field={f}
                  value={form.settings[f.key]}
                  locked={f.key === "gamemode" && form.hardcore}
                  onChange={(v) => {
                    const settings = { ...form.settings, [f.key]: v };
                    // picking creative turns cheats on; leaving creative turns them off
                    if (f.key === "gamemode") settings.cheats = v === "creative";
                    if (f.key === "cheats" && settings.gamemode !== "creative") settings.cheats = false;
                    setForm({ ...form, settings });
                  }}
                />
              ))}
            </div>
          </details>
        ))}
        <button disabled={busy || running >= maxRunning}>Create and start</button>
      </form>
    </main>
  );
}