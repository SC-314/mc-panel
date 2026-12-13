"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { api, isUp, sleep, type Activity, type ModeInfo, type Run, type World } from "./client";
import ModePanel from "./mode-panel";
import NewWorld from "./new-world";
import OneDrivePanel from "./onedrive-panel";
import { useConfirm } from "./ui";
import WorldCard from "./world-card";

export default function Dashboard({ host }: { host: string }) {
  const [worlds, setWorlds] = useState<World[] | null>(null);
  const [info, setInfo] = useState<ModeInfo | null>(null);
  const [error, setError] = useState("");
  const [activity, setActivity] = useState<Activity[]>([]);
  const [view, setView] = useState<"list" | "new">("list");
  const [ask, dialog] = useConfirm();
  const seq = useRef(0);

  const refresh = useCallback(async () => {
    try {
      const r = await api("worlds");
      if (r.ok) {
        setWorlds(r.data.data.worlds);
        setInfo(r.data.data.mode);
        setError("");
      } else {
        setError(r.data.error ?? "request failed");
      }
    } catch {
      /* redirected to /login, or the panel itself is unreachable */
    }
  }, []);

  useEffect(() => {
    const first = setTimeout(refresh, 0);
    const t = setInterval(refresh, 6000);
    return () => { clearTimeout(first); clearInterval(t); };
  }, [refresh]);

  const busy = activity.some((a) => a.status === "running");
  const running = worlds?.filter(isUp).length ?? 0;

  const run: Run = async (label, path, body = {}) => {
    const key = `job-${++seq.current}`;
    const set = (patch: Partial<Activity>) =>
      setActivity((a) => a.map((x) => (x.key === key ? { ...x, ...patch } : x)));
    setActivity((a) => [{ key, label, status: "running" as const }, ...a].slice(0, 5));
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
      if (job?.status === "done") { set({ status: "done" }); refresh(); return true; }
      if (job?.status === "failed") { set({ status: "failed", error: job.error }); refresh(); return false; }
    }
    set({ status: "failed", error: "timed out waiting for the job" });
    return false;
  };

  async function signOut() {
    await fetch("/api/logout", { method: "POST" }).catch(() => null);
    window.location.href = "/login";
  }

  return (
    <main>
      <header className="top">
        <h1>Worlds</h1>
        <div className="inline">
          {view === "list" && info && <button className="btn primary" onClick={() => setView("new")}>New world</button>}
          <button className="btn" onClick={signOut}>Sign out</button>
        </div>
      </header>

      {error && <p className="banner error">{error}</p>}
      {!error && (worlds === null || info === null) && <p className="muted">Loading…</p>}

      {worlds && info && view === "new" && (
        <NewWorld info={info} running={running} busy={busy} run={run}
          onDone={() => setView("list")} onCancel={() => setView("list")} />
      )}

      {worlds && info && view === "list" && (
        <>
          <OneDrivePanel />
          <ModePanel info={info} worlds={worlds} busy={busy} run={run} ask={ask} />
          {worlds.length === 0 ? (
            <section className="empty">
              <h2>No worlds yet</h2>
              <p className="muted">A world is its own Minecraft server, with its own rules, players and address.</p>
              <button className="btn primary" onClick={() => setView("new")}>Create your first world</button>
            </section>
          ) : (
            <div className="worlds">
              {worlds.map((w) => (
                <WorldCard key={w.name} w={w} info={info} running={running} busy={busy} host={host} run={run} ask={ask} />
              ))}
            </div>
          )}
        </>
      )}

      {activity.length > 0 && (
        <aside className="toasts" aria-live="polite">
          {activity.map((a) => (
            <div key={a.key} className={`toast ${a.status}`}>
              <span className="toast-text">
                <strong>{a.status === "running" ? "Working" : a.status === "done" ? "Done" : "Failed"}</strong> {a.label}
                {a.error && <span className="toast-error">{a.error}</span>}
              </span>
              {a.status !== "running" && (
                <button aria-label="Dismiss" onClick={() => setActivity((x) => x.filter((y) => y.key !== a.key))}>×</button>
              )}
            </div>
          ))}
        </aside>
      )}
      {dialog}
    </main>
  );
}
