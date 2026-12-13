// Every setting a world can be created with. Locked forever once the world exists.
// Must match SETTINGS in "Server side code/mc-world" (the server validates everything again).

export type Value = boolean | number | string;
export type Settings = Record<string, Value>;

export type Field = { key: string; label: string } & (
  | { type: "bool"; def: boolean }
  | { type: "int"; def: number; min: number; max: number }
  | { type: "choice"; def: string; options: string[] }
  | { type: "text"; def: string; max: number; pattern: string }
);

const bool = (key: string, label: string, def = true): Field => ({ key, label, type: "bool", def });
const int = (key: string, label: string, def: number, min: number, max: number): Field =>
  ({ key, label, type: "int", def, min, max });

export const GROUPS: { title: string; fields: Field[] }[] = [
  {
    title: "Game mode and server",
    fields: [
      { key: "gamemode", label: "Game mode", type: "choice", def: "survival", options: ["survival", "creative", "adventure"] },
      bool("cheats", "Cheats: listed players can run commands (never in hardcore)", false),
      { key: "motd", label: "Server list message", type: "text", def: "", max: 59, pattern: "[A-Za-z0-9 .,!?_\\-]*" },
      int("max_players", "Max players", 20, 1, 50),
      int("view_distance", "View distance (chunks)", 10, 3, 32),
      int("simulation_distance", "Simulation distance (chunks)", 10, 3, 32),
      bool("auto_view", "Auto view distance: pick it from measured usage at each start", false),
      int("auto_view_max", "Auto view distance ceiling (chunks)", 16, 4, 32),
      int("idle_kick", "Kick idle players after (minutes, 0 = never)", 0, 0, 120),
    ],
  },
  {
    title: "Backups",
    fields: [
      { key: "backup_dest", label: "Where backups are kept", type: "choice", def: "local", options: ["local", "onedrive"] },
      int("backup_hours", "Automatic backup every (hours, 0 = no timer)", 24, 0, 168),
      int("backup_versions", "Older versions to keep in OneDrive", 5, 0, 24),
      bool("backup_on_death", "Back up the moment someone dies"),
      bool("backup_on_leave", "Back up when the last player leaves"),
      bool("backup_on_stop", "Back up when the world stops"),
    ],
  },
  {
    title: "World generation",
    fields: [
      { key: "seed", label: "Seed (blank = random)", type: "text", def: "", max: 32, pattern: "[A-Za-z0-9 _\\-]*" },
      { key: "world_type", label: "World type", type: "choice", def: "normal", options: ["normal", "flat", "large_biomes", "amplified", "single_biome_surface"] },
      bool("structures", "Villages, temples and other structures"),
      bool("allow_entering_nether_using_portals", "Nether portals work"),
    ],
  },
  {
    title: "Players",
    fields: [
      bool("pvp", "PvP"),
      bool("keep_inventory", "Keep inventory on death", false),
      bool("immediate_respawn", "Respawn instantly", false),
      bool("natural_health_regeneration", "Health regenerates"),
      bool("fall_damage", "Fall damage"),
      bool("fire_damage", "Fire damage"),
      bool("drowning_damage", "Drowning damage"),
      bool("freeze_damage", "Freeze damage"),
      bool("ender_pearls_vanish_on_death", "Thrown ender pearls vanish on death"),
      bool("limited_crafting", "Only craft unlocked recipes", false),
      int("players_sleeping_percentage", "% of players needed to sleep", 100, 0, 100),
      int("respawn_radius", "Spawn spread (blocks)", 10, 0, 64),
    ],
  },
  {
    title: "Mobs",
    fields: [
      bool("spawn_mobs", "Mobs spawn naturally"),
      bool("spawn_monsters", "Monsters spawn"),
      bool("spawn_phantoms", "Phantoms"),
      bool("spawn_patrols", "Pillager patrols"),
      bool("spawn_wandering_traders", "Wandering traders"),
      bool("spawn_wardens", "Wardens"),
      bool("raids", "Raids"),
      bool("mob_griefing", "Mobs can damage blocks"),
      bool("forgive_dead_players", "Angry mobs forgive dead players"),
      bool("universal_anger", "Angry mobs attack everyone", false),
    ],
  },
  {
    title: "Environment and chat",
    fields: [
      bool("advance_time", "Day and night cycle"),
      bool("advance_weather", "Weather changes"),
      bool("tnt_explodes", "TNT explodes"),
      int("fire_spread_radius_around_player", "Fire spread distance (0 = off, -1 = everywhere)", 128, -1, 512),
      int("random_tick_speed", "Growth speed (random ticks, normal is 3)", 3, 0, 100),
      bool("show_death_messages", "Death messages"),
      bool("show_advancement_messages", "Advancement messages"),
      bool("locator_bar", "Player locator bar"),
      bool("reduced_debug_info", "Hide coordinates on F3", false),
    ],
  },
];

export const FIELDS = GROUPS.flatMap((g) => g.fields);
export const DEFAULTS: Settings = Object.fromEntries(FIELDS.map((f) => [f.key, f.def]));

export const PRESETS: { label: string; difficulty: string; hardcore: boolean; settings: Settings }[] = [
  { label: "Vanilla survival", difficulty: "normal", hardcore: false, settings: {} },
  { label: "Hardcore", difficulty: "hard", hardcore: true, settings: {} },
  {
    label: "Creative build",
    difficulty: "peaceful",
    hardcore: false,
    settings: { gamemode: "creative", cheats: true, world_type: "flat", structures: false, spawn_mobs: false,
      advance_time: false, advance_weather: false, tnt_explodes: false, pvp: false },
  },
  { label: "Chill", difficulty: "easy", hardcore: false, settings: { keep_inventory: true, pvp: false, players_sleeping_percentage: 1, mob_griefing: false } },
  { label: "Survival with cheats", difficulty: "normal", hardcore: false, settings: { cheats: true } },
];

export const PRESET_BLURBS: Record<string, string> = {
  "Vanilla survival": "Normal difficulty, default rules.",
  Hardcore: "One life. Dead players stay spectators.",
  "Creative build": "Flat, peaceful, no mobs, commands on.",
  Chill: "Easy, keep inventory, no PvP.",
  "Survival with cheats": "Normal survival where listed players can run commands.",
};

// Settings the host can still change on a running world. Everything else is locked at creation.
export const TUNABLE_KEYS = ["max_players", "view_distance", "simulation_distance", "idle_kick", "motd", "auto_view", "auto_view_max"];

export const HINTS: Record<string, string> = {
  max_players: "Most people allowed on at once.",
  view_distance: "How far players can see, in chunks. Costs memory and bandwidth.",
  simulation_distance: "How far from a player mobs, crops and redstone run, in chunks. Costs CPU.",
  idle_kick: "Kick players who stand still this long. 0 turns it off.",
  motd: "The line under the server name in the multiplayer list.",
  auto_view: "At every start the server sets the view distance from what it has measured. Raises it by at most 2 per start.",
  auto_view_max: "Auto view distance never goes above this.",
  backup_hours: "Only if someone played since the last one. 0 turns the timer off.",
  backup_versions: "Besides the newest. 0 keeps a single copy with no history.",
  seed: "Leave blank for a random world.",
  players_sleeping_percentage: "Share of players that must be in bed to skip the night.",
  random_tick_speed: "Normal is 3. Higher makes crops and trees grow faster and costs CPU.",
  fire_spread_radius_around_player: "0 turns fire spread off, -1 means everywhere.",
};

// Locked-at-creation settings that have no special place in the new-world flow.
export const BACKUP_KEYS = GROUPS.find((g) => g.title === "Backups")!.fields.map((f) => f.key);
const SPECIAL = new Set(["gamemode", "cheats", ...BACKUP_KEYS, ...TUNABLE_KEYS]);
export const LOCKED_GROUPS = GROUPS.map((g) => ({ ...g, fields: g.fields.filter((f) => !SPECIAL.has(f.key)) })).filter((g) => g.fields.length > 0);
