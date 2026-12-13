"use client";

import { useState } from "react";
import { BACKUP_KEYS, DEFAULTS, FIELDS, LOCKED_GROUPS, PRESETS, PRESET_BLURBS, TUNABLE_KEYS, type Field, type Settings, type Value } from "@/lib/settings";
import { changedSettings, type Access, type ModeInfo, type Run } from "./client";
import { ChipInput, SettingField } from "./ui";

const STEPS = ["Start", "Rules", "Players", "Details", "Review"];
const FIELD = (k: string) => FIELDS.find((f) => f.key === k)!;
const ACCESS: { value: Access; label: string; help: string }[] = [
  { value: "locked", label: "Fixed list", help: "Only the players you list now, forever." },
  { value: "editable", label: "Editable list", help: "Only listed players. You can change the list later." },
  { value: "flex", label: "List or open", help: "Switch between your list and anyone at any time." },
];

type Form = {
  name: string; difficulty: string; hardcore: boolean; players: string[]; access: Access; open: boolean;
  allow_updates: boolean; allow_backups: boolean; settings: Settings;
};

function fieldError(f: Field, v: Value): string | null {
  if (f.type === "int") {
    if (typeof v !== "number" || !Number.isInteger(v)) return `${f.label}: enter a whole number`;
    if (v < f.min || v > f.max) return `${f.label}: must be ${f.min} to ${f.max}`;
  }
  if (f.type === "text" && !new RegExp(`^(${f.pattern})$`).test(String(v))) return `${f.label}: contains characters that aren’t allowed`;
  return null;
}

function stepErrors(step: number, f: Form): string[] {
  if (step === 0 && !/^[a-z0-9-]{1,24}$/.test(f.name)) return ["Name the world with lowercase letters, numbers and dashes, up to 24 characters."];
  if (step === 2 && f.players.length === 0 && !(f.access === "flex" && f.open)) return ["Add at least one player, or choose “List or open” and start it open."];
  if (step === 1 || step === 3) {
    return FIELDS.map((x) => fieldError(x, f.settings[x.key])).filter((e): e is string => e !== null);
  }
  return [];
}

export default function NewWorld({ info, running, busy, run, onDone, onCancel }: {
  info: ModeInfo; running: number; busy: boolean; run: Run; onDone: () => void; onCancel: () => void;
}) {
  const [step, setStep] = useState(0);
  const [creating, setCreating] = useState(false);
  const [failed, setFailed] = useState(false);
  const [preset, setPreset] = useState("Vanilla survival");
  const [f, setF] = useState<Form>({
    name: "", difficulty: "normal", hardcore: false, players: [], access: "editable", open: false,
    allow_updates: true, allow_backups: false, settings: { ...DEFAULTS },
  });
  const set = (patch: Partial<Form>) => setF((p) => ({ ...p, ...patch }));
  const setting = (k: string, v: Value) => setF((p) => ({ ...p, settings: { ...p.settings, [k]: v } }));
  const errors = stepErrors(step, f);
  const full = running >= info.max_running;
  const cloud = f.settings.backup_dest === "onedrive";
  const backups: "off" | "local" | "onedrive" = !f.allow_backups ? "off" : cloud ? "onedrive" : f.hardcore ? "off" : "local";

  function chooseBackups(where: string) {
    setF((p) => ({
      ...p, allow_backups: where !== "off",
      settings: {
        ...p.settings,
        backup_dest: where === "off" ? p.settings.backup_dest : where,
        backup_hours: where === "onedrive" ? 1 : where === "local" ? 24 : p.settings.backup_hours,
      },
    }));
  }

  function applyPreset(label: string) {
    const p = PRESETS.find((x) => x.label === label)!;
    setPreset(label);
    setF((prev) => ({
      ...prev, difficulty: p.difficulty, hardcore: p.hardcore,
      allow_backups: prev.allow_backups && (!p.hardcore || prev.settings.backup_dest === "onedrive"),
      settings: { ...DEFAULTS, ...p.settings, ...Object.fromEntries(BACKUP_KEYS.map((k) => [k, prev.settings[k]])) },
    }));
  }

  function setHardcore(on: boolean) {
    setF((p) => ({
      ...p, hardcore: on, allow_backups: p.allow_backups && (!on || p.settings.backup_dest === "onedrive"),
      settings: on ? { ...p.settings, gamemode: "survival", cheats: false } : p.settings,
    }));
  }

  async function create() {
    setCreating(true);
    setFailed(false);
    const ok = await run(`create ${f.name}`, "worlds", {
      name: f.name,
      rules: {
        difficulty: f.hardcore ? "hard" : f.difficulty, hardcore: f.hardcore, players: f.players, access: f.access,
        open: f.access === "flex" && f.open, allow_updates: f.allow_updates,
        allow_backups: backups !== "off",
        settings: f.hardcore ? { ...f.settings, backup_versions: 0, backup_on_death: true } : f.settings,
      },
    });
    setCreating(false);
    if (ok) onDone(); else setFailed(true);
  }

  const lockedRules = changedSettings(Object.fromEntries(
    Object.entries(f.settings).filter(([k]) => !TUNABLE_KEYS.includes(k) && !BACKUP_KEYS.includes(k) && !["gamemode", "cheats"].includes(k))));

  return (
    <div className="wizard">
      <aside className="steps" aria-label="Steps">
        <ol>
          {STEPS.map((s, i) => (
            <li key={s} className={i === step ? "now" : i < step ? "past" : ""}>
              <button type="button" disabled={i > step} onClick={() => setStep(i)}>
                <span className="num">{i + 1}</span>{s}
              </button>
            </li>
          ))}
        </ol>
        <button className="btn" onClick={onCancel}>Cancel</button>
      </aside>

      <section className="wizard-main">
        {step === 0 && (
          <div className="stack">
            <h2>Name your world and pick a starting point</h2>
            <label className="field">
              <span className="field-label">World name</span>
              <input value={f.name} autoFocus maxLength={24} placeholder="my-world" onChange={(e) => set({ name: e.target.value })} />
              <small>Lowercase letters, numbers and dashes. This can’t be changed later.</small>
            </label>
            <div className="tiles" role="radiogroup" aria-label="Starting point">
              {PRESETS.map((p) => (
                <button key={p.label} type="button" role="radio" aria-checked={preset === p.label}
                  className={preset === p.label ? "tile on" : "tile"} onClick={() => applyPreset(p.label)}>
                  <strong>{p.label}</strong>
                  <span>{PRESET_BLURBS[p.label]}</span>
                </button>
              ))}
            </div>
            <p className="muted">You can adjust everything in the next steps.</p>
          </div>
        )}

        {step === 1 && (
          <div className="stack">
            <h2>Rules</h2>
            <p className="lock-note">Locked forever once the world exists</p>
            <div className="fields">
              <label className="field">
                <span className="field-label">Difficulty</span>
                <select value={f.hardcore ? "hard" : f.difficulty} disabled={f.hardcore} onChange={(e) => set({ difficulty: e.target.value })}>
                  {["peaceful", "easy", "normal", "hard"].map((d) => <option key={d}>{d}</option>)}
                </select>
                {f.hardcore && <small>Hardcore is always hard.</small>}
              </label>
              <SettingField field={FIELD("gamemode")} value={f.settings.gamemode} disabled={f.hardcore}
                note={f.hardcore ? "Hardcore is always survival." : undefined}
                onChange={(v) => setting("gamemode", v)} />
            </div>
            <div className="stack tight">
              <label className="switch">
                <input type="checkbox" role="switch" checked={f.hardcore} onChange={(e) => setHardcore(e.target.checked)} />
                <span className="track" aria-hidden />
                <span className="switch-text">
                  Hardcore
                  <small>One life. Dead players stay spectators and can’t be revived. Turns off cheats.</small>
                </span>
              </label>
              <SettingField field={FIELD("cheats")} value={f.settings.cheats} disabled={f.hardcore}
                note={f.hardcore ? "Not available in hardcore." : "Listed players can use commands like /gamemode and /give. Works in survival too."}
                onChange={(v) => setting("cheats", v)} />
              <label className="switch">
                <input type="checkbox" role="switch" checked={f.allow_updates} onChange={(e) => set({ allow_updates: e.target.checked })} />
                <span className="track" aria-hidden />
                <span className="switch-text">Allow Minecraft updates<small>You can update the server from the panel. Turn off to stay on today’s version.</small></span>
              </label>
            </div>
            <h3>Backups</h3>
            <label className="field">
              <span className="field-label">How backups are managed</span>
              <select value={backups} onChange={(e) => chooseBackups(e.target.value)}>
                <option value="off">No backups</option>
                {!f.hardcore && <option value="local">On this server</option>}
                <option value="onedrive">OneDrive, one file per world</option>
              </select>
              <small>
                {backups === "onedrive"
                  ? f.hardcore
                    ? "One copy with no history. It can only be restored if the world files are damaged."
                    : "Uploaded while the world keeps running. Link OneDrive on the main page first."
                  : backups === "local"
                    ? "Kept on the same disk as the server. The world stops for a moment while it is copied."
                    : f.hardcore ? "Hardcore worlds can only be backed up to OneDrive." : "Nothing is backed up."}
              </small>
            </label>
            {backups !== "off" && (
              <div className="fields">
                <SettingField field={FIELD("backup_hours")} value={f.settings.backup_hours} onChange={(v) => setting("backup_hours", v)} />
                {backups === "onedrive" && (
                  <>
                    <SettingField field={FIELD("backup_versions")} value={f.hardcore ? 0 : f.settings.backup_versions}
                      disabled={f.hardcore} note={f.hardcore ? "Always 0 in hardcore." : undefined}
                      onChange={(v) => setting("backup_versions", v)} />
                    <SettingField field={FIELD("backup_on_death")} value={f.hardcore || f.settings.backup_on_death}
                      disabled={f.hardcore} note={f.hardcore ? "Always on in hardcore." : undefined}
                      onChange={(v) => setting("backup_on_death", v)} />
                    <SettingField field={FIELD("backup_on_leave")} value={f.settings.backup_on_leave} onChange={(v) => setting("backup_on_leave", v)} />
                    <SettingField field={FIELD("backup_on_stop")} value={f.settings.backup_on_stop} onChange={(v) => setting("backup_on_stop", v)} />
                  </>
                )}
              </div>
            )}
          </div>
        )}

        {step === 2 && (
          <div className="stack">
            <h2>Who can join</h2>
            <p className="lock-note">The type is locked forever. The list itself can change if the type allows it.</p>
            <div className="tiles" role="radiogroup" aria-label="Access">
              {ACCESS.map((a) => (
                <button key={a.value} type="button" role="radio" aria-checked={f.access === a.value}
                  className={f.access === a.value ? "tile on" : "tile"} onClick={() => set({ access: a.value })}>
                  <strong>{a.label}</strong><span>{a.help}</span>
                </button>
              ))}
            </div>
            {f.access === "flex" && (
              <label className="switch">
                <input type="checkbox" role="switch" checked={f.open} onChange={(e) => set({ open: e.target.checked })} />
                <span className="track" aria-hidden />
                <span className="switch-text">Start open to anyone<small>You can close it to your list later.</small></span>
              </label>
            )}
            <div className="stack tight">
              <span className="field-label">Players{f.access === "flex" && f.open ? " (optional while open)" : ""}</span>
              <ChipInput value={f.players} onChange={(players) => set({ players })} />
            </div>
          </div>
        )}

        {step === 3 && (
          <div className="stack">
            <h2>World and gameplay details</h2>
            <p className="lock-note">Everything in these groups is locked forever</p>
            {LOCKED_GROUPS.map((g, i) => (
              <details className="group" key={g.title} open={i === 0}>
                <summary>{g.title}</summary>
                <div className="fields">
                  {g.fields.map((x) => <SettingField key={x.key} field={x} value={f.settings[x.key]} onChange={(v) => setting(x.key, v)} />)}
                </div>
              </details>
            ))}
            <p className="free-note">Changeable later from the Performance tab</p>
            <div className="fields">
              {TUNABLE_KEYS.map((k) => <SettingField key={k} field={FIELD(k)} value={f.settings[k]} onChange={(v) => setting(k, v)} />)}
            </div>
          </div>
        )}

        {step === 4 && (
          <div className="stack">
            <h2>Review {f.name}</h2>
            <p className="lock-note">Locked forever</p>
            <dl className="facts">
              <dt>Difficulty</dt><dd>{f.hardcore ? "Hardcore (hard)" : f.difficulty}</dd>
              <dt>Game mode</dt><dd>{String(f.settings.gamemode)}</dd>
              <dt>Cheats</dt><dd>{f.settings.cheats ? "On for listed players" : "Off"}</dd>
              <dt>Access</dt><dd>{ACCESS.find((a) => a.value === f.access)!.label}{f.access === "flex" && f.open ? ", starts open" : ""}</dd>
              <dt>Players</dt><dd>{f.players.join(", ") || "none"}</dd>
              <dt>Updates</dt><dd>{f.allow_updates ? "Allowed" : "Off"}</dd>
              <dt>Backups</dt>
              <dd>
                {backups === "off" ? "Off" : [
                  backups === "onedrive" ? "OneDrive" : "On this server",
                  f.settings.backup_hours ? `every ${f.settings.backup_hours} h` : "no timer",
                  ...(backups === "onedrive" ? [
                    `${f.hardcore ? 0 : f.settings.backup_versions} older versions`,
                    f.hardcore || f.settings.backup_on_death ? "on death" : "",
                    f.settings.backup_on_leave ? "when everyone leaves" : "",
                    f.settings.backup_on_stop ? "on stop" : "",
                  ] : []),
                ].filter(Boolean).join(", ")}
              </dd>
            </dl>
            {lockedRules.length > 0 && (
              <details open><summary>{lockedRules.length} other rules differ from vanilla</summary><ul className="plain">{lockedRules.map((l) => <li key={l}>{l}</li>)}</ul></details>
            )}
            <p className="free-note">Changeable later</p>
            <dl className="facts">
              <dt>Max players</dt><dd>{String(f.settings.max_players)}</dd>
              <dt>View distance</dt><dd>{String(f.settings.view_distance)}{f.settings.auto_view ? `, auto up to ${f.settings.auto_view_max}` : ""}</dd>
              <dt>Simulation distance</dt><dd>{String(f.settings.simulation_distance)}</dd>
            </dl>
          </div>
        )}

        {errors.length > 0 && <ul className="error plain">{errors.map((e) => <li key={e}>{e}</li>)}</ul>}
        {failed && <p className="error">Creating the world failed. The reason is in the message at the bottom right. Fix it and try again.</p>}

        <div className="wizard-nav">
          <button className="btn" disabled={step === 0 || creating} onClick={() => setStep(step - 1)}>Back</button>
          {step < STEPS.length - 1 ? (
            <button className="btn primary" disabled={errors.length > 0} onClick={() => setStep(step + 1)}>Next</button>
          ) : (
            <>
              {full && <span className="muted">{info.max_running === 1 ? "Single server mode: stop the running world first." : `${info.max_running} worlds are already running. Stop one first.`}</span>}
              <button className="btn primary" disabled={busy || creating || full} onClick={create}>
                {creating ? "Creating…" : "Create and start"}
              </button>
            </>
          )}
        </div>
      </section>
    </div>
  );
}
