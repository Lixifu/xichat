"use client";

import { Camera, Flag, ImagePlus, LoaderCircle, Pencil, Save, UserMinus, X } from "lucide-react";
import { ChangeEvent, FormEvent, useEffect, useRef, useState } from "react";
import { api, uploadFile } from "@/lib/api";
import type { User } from "@/lib/types";
import { Avatar } from "./Avatar";

type ProfileResponse = { user: User };
type ProfileUpdateResponse = { accessToken: string; user: User };

type ProfileModalProps = {
  userId: number;
  token: string;
  currentUser: User;
  onClose: () => void;
  onSession: (token: string, user: User) => void;
  onNotice: (message: string) => void;
  isFriend: boolean;
  onFriendDeleted: () => void;
};

export function ProfileModal({ userId, token, currentUser, onClose, onSession, onNotice, isFriend, onFriendDeleted }: ProfileModalProps) {
  const ownProfile = userId === currentUser.id;
  const [profile, setProfile] = useState<User | null>(ownProfile ? currentUser : null);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState<"avatar" | "background" | null>(null);
  const [deletingFriend, setDeletingFriend] = useState(false);
  const [form, setForm] = useState({
    username: currentUser.username,
    bio: currentUser.bio || "",
    avatarUrl: currentUser.avatarUrl || "",
    backgroundUrl: currentUser.backgroundUrl || "",
  });
  const avatarInput = useRef<HTMLInputElement | null>(null);
  const backgroundInput = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    let active = true;
    api<ProfileResponse>(`/users/${userId}`, {}, token)
      .then(({ user }) => {
        if (!active) return;
        setProfile(user);
        setForm({
          username: user.username,
          bio: user.bio || "",
          avatarUrl: user.avatarUrl || "",
          backgroundUrl: user.backgroundUrl || "",
        });
      })
      .catch((error) => onNotice(error instanceof Error ? error.message : "个人资料加载失败"));
    return () => { active = false; };
  }, [userId, token, onNotice]);

  async function selectImage(kind: "avatar" | "background", event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    if (!file.type.startsWith("image/")) return onNotice("请选择图片文件");
    if (file.size > 10 * 1024 * 1024) return onNotice("图片不能超过 10MB");
    setUploading(kind);
    try {
      const result = await uploadFile(file, token);
      setForm((current) => ({ ...current, [kind === "avatar" ? "avatarUrl" : "backgroundUrl"]: result.url }));
    } catch (error) {
      onNotice(error instanceof Error ? error.message : "图片上传失败");
    } finally {
      setUploading(null);
    }
  }

  async function saveProfile(event: FormEvent) {
    event.preventDefault();
    if (!form.username.trim() || saving || uploading) return;
    setSaving(true);
    try {
      const result = await api<ProfileUpdateResponse>("/profile", {
        method: "PATCH",
        body: JSON.stringify({ ...form, username: form.username.trim(), bio: form.bio.trim() }),
      }, token);
      setProfile(result.user);
      setForm({
        username: result.user.username,
        bio: result.user.bio || "",
        avatarUrl: result.user.avatarUrl || "",
        backgroundUrl: result.user.backgroundUrl || "",
      });
      onSession(result.accessToken, result.user);
      setEditing(false);
      onNotice("个人资料已更新");
    } catch (error) {
      onNotice(error instanceof Error ? error.message : "资料保存失败");
    } finally {
      setSaving(false);
    }
  }

  async function deleteFriend() {
    if (!window.confirm(`确认删除好友“${profile?.username || ""}”吗？已有聊天记录会继续保留。`)) return;
    setDeletingFriend(true);
    try {
      await api(`/friends/${userId}`, { method: "DELETE" }, token);
      onFriendDeleted();
      onNotice("好友已删除，已有聊天记录仍然保留");
      onClose();
    } catch (error) {
      onNotice(error instanceof Error ? error.message : "删除好友失败");
    } finally {
      setDeletingFriend(false);
    }
  }

  async function reportUser() {
    const reason = window.prompt(`请输入举报“${profile?.username || "该用户"}”的原因（3–500 个字符）：`);
    if (reason === null) return;
    const normalized = reason.trim();
    if (Array.from(normalized).length < 3 || Array.from(normalized).length > 500) {
      onNotice("举报原因必须为 3–500 个字符");
      return;
    }
    try {
      await api("/reports", {
        method: "POST",
        body: JSON.stringify({ targetType: "user", targetId: userId, reason: normalized }),
      }, token);
      onNotice("举报已提交，管理员会尽快处理");
    } catch (error) {
      onNotice(error instanceof Error ? error.message : "举报提交失败");
    }
  }

  const shown = editing ? { ...profile, ...form } as User : profile;

  return (
    <div className="modal-backdrop profile-backdrop" role="presentation" onMouseDown={onClose}>
      <section className="profile-modal" role="dialog" aria-modal="true" aria-label={`${shown?.username || "用户"}的个人资料`} onMouseDown={(event) => event.stopPropagation()}>
        <button className="profile-close" type="button" onClick={onClose} aria-label="关闭个人资料"><X /></button>
        <div
          className={`profile-cover ${shown?.backgroundUrl ? "has-image" : ""}`}
          style={shown?.backgroundUrl ? { backgroundImage: `url(${shown.backgroundUrl})` } : undefined}
        >
          {editing && (
            <button className="cover-upload" type="button" onClick={() => backgroundInput.current?.click()} disabled={!!uploading}>
              {uploading === "background" ? <LoaderCircle className="spin" /> : <ImagePlus />}
              <span>更换背景</span>
            </button>
          )}
        </div>

        <div className="profile-content">
          <div className="profile-avatar-wrap">
            <Avatar name={shown?.username || "U"} src={shown?.avatarUrl} size="xl" online={shown?.online} />
            {editing && (
              <button type="button" className="avatar-upload" onClick={() => avatarInput.current?.click()} disabled={!!uploading} aria-label="更换头像">
                {uploading === "avatar" ? <LoaderCircle className="spin" /> : <Camera />}
              </button>
            )}
          </div>

          {!profile ? (
            <div className="profile-loading"><LoaderCircle className="spin" /><span>正在加载个人资料…</span></div>
          ) : editing ? (
            <form className="profile-edit-form" onSubmit={saveProfile}>
              <label className="modal-field"><span>用户名</span><input required minLength={3} maxLength={32} value={form.username} onChange={(event) => setForm({ ...form, username: event.target.value })} /></label>
              <label className="modal-field"><span>简介</span><textarea maxLength={160} rows={4} value={form.bio} onChange={(event) => setForm({ ...form, bio: event.target.value })} placeholder="介绍一下你自己" /></label>
              <span className="bio-count">{Array.from(form.bio).length} / 160</span>
              <div className="profile-form-actions">
                <button className="secondary-button" type="button" onClick={() => { setEditing(false); setForm({ username: profile.username, bio: profile.bio || "", avatarUrl: profile.avatarUrl || "", backgroundUrl: profile.backgroundUrl || "" }); }}>取消</button>
                <button className="primary-button profile-save" type="submit" disabled={saving || !!uploading || !form.username.trim()}>{saving ? <LoaderCircle className="spin" /> : <Save />}<span>保存资料</span></button>
              </div>
            </form>
          ) : (
            <div className="profile-summary">
              <div className="profile-name-row">
                <div><h3>{profile.username}</h3><span>@{profile.username}</span></div>
                <span className={`profile-presence ${profile.online ? "online" : ""}`}>{profile.online ? "在线" : "离线"}</span>
              </div>
              <p>{profile.bio || (ownProfile ? "还没有填写简介，写几句话介绍自己吧。" : "这个人很安静，还没有留下简介。")}</p>
              {ownProfile && <button className="profile-edit-button" type="button" onClick={() => setEditing(true)}><Pencil /><span>修改资料</span></button>}
              {!ownProfile && isFriend && <button className="profile-delete-friend" type="button" disabled={deletingFriend} onClick={() => void deleteFriend()}>{deletingFriend ? <LoaderCircle className="spin" /> : <UserMinus />}<span>{deletingFriend ? "正在删除" : "删除好友"}</span></button>}
              {!ownProfile && <button className="profile-report-user" type="button" onClick={() => void reportUser()}><Flag /><span>举报用户</span></button>}
            </div>
          )}
        </div>

        <input ref={avatarInput} hidden type="file" accept="image/jpeg,image/png,image/gif,image/webp" onChange={(event) => selectImage("avatar", event)} />
        <input ref={backgroundInput} hidden type="file" accept="image/jpeg,image/png,image/gif,image/webp" onChange={(event) => selectImage("background", event)} />
      </section>
    </div>
  );
}
