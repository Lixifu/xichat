"use client";

import { Bell, Bot, Compass, Gamepad2, Images, LogOut, MessageCirclePlus, Pin, Plus, Search, Settings, UserPlus, Users } from "lucide-react";
import type { MouseEvent as ReactMouseEvent, ReactNode, RefObject } from "react";
import type { Conversation, Friend, User } from "@/lib/types";
import { Avatar } from "../Avatar";
import { conversationPreview, conversationTimeLabel } from "./chatPresentation";

type ChatSidebarProps = {
  view: "chats" | "contacts" | "discover";
  discoverFeature: "moments" | "games" | "ai" | null;
  sidebarOpen: boolean;
  query: string;
  currentUser: User | null;
  conversations: Conversation[];
  friends: Friend[];
  activeConversationId: number | null;
  onlineUserIds: number[];
  pinnedUserIds: number[];
  pinnedConversationIds: number[];
  connectionState: "offline" | "connecting" | "online";
  quickMenuOpen: boolean;
  quickMenuRef: RefObject<HTMLDivElement | null>;
  requestCount: number;
  onViewChange: (view: "chats" | "contacts" | "discover") => void;
  onDiscoverFeature: (feature: "moments" | "games" | "ai") => void;
  onQueryChange: (query: string) => void;
  onSettings: () => void;
  onLogout: () => void;
  onOwnProfile: () => void;
  onToggleQuickMenu: () => void;
  onCreateGroup: () => void;
  onAddFriend: () => void;
  onRequests: () => void;
  onOpenConversation: (conversationId: number) => void;
  onConversationContextMenu: (event: ReactMouseEvent, conversation: Conversation) => void;
  onContactProfile: (userId: number) => void;
  onContactConversation: (userId: number) => void;
  onUserContextMenu: (event: ReactMouseEvent, userId: number, username: string) => void;
};

function EmptyList({ icon, title, hint }: { icon: ReactNode; title: string; hint: string }) {
  return <div className="empty-list"><span>{icon}</span><b>{title}</b><p>{hint}</p></div>;
}

export function ChatSidebar({
  view,
  discoverFeature,
  sidebarOpen,
  query,
  currentUser,
  conversations,
  friends,
  activeConversationId,
  onlineUserIds,
  pinnedUserIds,
  pinnedConversationIds,
  connectionState,
  quickMenuOpen,
  quickMenuRef,
  requestCount,
  onViewChange,
  onDiscoverFeature,
  onQueryChange,
  onSettings,
  onLogout,
  onOwnProfile,
  onToggleQuickMenu,
  onCreateGroup,
  onAddFriend,
  onRequests,
  onOpenConversation,
  onConversationContextMenu,
  onContactProfile,
  onContactConversation,
  onUserContextMenu,
}: ChatSidebarProps) {
  return (
    <>
      <aside className={`rail ${sidebarOpen ? "mobile-show" : ""}`}>
        <div className="rail-logo"><span className="brand-mark">Xi</span></div>
        <nav>
          <button className={view === "chats" ? "active" : ""} onClick={() => onViewChange("chats")} aria-label="消息"><MessageCirclePlus /></button>
          <button className={view === "contacts" ? "active" : ""} onClick={() => onViewChange("contacts")} aria-label="联系人"><Users /></button>
          <button className={view === "discover" ? "active" : ""} onClick={() => onViewChange("discover")} aria-label="发现"><Compass /></button>
        </nav>
        <div className="rail-bottom">
          <button aria-label="设置" onClick={onSettings}><Settings /></button>
          <button onClick={onLogout} aria-label="退出登录"><LogOut /></button>
          <button className="avatar-link" type="button" onClick={onOwnProfile} aria-label="查看我的个人资料">
            <Avatar name={currentUser?.username || "U"} src={currentUser?.avatarUrl} size="sm" online />
          </button>
        </div>
      </aside>

      <aside className={`conversation-panel ${sidebarOpen ? "mobile-show" : ""}`}>
        <header className="panel-heading">
          <div>
            <span className="tiny-label">{view === "chats" ? "收件箱" : view === "contacts" ? "发现伙伴" : "探索更多"}</span>
            <h2>{view === "chats" ? "消息" : view === "contacts" ? "联系人" : "发现"}</h2>
          </div>
          {view !== "discover" && <div className="quick-action-wrap" ref={quickMenuRef}>
            <button className="round-button" onClick={onToggleQuickMenu} aria-label="新建与邀请" aria-haspopup="menu" aria-expanded={quickMenuOpen}>
              <Plus />
              {requestCount > 0 && <i>{requestCount > 9 ? "9+" : requestCount}</i>}
            </button>
            {quickMenuOpen && (
              <div className="quick-action-menu popover-menu" role="menu" aria-label="新建与邀请菜单">
                <button type="button" role="menuitem" onClick={onCreateGroup}><Users /><span><b>创建群聊</b><small>从好友中选择成员</small></span></button>
                <button type="button" role="menuitem" onClick={onAddFriend}><UserPlus /><span><b>添加好友</b><small>搜索并发送好友申请</small></span></button>
                <button type="button" role="menuitem" onClick={onRequests}><Bell /><span><b>邀请信息{requestCount > 0 ? ` · ${requestCount}` : ""}</b><small>处理好友申请与群聊邀请</small></span></button>
              </div>
            )}
          </div>}
        </header>
        {view !== "discover" && <label className="search-box">
          <Search />
          <input value={query} onChange={(event) => onQueryChange(event.target.value)} placeholder={view === "chats" ? "搜索对话" : "搜索用户"} />
        </label>}

        {view !== "discover" && <div className="connection-banner">
          <i className={connectionState} />
          <span>{connectionState === "online" ? "实时服务已连接" : connectionState === "connecting" ? "正在建立连接" : "连接中断，自动重试中"}</span>
        </div>}

        <div className="conversation-list">
          {view === "discover" ? (
            <>
              <button
                className={`discover-row ${discoverFeature === "moments" ? "active" : ""}`}
                type="button"
                onClick={() => onDiscoverFeature("moments")}
              >
                <span className="discover-row-icon"><Images /></span>
                <span className="row-copy"><b>动态</b><small>分享此刻，看看大家的新鲜事</small></span>
              </button>
              <button
                className={`discover-row ${discoverFeature === "games" ? "active" : ""}`}
                type="button"
                onClick={() => onDiscoverFeature("games")}
              >
                <span className="discover-row-icon"><Gamepad2 /></span>
                <span className="row-copy"><b>小游戏</b><small>2048、扫雷，随时放松一下</small></span>
              </button>
              <button
                className={`discover-row ${discoverFeature === "ai" ? "active" : ""}`}
                type="button"
                onClick={() => onDiscoverFeature("ai")}
              >
                <span className="discover-row-icon"><Bot /></span>
                <span className="row-copy"><b>AI 角色</b><small>创建人设，开启有记忆的专属对话</small></span>
              </button>
            </>
          ) : view === "chats" ? (
            conversations.length ? conversations.map((conversation) => {
              const online = conversation.type === "direct" && conversation.peerId ? onlineUserIds.includes(conversation.peerId) : undefined;
              const pinned = pinnedConversationIds.includes(conversation.id) || !!conversation.peerId && pinnedUserIds.includes(conversation.peerId);
              return (
                <button
                  key={conversation.id}
                  className={`conversation-row ${activeConversationId === conversation.id ? "active" : ""} ${pinned ? "pinned" : ""}`}
                  onClick={() => onOpenConversation(conversation.id)}
                  onContextMenu={(event) => onConversationContextMenu(event, conversation)}
                >
                  <Avatar name={conversation.name} src={conversation.avatarUrl} online={online} />
                  <span className="row-copy"><b>{conversation.name}</b><small>{conversationPreview(conversation)}</small></span>
                  <span className="row-meta">
                    <span>{pinned && <Pin className="pin-mark" />}<time>{conversationTimeLabel(conversation.lastMessageAt)}</time></span>
                    {conversation.unread > 0 && <i>{conversation.unread > 99 ? "99+" : conversation.unread}</i>}
                  </span>
                </button>
              );
            }) : <EmptyList icon={<MessageCirclePlus />} title="还没有对话" hint="前往联系人，选择一个人打声招呼。" />
          ) : (
            friends.length ? friends.map((user) => (
              <button
                key={user.id}
                className={`conversation-row contact-row ${pinnedUserIds.includes(user.id) ? "pinned" : ""}`}
                onClick={() => onContactProfile(user.id)}
                onDoubleClick={() => onContactConversation(user.id)}
                onContextMenu={(event) => onUserContextMenu(event, user.id, user.username)}
              >
                <Avatar name={user.username} src={user.avatarUrl} online={onlineUserIds.includes(user.id)} />
                <span className="row-copy"><b>{user.username}</b><small>{user.bio || (onlineUserIds.includes(user.id) ? "现在在线" : "暂时离线")}</small></span>
                <span className="contact-tail">
                  {pinnedUserIds.includes(user.id) && <Pin className="pin-mark" />}
                  <span className="contact-action">单击资料 · 双击聊天</span>
                </span>
              </button>
            )) : <EmptyList icon={<Users />} title="还没有好友" hint="点击右上角加号，搜索并添加好友。" />
          )}
        </div>
        <div className="profile-strip">
          <button className="profile-strip-account" type="button" onClick={onOwnProfile} aria-label="查看我的个人资料">
            <Avatar name={currentUser?.username || "U"} src={currentUser?.avatarUrl} size="sm" online />
            <span><b>{currentUser?.username}</b><small>在线</small></span>
          </button>
          <span className="profile-actions">
            <button onClick={onSettings} aria-label="设置"><Settings /></button>
            <button onClick={onLogout} aria-label="退出"><LogOut /></button>
          </span>
        </div>
      </aside>
    </>
  );
}
