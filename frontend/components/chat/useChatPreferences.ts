"use client";

import { useCallback, useEffect, useState } from "react";
import type { Preferences } from "./chatPresentation";

const defaultPreferences: Preferences = {
  enterToSend: true,
  compactMode: false,
  theme: "system",
  accent: "blue",
};

export function useChatPreferences() {
  const [preferences, setPreferences] = useState<Preferences>(defaultPreferences);

  useEffect(() => {
    try {
      const saved = localStorage.getItem("xichat_preferences");
      if (!saved) return;
      const parsed = JSON.parse(saved) as Partial<Preferences>;
      const theme = parsed.theme === "light" || parsed.theme === "dark" || parsed.theme === "system" ? parsed.theme : "system";
      setPreferences((current) => ({ ...current, ...parsed, theme }));
    } catch {
      localStorage.removeItem("xichat_preferences");
    }
  }, []);

  useEffect(() => {
    const systemTheme = window.matchMedia("(prefers-color-scheme: dark)");
    const applyTheme = () => {
      document.documentElement.dataset.theme = preferences.theme === "system"
        ? (systemTheme.matches ? "dark" : "light")
        : preferences.theme;
    };
    applyTheme();
    document.documentElement.dataset.accent = preferences.accent;
    systemTheme.addEventListener("change", applyTheme);
    return () => systemTheme.removeEventListener("change", applyTheme);
  }, [preferences.theme, preferences.accent]);

  const updatePreference = useCallback(<Key extends keyof Preferences>(key: Key, value: Preferences[Key]) => {
    setPreferences((current) => {
      const next = { ...current, [key]: value };
      localStorage.setItem("xichat_preferences", JSON.stringify(next));
      return next;
    });
  }, []);

  return { preferences, updatePreference };
}
