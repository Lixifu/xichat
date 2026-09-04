"use client";

import { Bell, Check, LoaderCircle, Search, UserPlus, Users, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "@/lib/api";
import type { Friend, RequestsResponse, User } from "@/lib/types";
import { Avatar } from "./Avatar";

type ActionCenterModalProps = {
  mode: "add-friend" | "requests";
  token: string;
  currentUserId: number;
  onClose: () => void;
  onNotice: (message: string) => void;
  onUpdated: () => void | Promise<void>;
};

type UsersResponse = { users: User[] };
type FriendsResponse = { friends: Friend[] };

export function ActionCenterModal({ mode, token, currentUserId, onClose, onNotice, onUpdated }: ActionCenterModalProps) {
  const [users, setUsers] = useState<User[]>([]);
  const [friends, setFriends] = useState<Friend[]>([]);
  const [requests, setRequests] = useState<RequestsResponse>({ friendRequests: [], groupInvitations: [], count: 0 });
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(true);
  const [busyKey, setBusyKey] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    try {
      if (mode === "add-friend") {
        const [userResult, friendResult] = await Promise.all([
          api<UsersResponse>("/users", {}, token),
          api<FriendsResponse>("/friends", {}, token),
        ]);
        setUsers(userResult.users);
        setFriends(friendResult.friends);
      } else {
        setRequests(await api<RequestsResponse>("/requests", {}, token));
      }
    } catch (error) {
      onNotice(error instanceof Error ? error.message : "信息加载失败");
    } finally {
      setLoading(false);
    }
  }, [mode, token, onNotice]);

  useEffect(() => { void load(); }, [load]);

  const relationByUser = useMemo(() => new Map(friends.map((friend) => [friend.id, friend])), [friends]);
  const filteredUsers = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    if (!normalized) return users.slice(0, 30);
    return users.filter((user) => user.username.toLowerCase().includes(normalized)).slice(0, 30);
  }, [query, users]);

  async function sendFriendRequest(user: User) {
    setBusyKey(`friend-${user.id}`);
    try {
      await api("/friends", { method: "POST", body: JSON.stringify({ friendId: user.id }) }, token);
      onNotice(`已向 ${user.username} 发送好友申请`);
      await Promise.all([load(), onUpdated()]);
    } catch (error) {
      onNotice(error instanceof Error ? error.message : "好友申请发送失败");
    } finally {
      setBusyKey("");
    }
  }

  async function respondFriend(user: User, accept: boolean) {
    setBusyKey(`friend-request-${user.id}`);
    try {
      await api(`/friends/${user.id}/${accept ? "accept" : "reject"}`, { method: "POST" }, token);
      onNotice(accept ? `你和 ${user.username} 已成为好友` : `已拒绝 ${user.username} 的好友申请`);
      await Promise.all([load(), onUpdated()]);
    } catch (error) {
      onNotice(error instanceof Error ? error.message : "好友申请处理失败");
    } finally {
      setBusyKey("");
    }
  }

  async function respondGroup(invitationId: number, groupName: string, accept: boolean) {
    setBusyKey(`group-request-${invitationId}`);
    try {
      await api(`/group-invitations/${invitationId}/${accept ? "accept" : "reject"}`, { method: "POST" }, token);
      onNotice(accept ? `已加入群聊“${groupName}”` : `已拒绝加入“${groupName}”`);
      await Promise.all([load(), onUpdated()]);
    } catch (error) {
      onNotice(error instanceof Error ? error.message : "群聊邀请处理失败");
    } finally {
      setBusyKey("");
    }
  }

  return (
    <div className="modal-backdrop action-center-backdrop" role="presentation" onMouseDown={onClose}>
      <section className="modal action-center-modal" role="dialog" aria-modal="true" aria-label={mode === "add-friend" ? "添加好友" : "邀请信息"} onMouseDown={(event) => event.stopPropagation()}>
        <header>
          <div><span className="tiny-label">{mode === "add-friend" ? "FIND PEOPLE" : "REQUEST CENTER"}</span><h3>{mode === "add-friend" ? "添加好友" : "邀请信息"}</h3></div>
          <button type="button" onClick={onClose} aria-label="关闭"><X /></button>
        </header>

        {mode === "add-friend" && (
          <label className="action-search"><Search /><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索用户名" autoFocus /></label>
        )}

        <div className="action-center-scroll">
          {loading ? (
            <div className="action-center-empty"><LoaderCircle className="spin" /><span>正在加载…</span></div>
          ) : mode === "add-friend" ? (
            filteredUsers.length ? filteredUsers.map((user) => {
              const relation = relationByUser.get(user.id);
              const accepted = relation?.friendshipStatus === "accepted";
              const outgoing = relation?.friendshipStatus === "pending" && relation.requestedBy === currentUserId;
              const incoming = relation?.friendshipStatus === "pending" && relation.requestedBy !== currentUserId;
              return (
                <div className="action-user-row" key={user.id}>
                  <Avatar name={user.username} src={user.avatarUrl} size="sm" online={user.online} />
                  <span><b>{user.username}</b><small>{user.bio || (user.online ? "现在在线" : "暂时离线")}</small></span>
                  <button className="action-add-button" type="button" disabled={accepted || outgoing || incoming || !!busyKey} onClick={() => void sendFriendRequest(user)}>
                    {busyKey === `friend-${user.id}` ? <LoaderCircle className="spin" /> : accepted ? <Check /> : <UserPlus />}
                    {accepted ? "已是好友" : outgoing ? "已申请" : incoming ? "待处理" : "添加"}
                  </button>
                </div>
              );
            }) : <div className="action-center-empty"><UserPlus /><span>没有找到匹配的用户</span></div>
          ) : requests.count ? (
            <>
              {requests.friendRequests.map((user) => (
                <div className="request-card" key={`friend-${user.id}`}>
                  <Avatar name={user.username} src={user.avatarUrl} size="sm" />
                  <span><b>{user.username}</b><small>申请添加你为好友</small></span>
                  <div className="request-actions">
                    <button className="request-reject" type="button" disabled={!!busyKey} onClick={() => void respondFriend(user, false)}>拒绝</button>
                    <button type="button" disabled={!!busyKey} onClick={() => void respondFriend(user, true)}>{busyKey === `friend-request-${user.id}` ? <LoaderCircle className="spin" /> : <Check />}同意</button>
                  </div>
                </div>
              ))}
              {requests.groupInvitations.map((invitation) => (
                <div className="request-card" key={`group-${invitation.id}`}>
                  <Avatar name={invitation.groupName} src={invitation.avatarUrl} size="sm" />
                  <span><b>{invitation.groupName}</b><small>{invitation.inviterName} 邀请你加入群聊</small></span>
                  <div className="request-actions">
                    <button className="request-reject" type="button" disabled={!!busyKey} onClick={() => void respondGroup(invitation.id, invitation.groupName, false)}>拒绝</button>
                    <button type="button" disabled={!!busyKey} onClick={() => void respondGroup(invitation.id, invitation.groupName, true)}>{busyKey === `group-request-${invitation.id}` ? <LoaderCircle className="spin" /> : <Users />}加入</button>
                  </div>
                </div>
              ))}
            </>
          ) : <div className="action-center-empty"><Bell /><span>暂时没有新的申请或邀请</span></div>}
        </div>
      </section>
    </div>
  );
}
