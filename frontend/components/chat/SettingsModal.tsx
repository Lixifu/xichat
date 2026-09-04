"use client";

import { ChevronRight, KeyRound, LogOut, Monitor, Moon, Sun, X } from "lucide-react";
import type { User } from "@/lib/types";
import { Avatar } from "../Avatar";
import type { Accent, Preferences, ThemePreference } from "./chatPresentation";

const accentOptions: { id: Accent; label: string }[] = [
  { id: "blue", label: "浅蓝色" },
  { id: "coral", label: "珊瑚橙" },
  { id: "mint", label: "薄荷绿" },
  { id: "violet", label: "柔紫色" },
  { id: "amber", label: "琥珀黄" },
];

const themeOptions = [
  { id: "dark" as const, label: "深色", icon: Moon },
  { id: "light" as const, label: "浅色", icon: Sun },
  { id: "system" as const, label: "跟随系统", icon: Monitor },
];

type SettingsModalProps = {
  currentUser: User | null;
  connectionState: "offline" | "connecting" | "online";
  preferences: Preferences;
  onClose: () => void;
  onOpenProfile: () => void;
  onOpenPassword: () => void;
  onLogout: () => void;
  onPreferenceChange: <Key extends keyof Preferences>(key: Key, value: Preferences[Key]) => void;
};

export function SettingsModal({
  currentUser,
  connectionState,
  preferences,
  onClose,
  onOpenProfile,
  onOpenPassword,
  onLogout,
  onPreferenceChange,
}: SettingsModalProps) {
  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={onClose}>
      <section className="modal settings-modal" role="dialog" aria-modal="true" aria-labelledby="settings-title" onMouseDown={(event) => event.stopPropagation()}>
        <header>
          <div><span className="tiny-label">个人偏好</span><h3 id="settings-title">设置</h3></div>
          <button type="button" onClick={onClose} aria-label="关闭设置"><X /></button>
        </header>
        <button className="settings-account" type="button" onClick={onOpenProfile}>
          <Avatar name={currentUser?.username || "U"} src={currentUser?.avatarUrl} />
          <span><b>{currentUser?.username}</b><small>查看个人资料与编辑名片</small></span>
          <i className={connectionState} />
          <ChevronRight className="settings-chevron" />
        </button>
        <div className="settings-group">
          <span className="modal-label">外观与安全</span>
          <div className="setting-row theme-setting">
            <span><b>界面模式</b><small>选择固定主题，或跟随设备的外观设置</small></span>
            <div className="theme-picker" role="radiogroup" aria-label="界面模式">
              {themeOptions.map((option) => {
                const Icon = option.icon;
                return (
                  <button
                    key={option.id}
                    className={preferences.theme === option.id ? "selected" : ""}
                    type="button"
                    role="radio"
                    aria-checked={preferences.theme === option.id}
                    onClick={() => onPreferenceChange("theme", option.id as ThemePreference)}
                  >
                    <Icon /><span>{option.label}</span>
                  </button>
                );
              })}
            </div>
          </div>
          <div className="setting-row accent-setting">
            <span><b>主题色</b><small>切换按钮、图标与高亮颜色</small></span>
            <div className="accent-picker" role="radiogroup" aria-label="主题色">
              {accentOptions.map((option) => (
                <button
                  key={option.id}
                  className={`accent-swatch accent-${option.id} ${preferences.accent === option.id ? "selected" : ""}`}
                  type="button"
                  role="radio"
                  aria-checked={preferences.accent === option.id}
                  aria-label={option.label}
                  title={option.label}
                  onClick={() => onPreferenceChange("accent", option.id)}
                />
              ))}
            </div>
          </div>
          <button className="setting-row setting-action" type="button" onClick={onOpenPassword}>
            <span className="setting-icon"><KeyRound /></span>
            <span><b>修改密码</b><small>验证旧密码并设置新密码</small></span>
            <ChevronRight />
          </button>
        </div>
        <div className="settings-group">
          <span className="modal-label">聊天偏好</span>
          <div className="setting-row">
            <span><b>按 Enter 发送</b><small>关闭后使用 Ctrl / ⌘ + Enter 发送</small></span>
            <button type="button" role="switch" aria-label="按 Enter 发送" aria-checked={preferences.enterToSend} className={`toggle ${preferences.enterToSend ? "enabled" : ""}`} onClick={() => onPreferenceChange("enterToSend", !preferences.enterToSend)}><i /></button>
          </div>
          <div className="setting-row">
            <span><b>紧凑消息间距</b><small>在同一屏幕中显示更多消息</small></span>
            <button type="button" role="switch" aria-label="紧凑消息间距" aria-checked={preferences.compactMode} className={`toggle ${preferences.compactMode ? "enabled" : ""}`} onClick={() => onPreferenceChange("compactMode", !preferences.compactMode)}><i /></button>
          </div>
        </div>
        <button className="settings-logout" type="button" onClick={onLogout}><LogOut /><span>退出当前账号</span></button>
      </section>
    </div>
  );
}
