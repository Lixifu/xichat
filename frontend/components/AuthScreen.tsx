"use client";

import { FormEvent, useState } from "react";
import { ArrowRight, LockKeyhole, UserRound } from "lucide-react";
import { api } from "@/lib/api";
import { useChatStore } from "@/lib/store";
import type { User } from "@/lib/types";

type AuthResponse = { accessToken: string; user: User };

export function AuthScreen() {
  const setSession = useChatStore((state) => state.setSession);
  const [mode, setMode] = useState<"login" | "register">("login");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError("");
    if (mode === "register" && password !== confirm) return setError("两次输入的密码不一致");
    setLoading(true);
    try {
      const response = await api<AuthResponse>(`/auth/${mode}`, {
        method: "POST",
        body: JSON.stringify({ username: username.trim(), password }),
      });
      setSession(response.accessToken, response.user);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "暂时无法连接服务器");
    } finally {
      setLoading(false);
    }
  }

  return (
    <main className="auth-page">
      <section className="auth-story" aria-label="XiChat 登录海报" />

      <section className="auth-panel">
        <div className="auth-card">
          <div className="mobile-brand"><span className="brand-mark">Xi</span><b>XiChat</b></div>
          <span className="tiny-label">{mode === "login" ? "欢迎回来" : "建立你的账号"}</span>
          <h2>{mode === "login" ? "登录" : "注册"}</h2>
          <p className="auth-hint">{mode === "login" ? "输入账号信息，进行登录" : "创建账号后即可寻找伙伴、发起私聊或群聊。"}</p>
          <form onSubmit={submit}>
            <label>
              <span>用户名</span>
              <div className="field"><UserRound size={18} /><input required minLength={3} maxLength={32} autoComplete="username" value={username} onChange={(event) => setUsername(event.target.value)} placeholder="3–32 个字符" /></div>
            </label>
            <label>
              <span>密码</span>
              <div className="field"><LockKeyhole size={18} /><input required minLength={8} maxLength={128} type="password" autoComplete={mode === "login" ? "current-password" : "new-password"} value={password} onChange={(event) => setPassword(event.target.value)} placeholder="至少 8 个字符" /></div>
            </label>
            {mode === "register" && (
              <label>
                <span>确认密码</span>
                <div className="field"><LockKeyhole size={18} /><input required minLength={8} type="password" autoComplete="new-password" value={confirm} onChange={(event) => setConfirm(event.target.value)} placeholder="再次输入密码" /></div>
              </label>
            )}
            {error && <p className="form-error">{error}</p>}
            <button className="primary-button" disabled={loading} type="submit">
              <span>{loading ? "请稍候…" : mode === "login" ? "进入 XiChat" : "创建账号"}</span><ArrowRight size={18} />
            </button>
          </form>
          <p className="switch-auth">
            {mode === "login" ? "还没有账号？" : "已经注册过？"}
            <button type="button" onClick={() => { setMode(mode === "login" ? "register" : "login"); setError(""); }}>
              {mode === "login" ? "立即注册" : "返回登录"}
            </button>
          </p>
        </div>
      </section>
    </main>
  );
}
