"use client";

import { Camera, Crown, ImagePlus, LoaderCircle, LogOut, Pencil, Save, Search, ShieldCheck, Star, Trash2, UserPlus, UserRound, Users, X } from "lucide-react";
import { ChangeEvent, FormEvent, useEffect, useRef, useState } from "react";
import { api, uploadFile } from "@/lib/api";
import type { GroupDetails, GroupMember, User } from "@/lib/types";
import { Avatar } from "./Avatar";

type GroupResponse = { group: GroupDetails; members: GroupMember[] };

type GroupProfileModalProps = {
  conversationId: number;
  token: string;
  currentUserId: number;
  onClose: () => void;
  onNotice: (message: string) => void;
  onUpdated: () => void | Promise<void>;
  onDeleted: () => void;
  onLeft: () => void;
  onOpenAiProfile: (conversationId: number) => void;
};

const roleLabels = { owner: "群主", admin: "管理员", member: "普通成员" } as const;

export function GroupProfileModal({ conversationId, token, currentUserId, onClose, onNotice, onUpdated, onDeleted, onLeft, onOpenAiProfile }: GroupProfileModalProps) {
  const [group, setGroup] = useState<GroupDetails | null>(null);
  const [members, setMembers] = useState<GroupMember[]>([]);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [roleSavingId, setRoleSavingId] = useState<number | null>(null);
  const [confirmingDissolve, setConfirmingDissolve] = useState(false);
  const [dissolving, setDissolving] = useState(false);
  const [uploading, setUploading] = useState<"avatar" | "background" | null>(null);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [inviteQuery, setInviteQuery] = useState("");
  const [inviteUsers, setInviteUsers] = useState<User[]>([]);
  const [memberBusyKey, setMemberBusyKey] = useState("");
  const [form, setForm] = useState({ name: "", description: "", avatarUrl: "", backgroundUrl: "" });
  const avatarInput = useRef<HTMLInputElement | null>(null);
  const backgroundInput = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    let active = true;
    api<GroupResponse>(`/conversations/${conversationId}/details`, {}, token)
      .then((result) => {
        if (!active) return;
        setGroup(result.group);
        setMembers(result.members);
        setForm({
          name: result.group.name,
          description: result.group.description || "",
          avatarUrl: result.group.avatarUrl || "",
          backgroundUrl: result.group.backgroundUrl || "",
        });
      })
      .catch((error) => onNotice(error instanceof Error ? error.message : "群聊资料加载失败"));
    return () => { active = false; };
  }, [conversationId, token, onNotice]);

  const canManage = group?.currentUserRole === "owner" || group?.currentUserRole === "admin";
  const isOwner = group?.currentUserRole === "owner";
  const shown = editing && group ? { ...group, ...form } : group;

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
      onNotice(error instanceof Error ? error.message : "群聊图片上传失败");
    } finally {
      setUploading(null);
    }
  }

  async function saveGroup(event: FormEvent) {
    event.preventDefault();
    if (!group || !form.name.trim() || saving || uploading) return;
    setSaving(true);
    try {
      const result = await api<{ group: GroupDetails }>(`/conversations/${conversationId}`, {
        method: "PATCH",
        body: JSON.stringify({ ...form, name: form.name.trim(), description: form.description.trim() }),
      }, token);
      const updated = { ...group, ...result.group };
      setGroup(updated);
      setForm({ name: updated.name, description: updated.description || "", avatarUrl: updated.avatarUrl || "", backgroundUrl: updated.backgroundUrl || "" });
      setEditing(false);
      await onUpdated();
      onNotice("群聊资料已更新");
    } catch (error) {
      onNotice(error instanceof Error ? error.message : "群聊资料保存失败");
    } finally {
      setSaving(false);
    }
  }

  async function changeRole(member: GroupMember) {
    const nextRole = member.role === "admin" ? "member" : "admin";
    setRoleSavingId(member.id);
    try {
      await api(`/conversations/${conversationId}/members/${member.id}/role`, {
        method: "PATCH",
        body: JSON.stringify({ role: nextRole }),
      }, token);
      setMembers((current) => current.map((item) => item.id === member.id ? { ...item, role: nextRole } : item));
      onNotice(nextRole === "admin" ? `已将 ${member.username} 设为管理员` : `已取消 ${member.username} 的管理员身份`);
    } catch (error) {
      onNotice(error instanceof Error ? error.message : "成员角色修改失败");
    } finally {
      setRoleSavingId(null);
    }
  }

  async function dissolveGroup() {
    if (!isOwner || dissolving) return;
    setDissolving(true);
    try {
      await api(`/conversations/${conversationId}`, { method: "DELETE" }, token);
      onDeleted();
      onNotice("群聊已解散");
    } catch (error) {
      onNotice(error instanceof Error ? error.message : "群聊解散失败");
      setDissolving(false);
    }
  }

  async function openInvites() {
    setInviteOpen((current) => !current);
    if (inviteUsers.length) return;
    try {
      const result = await api<{ users: User[] }>("/users", {}, token);
      setInviteUsers(result.users);
    } catch (error) {
      onNotice(error instanceof Error ? error.message : "可邀请用户加载失败");
    }
  }

  async function inviteUser(user: User) {
    setMemberBusyKey(`invite-${user.id}`);
    try {
      await api(`/conversations/${conversationId}/invitations`, {
        method: "POST",
        body: JSON.stringify({ inviteeId: user.id }),
      }, token);
      onNotice(`已邀请 ${user.username} 加入群聊`);
    } catch (error) {
      onNotice(error instanceof Error ? error.message : "群聊邀请发送失败");
    } finally {
      setMemberBusyKey("");
    }
  }

  async function removeMember(member: GroupMember) {
    setMemberBusyKey(`remove-${member.id}`);
    try {
      await api(`/conversations/${conversationId}/members/${member.id}`, { method: "DELETE" }, token);
      setMembers((current) => current.filter((item) => item.id !== member.id));
      await onUpdated();
      onNotice(`已将 ${member.username} 移出群聊`);
    } catch (error) {
      onNotice(error instanceof Error ? error.message : "移除成员失败");
    } finally {
      setMemberBusyKey("");
    }
  }

  async function leaveGroup() {
    setMemberBusyKey("leave");
    try {
      await api(`/conversations/${conversationId}/members/me`, { method: "DELETE" }, token);
      onLeft();
      onNotice("已退出群聊");
    } catch (error) {
      onNotice(error instanceof Error ? error.message : "退出群聊失败");
      setMemberBusyKey("");
    }
  }

  return (
    <div className="modal-backdrop group-profile-backdrop" role="presentation" onMouseDown={onClose}>
      <section className="group-profile-modal" role="dialog" aria-modal="true" aria-label={canManage ? "群聊管理" : "群聊介绍"} onMouseDown={(event) => event.stopPropagation()}>
        <button className="profile-close" type="button" onClick={onClose} aria-label="关闭群聊资料"><X /></button>
        <div className="group-profile-scroll">
          <div className="group-profile-heading"><span className="tiny-label">{canManage ? "GROUP MANAGEMENT" : "GROUP PROFILE"}</span><h3>{canManage ? "群聊管理" : "群聊介绍"}</h3></div>
          <div className="profile-cover group-cover" style={shown?.backgroundUrl ? { backgroundImage: `url(${shown.backgroundUrl})` } : undefined}>
            {editing && <button className="cover-upload" type="button" onClick={() => backgroundInput.current?.click()} disabled={!!uploading}>{uploading === "background" ? <LoaderCircle className="spin" /> : <ImagePlus />}<span>更换背景</span></button>}
          </div>
          <div className="group-profile-content">
            <div className="profile-avatar-wrap">
              <Avatar name={shown?.name || "群"} src={shown?.avatarUrl} size="xl" />
              {editing && <button type="button" className="avatar-upload" onClick={() => avatarInput.current?.click()} disabled={!!uploading} aria-label="更换群头像">{uploading === "avatar" ? <LoaderCircle className="spin" /> : <Camera />}</button>}
            </div>

            {!group ? <div className="profile-loading"><LoaderCircle className="spin" /><span>正在加载群聊资料…</span></div> : editing ? (
              <form className="profile-edit-form group-edit-form" onSubmit={saveGroup}>
                <label className="modal-field"><span>群聊名称</span><input required maxLength={80} value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} /></label>
                <label className="modal-field"><span>群聊简介</span><textarea maxLength={500} rows={4} value={form.description} onChange={(event) => setForm({ ...form, description: event.target.value })} placeholder="介绍一下这个群聊" /></label>
                <span className="bio-count">{Array.from(form.description).length} / 500</span>
                <div className="profile-form-actions">
                  <button className="secondary-button" type="button" onClick={() => { setEditing(false); setForm({ name: group.name, description: group.description || "", avatarUrl: group.avatarUrl || "", backgroundUrl: group.backgroundUrl || "" }); }}>取消</button>
                  <button className="primary-button profile-save" type="submit" disabled={saving || !!uploading || !form.name.trim()}>{saving ? <LoaderCircle className="spin" /> : <Save />}<span>保存群资料</span></button>
                </div>
              </form>
            ) : (
              <div className="group-summary">
                <div className="profile-name-row"><div><h3>{group.name}</h3><span>{members.length} 位成员</span></div><span className={`group-role-badge ${group.currentUserRole}`}>{group.currentUserRole === "owner" ? <Crown /> : group.currentUserRole === "admin" ? <ShieldCheck /> : <UserRound />}{roleLabels[group.currentUserRole]}</span></div>
                {group.mandatory && <div className="group-mandatory-badge"><Star />特殊群聊 · 非受限用户自动加入</div>}
                <p>{group.description || "这个群聊还没有填写简介。"}</p>
                {canManage && <button className="profile-edit-button" type="button" onClick={() => setEditing(true)}><Pencil /><span>修改群资料</span></button>}
              </div>
            )}

            {!editing && group && (
              <section className="group-members-section">
                <header>
                  <div><span className="tiny-label">MEMBERS</span><h4>群聊成员</h4></div>
                  <div className="group-member-header-actions"><span><Users />{members.length}</span><button type="button" onClick={() => void openInvites()}><UserPlus />邀请成员</button></div>
                </header>
                {inviteOpen && (
                  <div className="group-invite-panel">
                    <label className="group-invite-search"><Search /><input value={inviteQuery} onChange={(event) => setInviteQuery(event.target.value)} placeholder="搜索要邀请的用户" /></label>
                    <div className="group-invite-list">
                      {inviteUsers
                        .filter((user) => !members.some((member) =>
                          member.memberType !== "ai" && member.id === user.id
                        ) && user.username.toLowerCase().includes(inviteQuery.trim().toLowerCase()))
                        .slice(0, 20)
                        .map((user) => (
                          <button className="group-invite-row" type="button" key={user.id} disabled={!!memberBusyKey} onClick={() => void inviteUser(user)}>
                            <Avatar name={user.username} src={user.avatarUrl} size="sm" />
                            <span><b>{user.username}</b><small>邀请为普通成员</small></span>
                            <i>{memberBusyKey === `invite-${user.id}` ? <LoaderCircle className="spin" /> : <UserPlus />}邀请</i>
                          </button>
                        ))}
                    </div>
                  </div>
                )}
                <div className="group-member-list">
                  {members.map((member) => (
                    <div
                      className={`group-member-row ${member.memberType === "ai" ? "group-ai-member-row" : ""}`}
                      key={`${member.memberType || "user"}-${member.id}`}
                      onClick={member.memberType === "ai"
                        ? () => onOpenAiProfile(conversationId)
                        : undefined}
                    >
                      <Avatar name={member.username} src={member.avatarUrl} size="sm" />
                      <span><b>{member.username}</b><small>{member.role === "ai" ? "AI 角色" : roleLabels[member.role]}</small></span>
                      <div className="member-row-actions">
                        {member.role === "owner" ? <span className="member-role owner"><Crown />群主</span> : member.role !== "ai" && isOwner && member.id !== currentUserId ? <button type="button" className={`member-role-control ${member.role}`} disabled={roleSavingId === member.id || !!memberBusyKey} onClick={() => changeRole(member)}>{roleSavingId === member.id ? <LoaderCircle className="spin" /> : <ShieldCheck />}{member.role === "admin" ? "取消管理员" : "设为管理员"}</button> : <span className={`member-role ${member.role}`}>{member.role === "admin" && <ShieldCheck />}{member.role === "ai" ? "AI 角色" : roleLabels[member.role]}</span>}
                        {member.role !== "ai" && !group.mandatory && member.id !== currentUserId && member.role !== "owner" && (isOwner || group.currentUserRole === "admin" && member.role === "member") && (
                          <button className="member-remove-button" type="button" disabled={!!memberBusyKey || roleSavingId === member.id} onClick={() => void removeMember(member)}>
                            {memberBusyKey === `remove-${member.id}` ? <LoaderCircle className="spin" /> : <Trash2 />}移出
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            )}

            {!editing && group && !group.mandatory && !isOwner && (
              <section className="group-leave-zone">
                <div><b>退出群聊</b><small>退出后需要再次接受邀请才能回来。</small></div>
                <button className="danger-button" type="button" disabled={!!memberBusyKey} onClick={() => void leaveGroup()}>{memberBusyKey === "leave" ? <LoaderCircle className="spin" /> : <LogOut />}<span>退出群聊</span></button>
              </section>
            )}

            {!editing && group?.mandatory && (
              <section className="group-mandatory-note">
                <Star />
                <div><b>这是特殊群聊</b><small>所有非受限用户会自动加入，成员不能自行退出或被群内管理移出；受限账号不会加入。</small></div>
              </section>
            )}

            {!editing && group && !group.mandatory && isOwner && (
              <section className="group-danger-zone">
                <div><b>解散群聊</b><small>所有成员将失去该群聊，历史消息也会一并删除。</small></div>
                {confirmingDissolve ? (
                  <div className="group-danger-actions">
                    <button className="secondary-button" type="button" disabled={dissolving} onClick={() => setConfirmingDissolve(false)}>取消</button>
                    <button className="danger-button" type="button" disabled={dissolving} onClick={() => void dissolveGroup()}>
                      {dissolving ? <LoaderCircle className="spin" /> : <Trash2 />}
                      <span>确认解散</span>
                    </button>
                  </div>
                ) : (
                  <button className="danger-button" type="button" onClick={() => setConfirmingDissolve(true)}><Trash2 /><span>解散群聊</span></button>
                )}
              </section>
            )}
          </div>
        </div>
        <input ref={avatarInput} hidden type="file" accept="image/jpeg,image/png,image/gif,image/webp" onChange={(event) => selectImage("avatar", event)} />
        <input ref={backgroundInput} hidden type="file" accept="image/jpeg,image/png,image/gif,image/webp" onChange={(event) => selectImage("background", event)} />
      </section>
    </div>
  );
}
