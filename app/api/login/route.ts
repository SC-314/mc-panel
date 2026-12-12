import { NextResponse } from "next/server";
import { checkPin, sameOrigin, startSession } from "@/lib/auth";

export const runtime = "nodejs";

// A short PIN is easy to guess by machine, so wrong tries are limited per address.
// Held in memory: it resets when Vercel restarts the function, so it slows guessing only.
const MAX_TRIES = 5;
const LOCK_MS = 15 * 60 * 1000;
const tries = new Map<string, { count: number; since: number }>();

export async function POST(req: Request) {
  if (!sameOrigin(req)) return NextResponse.json({ error: "bad origin" }, { status: 403 });
  const ip = req.headers.get("x-forwarded-for")?.split(",")[0].trim() || "unknown";
  const now = Date.now();
  let t = tries.get(ip);
  if (!t || now - t.since > LOCK_MS) t = { count: 0, since: now };
  if (t.count >= MAX_TRIES) return NextResponse.json({ error: "too many tries" }, { status: 429 });

  const body = (await req.json().catch(() => null)) as { pin?: unknown } | null;
  const pin = typeof body?.pin === "string" ? body.pin.slice(0, 20) : "";
  if (!checkPin(pin)) {
    tries.set(ip, { count: t.count + 1, since: t.since });
    await new Promise((r) => setTimeout(r, 1000));
    return NextResponse.json({ error: "wrong PIN" }, { status: 401 });
  }
  tries.delete(ip);
  await startSession();
  return NextResponse.json({ ok: true });
}
