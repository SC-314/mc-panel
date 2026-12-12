"use client";

import { useState } from "react";

export default function Login() {
  const [pin, setPin] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    const res = await fetch("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pin }),
    }).catch(() => null);
    if (res?.ok) {
      window.location.href = "/";
      return;
    }
    setError(
      res?.status === 401 ? "Wrong PIN."
        : res?.status === 429 ? "Too many tries. Wait 15 minutes."
        : "Something went wrong.",
    );
    setPin("");
    setBusy(false);
  }

  return (
    <main className="narrow">
      <form className="card" onSubmit={submit}>
        <h1>Sign in</h1>
        <label>
          PIN
          <input
            type="password"
            inputMode="numeric"
            autoFocus
            maxLength={20}
            value={pin}
            onChange={(e) => setPin(e.target.value)}
            required
          />
        </label>
        {error && <p className="error">{error}</p>}
        <button disabled={busy}>{busy ? "Checking…" : "Sign in"}</button>
      </form>
    </main>
  );
}