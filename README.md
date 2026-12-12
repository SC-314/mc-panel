# Locked-Down Minecraft Worlds

A small self-hosted platform for running **tamper-resistant Minecraft worlds** from a web panel. It is built for one purpose: letting people play together on worlds where **nobody, including the host, can cheat**.

> **Status:** personal project, running on an Oracle Cloud free-tier VM.
> Items marked `TODO` need filling in with details from your own setup.

---

## Goals

1. **Cheat-resistant by design.** Once the server is locked down, there is no normal way to change a world's settings, run commands or edit it.
2. **Fair hardcore.** In a hardcore world, dying is permanent. A dead player stays a spectator and cannot be revived by rejoining.
3. **Easy to run.** Create, start, stop and back up worlds from a website. No terminal needed day to day.
4. **Cheap.** Runs on a free-tier ARM VM, with a small website hosted on Vercel.
5. **Hard to undo.** The lockdown deliberately removes the host's own admin access, so the rules can't be quietly bent later.

---

## How it works

```
Players ──► Minecraft server (VM) ◄── launcher (mc-world)
                                          ▲
Browser ──► Website (Vercel) ──HTTPS──► API (VM)
                  uses MC_API_URL + MC_API_KEY
```

| Part | What it does |
|---|---|
| **Website (Vercel)** | The control panel: create worlds, start/stop, manage the whitelist, take backups, spectate dead worlds. |
| **API (on the VM)** | Receives requests from the website. Protected by a secret key (`MC_API_KEY`). Served over HTTPS at a hostname like `143-47-227-105.sslip.io`. |
| **`mc-world`** | The launcher. Creates each world, writes its `server.properties`, and starts and stops the Minecraft process. |
| **`install-api.sh`** | Installs Java if missing, installs the API and launcher, and prints the API address and key. |
| **`lockdown.sh`** | The final step. Removes admin access to the VM so settings can't be changed afterwards. |

---

## Anti-cheat rules

Each world's game mode, difficulty, generation options and game rules are chosen at creation
and then locked. Game rules are applied by a root-owned, immutable datapack. Creative is only
possible if picked at creation, and never in hardcore.

Every world is created with:

- **No operators, commands or command blocks**, except in non-hardcore worlds created with cheats on (survival, adventure or creative). Cheats are never available in hardcore.
- **No RCON.**
- **Player access** is picked at creation: locked list, editable list, or switchable between list and open.
- **Locked config.** `server.properties` files are made immutable (`chattr +i`) so they can't be edited while running.
- **No root, no sudo, no extra groups after lockdown.** SSH login as `ubuntu` with your key still works, but that account has no privileges. Root password login and root SSH are disabled, and the Oracle Cloud Agent is removed.

### Hardcore behaviour

The launcher sets `force-gamemode` to **off for hardcore worlds** and on for normal worlds.

Why: in hardcore, spectator mode is how Minecraft records that a player is dead. Forcing survival on every join would revive dead players the moment they reconnect.

### Known trade-offs

- **Hardcore worlds have no backups or restore**, because restoring could bring a dead player back to life.
- **Backups live on the same disk as the server.** Replacing the boot volume erases them.
- After lockdown, **you cannot fix the server or install a newer Java** without rebuilding the VM.
- Anyone with access to your **Oracle Cloud account** can replace the VM's disk and remove the lock. Protect that account with a strong password and two-factor login.

---

## Setup

### Requirements

- Oracle Cloud VM: Ubuntu 24.04, ARM (`VM.Standard.A1.Flex`), 2 OCPU, 12 GB RAM
- A Vercel project for the website
- An SSH key for the VM
- `TODO`: any domain or DNS setup, if you replace sslip.io

### 1. Install

```bash
git clone https://github.com/YOUR_USERNAME/YOUR_REPO.git
cd YOUR_REPO/"Server side code"
sudo bash install-api.sh
```

The script prints an **API address** and an **API key**.

### 2. Connect the website

In Vercel, set:

| Variable | Value |
|---|---|
| `MC_API_URL` | The address the installer printed |
| `MC_API_KEY` | The key the installer printed |

Redeploy the site.

### 3. Test before locking down

Do every one of these. After lockdown they cannot easily be fixed.

- [ ] Create a hardcore world, die, click Spectate, leave and rejoin: you stay a spectator
- [ ] Run `sudo reboot`: running worlds come back by themselves
- [ ] Stop a world in the panel, then reboot: it stays stopped
- [ ] Start a world, change the whitelist in Players: it restarts properly
- [ ] Create a world with backups on and press Backup: it succeeds
- [ ] Log in to the website and confirm it controls the server

### 4. Lock down

```bash
cd ~/YOUR_REPO/"Server side code"
sudo bash lockdown.sh
```

---

## Tuning, usage stats and auto view distance

Game rules, difficulty, game mode, cheats and world generation are locked at creation. Operational settings are not, and they work on every world including hardcore. Restarting a hardcore world does not revive anyone, because `force-gamemode` is off there.

Changeable any time from **Tune** in the panel: max players, view distance, simulation distance, idle kick, server list message, and the auto mode switches. The world restarts to apply a change, which kicks anyone online.

**Usage stats.** `mc-sample.timer` takes one reading a minute per running world: players online, anonymous memory (heap and JVM, not file cache) and CPU. Readings are grouped by players online and by the view/simulation distance in force, so numbers from different settings are never mixed. The first 5 minutes after each start are ignored. Stats live in `/var/lib/mc-stats` and are deleted with the world. **Report** in the panel shows them, and what view distance they support.

**Auto view distance** (`auto_view`). Before every start of the world (boot, crash restart, panel start/restart) the launcher reads the stats and sets the view distance. It rises by at most 2 per start, never above `auto_view_max`, and each step needs 30 minutes with players online at the new setting before the next. It drops at once if RAM or the ceiling requires. It never touches simulation distance, and holds the view distance if CPU is the limit. With no data it changes nothing. Setting a view distance by hand turns auto mode off.

Read the numbers with care. The JVM keeps memory it has not collected yet, so RAM per player is an upper bound, and on a 2 core VM CPU usually runs out before RAM does. The constants at the top of the tuning section in `mc-world` (`HEAP_SHARE`, `BASE_MB`, `CHUNK_MB`, `CPU_HOT`) are starting estimates.

**Single-server mode.** By default up to 2 worlds run at once, each with a 4 GB heap. Single-server mode lets only one world run and sizes its heap from the machine's RAM minus a reserve for the OS, API and Caddy (about 8.5 GB on the 12 GB VM). The CPU is no longer shared either. Switching rewrites every world's service file, stops running worlds, and starts the chosen one. By default it also raises that world's view distance to at least 16 and simulation distance to at least 12, and turns on auto view distance with a ceiling of 32. Switching back restarts whatever was running, at 4 GB each.

**After lockdown none of this code can be updated.** Install it and let `mc-sample.timer` collect data before you run `lockdown.sh`.

## Maintenance

- **Server won't respond:** reboot from the Oracle Cloud console (**Compute → Instances → More actions → Reboot**). This works without root on the VM.
- **Need to change anything on the VM after lockdown:** replace the boot volume with a fresh Ubuntu 24.04 aarch64 image, then repeat setup. This erases all worlds and backups.
- **Idle reclaim:** Oracle can reclaim idle free-tier VMs. Upgrading to Pay As You Go reduces this risk; check current terms and set a budget alert.

---

## Security notes

- The API key is the only thing protecting the API. Keep it out of the repo.
- The website login is a PIN (`PANEL_PIN`), with a basic per-address limit on wrong tries. Anyone who guesses it controls the panel.
- The `sslip.io` hostname is derived from the public IP. It is not secret.

### Note: the extra `opc` user

On the fresh Ubuntu 24.04 VM, `/etc/passwd` listed two normal users: `ubuntu` and `opc`. `opc` is the default user on Oracle Linux, and Ubuntu images normally don't have it, so its origin is unexplained (`TODO`: confirm what created it, if you find out).

It is handled in two ways:

1. Before lockdown, the account was disabled: `sudo usermod -s /usr/sbin/nologin opc` and `sudo passwd -l opc`.
2. `lockdown.sh` treats every user with a UID of 1000 or above as a human, so it removes sudo and all extra groups from `opc` as well as `ubuntu`.

If you rebuild the VM, run this before lockdown to see who will be affected:

```bash
awk -F: '$3>=1000 && $3<60000 {print $1}' /etc/passwd
```

Anyone unexpected in that list should be investigated first. An unfamiliar key in `/home/<user>/.ssh/authorized_keys` would mean someone else can log in.

---

## Project layout

```
Server side code/
  mc-world          launcher: creates and runs worlds
  install-api.sh    installer
  lockdown.sh       final lockdown
website/            TODO: Vercel site
```

---

## Limitations

- One VM, so one machine's worth of players and worlds
- Written for a specific Oracle setup and not tested elsewhere
- No restore for hardcore worlds, by design
