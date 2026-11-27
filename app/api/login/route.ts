import { NextResponse } from "next/server";
import { checkPassword, checkTotp, sameOrigin, startSession } from "@/lib/auth";

export const runtime = "nodejs";

export async function POST(req: Request) {
  if (!sameOrigin(req)) return NextResponse.json({ error: "bad origin" }, { status: 403 });
  const body = (await req.json().catch(() => null)) as
    | { password?: unknown; code?: unknown }
    | null;
  const password = typeof body?.password === "string" ? body.password.slice(0, 200) : "";
  const code = typeof body?.code === "string" ? body.code.trim() : "";
  const okPassword = checkPassword(password);
  const okCode = checkTotp(code);
  if (!(okPassword && okCode)) {
    await new Promise((r) => setTimeout(r, 1000));
    return NextResponse.json({ error: "invalid credentials" }, { status: 401 });
  }
  await startSession();
  return NextResponse.json({ ok: true });
}