"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { HINTS, type Field, type Value } from "@/lib/settings";

export function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
  }, []);
  return (
    <dialog
      ref={ref}
      className="modal"
      onCancel={(e) => { e.preventDefault(); onClose(); }}
      onClick={(e) => { if (e.target === ref.current) onClose(); }}
    >
      <div className="modal-body">
        <h2>{title}</h2>
        {children}
      </div>
    </dialog>
  );
}

export type ConfirmOptions = {
  title: string;
  body?: ReactNode;
  confirm: string;
  danger?: boolean;
  typeToConfirm?: string;
};
export type Ask = (o: ConfirmOptions) => Promise<boolean>;

function ConfirmDialog({ o, onClose }: { o: ConfirmOptions; onClose: (v: boolean) => void }) {
  const [typed, setTyped] = useState("");
  const blocked = o.typeToConfirm !== undefined && typed !== o.typeToConfirm;
  return (
    <Modal title={o.title} onClose={() => onClose(false)}>
      {o.body && <div className="stack">{o.body}</div>}
      {o.typeToConfirm !== undefined && (
        <label className="field">
          <span className="field-label">Type <strong>{o.typeToConfirm}</strong> to confirm</span>
          <input value={typed} autoFocus onChange={(e) => setTyped(e.target.value)} />
        </label>
      )}
      <div className="modal-actions">
        <button className="btn" onClick={() => onClose(false)}>Cancel</button>
        <button className={o.danger ? "btn danger" : "btn primary"} disabled={blocked} onClick={() => onClose(true)}>
          {o.confirm}
        </button>
      </div>
    </Modal>
  );
}

export function useConfirm() {
  const [opts, setOpts] = useState<ConfirmOptions | null>(null);
  const resolver = useRef<((v: boolean) => void) | null>(null);
  const ask: Ask = useCallback(
    (o) => new Promise<boolean>((res) => { resolver.current = res; setOpts(o); }),
    [],
  );
  const close = (v: boolean) => {
    resolver.current?.(v);
    resolver.current = null;
    setOpts(null);
  };
  return [ask, opts ? <ConfirmDialog key={opts.title} o={opts} onClose={close} /> : null] as const;
}

export function SettingField({ field: f, value, onChange, disabled = false, note }: {
  field: Field; value: Value; onChange: (v: Value) => void; disabled?: boolean; note?: string;
}) {
  const hint = note ?? HINTS[f.key];
  if (f.type === "bool") {
    return (
      <label className={`switch${disabled ? " is-disabled" : ""}`}>
        <input type="checkbox" role="switch" checked={value as boolean} disabled={disabled}
          onChange={(e) => onChange(e.target.checked)} />
        <span className="track" aria-hidden />
        <span className="switch-text">
          {f.label}
          {hint && <small>{hint}</small>}
        </span>
      </label>
    );
  }
  return (
    <label className="field">
      <span className="field-label">{f.label}</span>
      {f.type === "choice" ? (
        <select value={value as string} disabled={disabled} onChange={(e) => onChange(e.target.value)}>
          {f.options.map((o) => <option key={o} value={o}>{o.replaceAll("_", " ")}</option>)}
        </select>
      ) : f.type === "int" ? (
        <input type="number" inputMode="numeric" min={f.min} max={f.max} step={1} value={value as number} disabled={disabled}
          onChange={(e) => onChange(e.target.value === "" ? "" : Number(e.target.value))} />
      ) : (
        <input value={value as string} maxLength={f.max} pattern={f.pattern} disabled={disabled}
          onChange={(e) => onChange(e.target.value)} />
      )}
      {f.type === "int" && <small>{f.min} to {f.max}. {hint}</small>}
      {f.type !== "int" && hint && <small>{hint}</small>}
    </label>
  );
}

const PLAYER = /^[A-Za-z0-9_]{3,16}$/;

export function ChipInput({ value, onChange, disabled = false }: {
  value: string[]; onChange: (v: string[]) => void; disabled?: boolean;
}) {
  const [text, setText] = useState("");
  const [err, setErr] = useState("");
  function add() {
    const names = text.split(/[,\s]+/).filter(Boolean);
    if (names.length === 0) return;
    const bad = names.find((n) => !PLAYER.test(n));
    if (bad) {
      setErr(`"${bad}" is not a valid Minecraft name (3 to 16 letters, numbers or underscores).`);
      return;
    }
    const merged = [...value];
    for (const n of names) if (!merged.some((m) => m.toLowerCase() === n.toLowerCase())) merged.push(n);
    onChange(merged);
    setText("");
    setErr("");
  }
  return (
    <div className="stack tight">
      <div className="chips">
        {value.length === 0 && <span className="muted">No players yet.</span>}
        {value.map((n) => (
          <span className="chip" key={n}>
            {n}
            {!disabled && (
              <button type="button" aria-label={`Remove ${n}`} onClick={() => onChange(value.filter((x) => x !== n))}>×</button>
            )}
          </span>
        ))}
      </div>
      {!disabled && (
        <div className="inline">
          <input value={text} placeholder="Minecraft username" onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" || e.key === ",") { e.preventDefault(); add(); } }} />
          <button type="button" className="btn" onClick={add}>Add</button>
        </div>
      )}
      {err && <p className="error">{err}</p>}
    </div>
  );
}

export function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button type="button" className="btn small" onClick={async () => {
      try { await navigator.clipboard.writeText(text); setDone(true); setTimeout(() => setDone(false), 1500); } catch { /* clipboard blocked */ }
    }}>
      {done ? "Copied" : label}
    </button>
  );
}
