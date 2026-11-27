import { redirect } from "next/navigation";
import { hasSession } from "@/lib/auth";
import Dashboard from "./dashboard";

export const dynamic = "force-dynamic";

export default async function Home() {
  if (!(await hasSession())) redirect("/login");
  // sslip.io hostnames resolve to the VM's IP, so the API host doubles as the join address
  const host = new URL(process.env.MC_API_URL ?? "https://localhost").hostname;
  return <Dashboard host={host} />;
}