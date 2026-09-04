"use client";

import { useEffect, useState } from "react";
import { AdminConsole } from "@/components/admin/AdminConsole";

export default function AdminPage() {
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  if (!ready) return <main className="admin-loading">正在载入管理中心…</main>;
  return <AdminConsole />;
}
