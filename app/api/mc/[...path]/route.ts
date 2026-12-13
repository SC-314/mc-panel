import { NextResponse } from "next/server";
import { hasSession, sameOrigin } from "@/lib/auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NAME = "[a-z0-9-]{1,24}";
const GET_ROUTES = [
  /^worlds$/,
  /^onedrive$/,
  new RegExp(`^worlds/${NAME}$`),
  new RegExp(`^worlds/${NAME}/logs$`),
  new RegExp(`^worlds/${NAME}/report$`),
  /^jobs\/[0-9a-f]{32}$/,
];
const POST_WORLD = new RegExp(
  `^worlds/(${NAME})/(start|stop|restart|update|backup|delete|players|access|restore|tune)$`,
);

type Ctx = { params: Promise<{ path: string[] }> };

async function call(method: string, path: string, body?: unknown) {
  const base = process.env.MC_API_URL;
  const key = process.env.MC_API_KEY;
  if (!base || !key) return NextResponse.json({ error: "panel not configured" }, { status: 500 });
  try {
    const r = await fetch(`${base}/v1/${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${key}`,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      cache: "no-store",
      signal: AbortSignal.timeout(20000),
    });
    // a 401 here means the VM rejected the panel's key, not that the user is signed out
    const status = r.status === 401 ? 502 : r.status;
    let data: unknown;
    try {
      data = JSON.parse(await r.text());
    } catch {
      data = { error: "bad response from server" };
    }
    if (r.status === 401) data = { error: "server rejected the panel key" };
    return NextResponse.json(data, { status, headers: { "Cache-Control": "no-store" } });
  } catch {
    return NextResponse.json({ error: "server unreachable" }, { status: 502 });
  }
}

export async function GET(req: Request, { params }: Ctx) {
  if (!(await hasSession())) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const path = (await params).path.join("/");
  if (!GET_ROUTES.some((re) => re.test(path))) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }
  let suffix = "";
  if (path.endsWith("/logs")) {
    const n = Number(new URL(req.url).searchParams.get("lines") ?? "100");
    if (!Number.isInteger(n) || n < 1 || n > 300) {
      return NextResponse.json({ error: "bad lines" }, { status: 400 });
    }
    suffix = `?lines=${n}`;
  }
  return call("GET", path + suffix);
}

export async function POST(req: Request, { params }: Ctx) {
  if (!sameOrigin(req)) return NextResponse.json({ error: "bad origin" }, { status: 403 });
  if (!(await hasSession())) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const path = (await params).path.join("/");
  const raw = await req.json().catch(() => ({}));
  const body = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  if (path === "onedrive/login") return call("POST", path, {});
  if (path === "worlds") return call("POST", path, { name: body.name, rules: body.rules });
  if (path === "mode") return call("POST", path, { mode: body.mode, name: body.name, maximize: body.maximize });
  const m = POST_WORLD.exec(path);
  if (!m) return NextResponse.json({ error: "not found" }, { status: 404 });
  if (m[2] === "delete") return call("POST", path, { confirm: body.confirm });
  if (m[2] === "players") return call("POST", path, { players: body.players });
  if (m[2] === "access") return call("POST", path, { open: body.open });
  if (m[2] === "restore") return call("POST", path, { backup: body.backup });
  if (m[2] === "tune") return call("POST", path, { changes: body.changes });
  return call("POST", path, {});
}