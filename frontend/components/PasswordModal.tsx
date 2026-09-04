"use client";

import { KeyRound, LoaderCircle, X } from "lucide-react";
import { FormEvent, useState } from "react";
import { api } from "@/lib/api";

type PasswordModalProps = {
  token: string;
  onClose: () => void;
  onNotice: (message: string) => void;
  required?: boolean;
  onChanged?: () => void;
};

export function PasswordModal({ token, onClose, onNotice, required = false, onChanged }: PasswordModalProps) {
  const [oldPassword, setOldPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [saving, setSaving] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (newPassword !== confirmPassword) return onNotice("两次输入的新密码不一致");
    if (newPassword.length < 8) return onNotice("新密码至少需要 8 个字符");
    setSaving(true);
    try {
      await api("/auth/password", {
        method: "POST",
        body: JSON.stringify({ oldPassword, newPassword, confirmPassword }),
      }, token);
      onNotice("密码已修改");
      onChanged?.();
      onClose();
    } catch (error) {
      onNotice(error instanceof Error ? error.message : "密码修改失败");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={() => { if (!required) onClose(); }}>
      <form className="modal password-modal" role="dialog" aria-modal="true" aria-labelledby="password-title" onSubmit={submit} onMouseDown={(event) => event.stopPropagation()}>
        <header>
          <div><span className="tiny-label">账户安全</span><h3 id="password-title">修改密码</h3></div>
          {!required && <button type="button" onClick={onClose} aria-label="关闭修改密码"><X /></button>}
        </header>
        <p className="password-hint">{required ? "管理员已重置你的密码。继续使用 XiChat 前，请先设置自己的新密码。" : "验证当前密码后，为账户设置一个不少于 8 个字符的新密码。"}</p>
        <label className="modal-field"><span>旧密码</span><input type="password" autoComplete="current-password" required value={oldPassword} onChange={(event) => setOldPassword(event.target.value)} /></label>
        <label className="modal-field"><span>新密码</span><input type="password" autoComplete="new-password" required minLength={8} maxLength={128} value={newPassword} onChange={(event) => setNewPassword(event.target.value)} /></label>
        <label className="modal-field"><span>再次输入新密码</span><input type="password" autoComplete="new-password" required minLength={8} maxLength={128} value={confirmPassword} onChange={(event) => setConfirmPassword(event.target.value)} /></label>
        <button className="primary-button password-submit" disabled={saving || !oldPassword || !newPassword || !confirmPassword}>{saving ? <LoaderCircle className="spin" /> : <KeyRound />}<span>确认修改</span></button>
      </form>
    </div>
  );
}
