"use client";

import { useEffect, useState } from "react";
import { AuthScreen } from "@/components/AuthScreen";
import { ChatShell } from "@/components/ChatShell";
import { useChatStore } from "@/lib/store";

export default function Home() {
  const token = useChatStore((state) => state.token);
  const hydrate = useChatStore((state) => state.hydrate);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    hydrate();
    setReady(true);
  }, [hydrate]);

  if (!ready) {
    return <main className="grid min-h-screen place-items-center bg-ink"><div className="brand-mark animate-pulse">Xi</div></main>;
  }

  return token ? <ChatShell /> : <AuthScreen />;
}

