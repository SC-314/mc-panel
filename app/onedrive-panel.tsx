"use client";

import { useCallback, useEffect, useState } from "react";
import { api, type OneDriveStatus } from "./client";

export default function OneDrivePanel() {
  const [status, setStatus] = useState<OneDriveStatus | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const r = await api("onedrive").catch(() => null);
    if (r?.ok) setStatus(r.data.data);
  }, []);

  useEffect(() => {
    const first = setTimeout(load, 0);
    const t = setInterval(load, 8000);
    return () => { clearTimeout(first); clearInterval(t); };
  }, [load]);

  async function link() {
    setBusy(true);
    setError("");
    const r = await api("onedrive/login", { method: "POST", body: "{}" }).catch(() => null);
    if (r?.ok) setStatus(r.data.data);
    else setError(r?.data?.error ?? "request failed");
    setBusy(false);
  }

  if (!status) return null;
  if (status.linked) {
    return <p className="muted small-text">OneDrive linked{status.account && ` to ${status.account}`}. Backups go to the “{status.folder}” folder.</p>;
  }
  return (
    <section className="panel stack tight">
      <h2>OneDrive is not linked</h2>
      {status.login ? (
        <p>
          Open <a href={status.login.url} target="_blank" rel="noreferrer">{status.login.url}</a> and enter{" "}
          <code>{status.login.code}</code>. This updates by itself once you have signed in.
        </p>
      ) : (
        <>
          <p className="muted">Sign in once and the server keeps the sign-in renewed.</p>
          <div className="row-actions"><button className="btn primary" disabled={busy} onClick={link}>Link OneDrive</button></div>
        </>
      )}
      {error && <p className="error">{error}</p>}
    </section>
  );
}
