"use client";

import { useCallback, useEffect, useState } from "react";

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
  memory_mb: number | null;
  uptime_s: number | null;
  last_backup: string | null;
};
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
        "Rules and the access type cannot be changed after creation. Create this world?",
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
        allow_backups: form.allow_backups,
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
                {w.hardcore ? "hardcore" : w.difficulty}, updates {w.allow_updates ? "on" : "off"}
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
          Rules are fixed at creation, except what the access type allows. Creative mode and commands are never available.
          {running >= maxRunning && ` ${maxRunning} worlds are already running; stop one first.`}
        </p>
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
          <select value={form.difficulty} onChange={(e) => setForm({ ...form, difficulty: e.target.value })}>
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
          Whitelisted players (comma separated)
          <input
            value={form.players}
            placeholder="player1, player2"
            onChange={(e) => setForm({ ...form, players: e.target.value })}
            required
          />
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={form.hardcore}
            onChange={(e) => setForm({ ...form, hardcore: e.target.checked })}
          />
          Hardcore (forces hard difficulty)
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
            checked={form.allow_backups}
            onChange={(e) => setForm({ ...form, allow_backups: e.target.checked })}
          />
          Allow backups
        </label>
        <button disabled={busy || running >= maxRunning}>Create and start</button>
      </form>
    </main>
  );
}