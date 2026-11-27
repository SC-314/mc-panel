import { NextResponse } from "next/server";
import { endSession, sameOrigin } from "@/lib/auth";

export const runtime = "nodejs";

export async function POST(req: Request) {
  if (!sameOrigin(req)) return NextResponse.json({ error: "bad origin" }, { status: 403 });
  await endSession();
  return NextResponse.json({ ok: true });
}