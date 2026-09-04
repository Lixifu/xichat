"use client";

import { FormEvent, MouseEvent as ReactMouseEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, ApiError } from "@/lib/api";
import { useChatStore } from "@/lib/store";
import type { Conversation, Friend, Message, RequestsResponse, User } from "@/lib/types";
import { ActionCenterModal } from "./ActionCenterModal";
import {
  ConversationContextMenu,
  MessageContextMenu,
  UserContextMenu,
} from "./chat/ChatContextMenus";
import { ChatRoom } from "./chat/ChatRoom";
import { ChatSidebar } from "./chat/ChatSidebar";
import type {
  ConversationContextMenuState,
  UserContextMenuState,
} from "./chat/chatPresentation";
import { CreateGroupModal } from "./chat/CreateGroupModal";
import { SettingsModal } from "./chat/SettingsModal";
import { useChatComposer } from "./chat/useChatComposer";
import { useChatPreferences } from "./chat/useChatPreferences";
import { useChatRealtime } from "./chat/useChatRealtime";
import { useConversationMessages } from "./chat/useConversationMessages";
import { useLocalChatState } from "./chat/useLocalChatState";
import { GroupProfileModal } from "./GroupProfileModal";
import { GroupAiProfileModal } from "./GroupAiProfileModal";
import { PasswordModal } from "./PasswordModal";
import { ProfileModal } from "./ProfileModal";
import { GamesPage } from "./discover/GamesPage";
import { DiscoverHome, MomentsPage } from "./discover/MomentsPage";
import { AiCharactersPage } from "./discover/AiCharactersPage";

type ConversationsResponse = { conversations: Conversation[] };
type UsersResponse = { users: User[] };
type FriendsResponse = { friends: Friend[] };
type MessageContextMenuState = { x: number; y: number; message: Message };

export function ChatShell() {
  const store = useChatStore();
  const {
    token,
    currentUser,
    conversations,
    users,
    messages,
    activeConversationId,
    onlineUserIds,
    typingByConversation,
    groupAiThinkingByConversation,
    connectionState,
  } = store;
  const [view, setView] = useState<"chats" | "contacts" | "discover">("chats");
  const [discoverFeature, setDiscoverFeature] = useState<"moments" | "games" | "ai" | null>(null);
  const [query, setQuery] = useState("");
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [notice, setNotice] = useState("");
  const [groupOpen, setGroupOpen] = useState(false);
  const [groupName, setGroupName] = useState("");
  const [groupMembers, setGroupMembers] = useState<number[]>([]);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [profileUserId, setProfileUserId] = useState<number | null>(null);
  const [groupConversationId, setGroupConversationId] = useState<number | null>(null);
  const [groupAiConversationId, setGroupAiConversationId] = useState<number | null>(null);
  const [passwordOpen, setPasswordOpen] = useState(false);
  const [quickMenuOpen, setQuickMenuOpen] = useState(false);
  const [actionCenter, setActionCenter] = useState<"add-friend" | "requests" | null>(null);
  const [friends, setFriends] = useState<Friend[]>([]);
  const [requestCount, setRequestCount] = useState(0);
  const [conversationMenuOpen, setConversationMenuOpen] = useState(false);
  const [userContextMenu, setUserContextMenu] = useState<UserContextMenuState | null>(null);
  const [conversationContextMenu, setConversationContextMenu] = useState<ConversationContextMenuState | null>(null);
  const [messageContextMenu, setMessageContextMenu] = useState<MessageContextMenuState | null>(null);
  const [emojiMenuOpen, setEmojiMenuOpen] = useState(false);
  const [quotedMessage, setQuotedMessage] = useState<Message | null>(null);
  const { preferences, updatePreference } = useChatPreferences();
  const {
    pinnedUserIds,
    pinnedConversationIds,
    clearedConversationIds,
    hiddenConversationIds,
    hiddenMessageIds,
    setConversationHidden,
    togglePinnedUser: togglePinnedUserLocal,
    togglePinnedConversation: togglePinnedConversationLocal,
    removePinnedConversation,
    hideMessage,
    clearConversation,
    restoreConversation,
  } = useLocalChatState(currentUser?.id);
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const conversationMenuRef = useRef<HTMLDivElement | null>(null);
  const quickMenuRef = useRef<HTMLDivElement | null>(null);
  const userContextMenuRef = useRef<HTMLDivElement | null>(null);
  const conversationContextMenuRef = useRef<HTMLDivElement | null>(null);
  const messageContextMenuRef = useRef<HTMLDivElement | null>(null);
  const emojiMenuRef = useRef<HTMLDivElement | null>(null);
  const contactClickTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const activeConversation = conversations.find((conversation) => conversation.id === activeConversationId) || null;

  useEffect(() => () => {
    if (contactClickTimerRef.current) clearTimeout(contactClickTimerRef.current);
  }, []);

  useEffect(() => {
    if (!conversationMenuOpen && !quickMenuOpen && !userContextMenu && !conversationContextMenu && !messageContextMenu && !emojiMenuOpen) return;
    const closeMenus = (event: PointerEvent) => {
      const target = event.target as Node;
      if (conversationMenuRef.current?.contains(target) || quickMenuRef.current?.contains(target) || userContextMenuRef.current?.contains(target) || conversationContextMenuRef.current?.contains(target) || messageContextMenuRef.current?.contains(target) || emojiMenuRef.current?.contains(target)) return;
      setConversationMenuOpen(false);
      setQuickMenuOpen(false);
      setUserContextMenu(null);
      setConversationContextMenu(null);
      setMessageContextMenu(null);
      setEmojiMenuOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setConversationMenuOpen(false);
        setQuickMenuOpen(false);
        setUserContextMenu(null);
        setConversationContextMenu(null);
        setMessageContextMenu(null);
        setEmojiMenuOpen(false);
      }
    };
    const closeOnResize = () => { setQuickMenuOpen(false); setUserContextMenu(null); setConversationContextMenu(null); setMessageContextMenu(null); setEmojiMenuOpen(false); };
    window.addEventListener("pointerdown", closeMenus);
    window.addEventListener("keydown", closeOnEscape);
    window.addEventListener("resize", closeOnResize);
    return () => {
      window.removeEventListener("pointerdown", closeMenus);
      window.removeEventListener("keydown", closeOnEscape);
      window.removeEventListener("resize", closeOnResize);
    };
  }, [conversationMenuOpen, quickMenuOpen, userContextMenu, conversationContextMenu, messageContextMenu, emojiMenuOpen]);

  const showNotice = useCallback((text: string) => {
    setNotice(text);
    window.setTimeout(() => setNotice(""), 2600);
  }, []);

  const loadSidebar = useCallback(async () => {
    if (!token) return;
    try {
      const [conversationData, userData, friendData, requestData] = await Promise.all([
        api<ConversationsResponse>("/conversations", {}, token),
        api<UsersResponse>("/users", {}, token),
        api<FriendsResponse>("/friends", {}, token),
        api<RequestsResponse>("/requests", {}, token),
      ]);
      store.setConversations(conversationData.conversations);
      store.setUsers(userData.users);
      setFriends(friendData.friends);
      setRequestCount(requestData.count);
      userData.users.filter((user) => user.online).forEach((user) => store.setOnline(user.id, true));
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) store.logout();
      else showNotice(error instanceof Error ? error.message : "列表加载失败");
    }
  }, [token, store.setConversations, store.setUsers, store.setOnline, store.logout, showNotice]);

  useEffect(() => {
    loadSidebar();
  }, [loadSidebar]);

  const handleConversationAccessLost = useCallback((
    conversationId: number,
    eventType: "conversation.deleted" | "conversation.left" | "conversation.kicked",
  ) => {
    setGroupConversationId((current) => current === conversationId ? null : current);
    removePinnedConversation(conversationId);
    if (eventType === "conversation.deleted") showNotice("群聊已被解散");
    if (eventType === "conversation.left") showNotice("你已退出群聊");
    if (eventType === "conversation.kicked") showNotice("你已被移出群聊");
  }, [removePinnedConversation, showNotice]);

  const socketRef = useChatRealtime({
    token,
    currentUserId: currentUser?.id,
    loadSidebar,
    showNotice,
    setConversationHidden,
    onConversationAccessLost: handleConversationAccessLost,
  });

  const {
    visibleActiveMessages,
    activeHistoryCleared,
    loadingMessages,
    messageEndRef,
    messageScrollerRef,
    loadMessages,
    messageScrollerChanged,
    markConversationCleared,
  } = useConversationMessages({
    token,
    activeConversationId,
    messages,
    clearedConversationIds,
    hiddenMessageIds,
    socketRef,
    showNotice,
  });

  const {
    composer,
    uploading,
    submitMessage,
    composerChanged,
    insertEmoji,
    selectedFile,
  } = useChatComposer({
    token,
    activeConversationId,
    currentUser,
    quotedMessage,
    socketRef,
    composerRef,
    showNotice,
    clearQuotedMessage: () => setQuotedMessage(null),
    closeEmojiMenu: () => setEmojiMenuOpen(false),
  });

  useEffect(() => {
    if (!activeConversationId) return;
    setQuotedMessage(null);
    setMessageContextMenu(null);
    setEmojiMenuOpen(false);
  }, [activeConversationId]);

  const filteredConversations = useMemo(() => {
    const filtered = conversations.filter((conversation) => !hiddenConversationIds.includes(conversation.id) && conversation.name.toLowerCase().includes(query.toLowerCase()));
    return [...filtered].sort((left, right) => {
      const leftPinned = pinnedConversationIds.includes(left.id) || !!left.peerId && pinnedUserIds.includes(left.peerId);
      const rightPinned = pinnedConversationIds.includes(right.id) || !!right.peerId && pinnedUserIds.includes(right.peerId);
      return Number(rightPinned) - Number(leftPinned);
    });
  }, [conversations, query, pinnedUserIds, pinnedConversationIds, hiddenConversationIds]);
  const acceptedFriends = useMemo(() => friends.filter((friend) => friend.friendshipStatus === "accepted"), [friends]);
  const filteredUsers = useMemo(() => {
    const filtered = acceptedFriends.filter((user) => user.username.toLowerCase().includes(query.toLowerCase()));
    return [...filtered].sort((left, right) => {
      const pinDifference = Number(pinnedUserIds.includes(right.id)) - Number(pinnedUserIds.includes(left.id));
      return pinDifference || left.username.localeCompare(right.username, "zh-CN");
    });
  }, [acceptedFriends, query, pinnedUserIds]);

  function openConversation(id: number) {
    setConversationMenuOpen(false);
    setUserContextMenu(null);
    setConversationContextMenu(null);
    setMessageContextMenu(null);
    setConversationHidden(id, false);
    store.setActiveConversation(id);
    setSidebarOpen(false);
  }

  function openUserContextMenu(event: ReactMouseEvent, userId: number, username: string) {
    event.preventDefault();
    setConversationMenuOpen(false);
    setConversationContextMenu(null);
    setMessageContextMenu(null);
    setEmojiMenuOpen(false);
    setUserContextMenu({
      x: Math.max(10, Math.min(event.clientX, window.innerWidth - 190)),
      y: Math.max(10, Math.min(event.clientY, window.innerHeight - 136)),
      userId,
      username,
    });
  }

  function openConversationContextMenu(event: ReactMouseEvent, conversation: Conversation) {
    event.preventDefault();
    setConversationMenuOpen(false);
    setUserContextMenu(null);
    setMessageContextMenu(null);
    setEmojiMenuOpen(false);
    setConversationContextMenu({
      x: Math.max(10, Math.min(event.clientX, window.innerWidth - 210)),
      y: Math.max(10, Math.min(event.clientY, window.innerHeight - (conversation.type === "group" ? 136 : 194))),
      conversation,
    });
  }

  function openMessageContextMenu(event: ReactMouseEvent, message: Message) {
    event.preventDefault();
    setConversationMenuOpen(false);
    setUserContextMenu(null);
    setConversationContextMenu(null);
    setEmojiMenuOpen(false);
    setMessageContextMenu({
      x: Math.max(10, Math.min(event.clientX, window.innerWidth - 190)),
      y: Math.max(10, Math.min(event.clientY, window.innerHeight -
        (message.senderType !== "ai" && message.senderId === currentUser?.id ? 250 : 252))),
      message,
    });
  }

  async function copyMessage(message: Message) {
    const value = message.content;
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(value);
      else {
        const temporary = document.createElement("textarea");
        temporary.value = value;
        temporary.style.position = "fixed";
        temporary.style.opacity = "0";
        document.body.appendChild(temporary);
        temporary.select();
        document.execCommand("copy");
        temporary.remove();
      }
      showNotice(message.messageType === "text" ? "消息已复制" : "文件地址已复制");
    } catch {
      showNotice("复制失败，请重试");
    } finally {
      setMessageContextMenu(null);
    }
  }

  function quoteMessage(message: Message) {
    setQuotedMessage(message);
    setMessageContextMenu(null);
    window.setTimeout(() => composerRef.current?.focus(), 0);
  }

  async function reportMessage(message: Message) {
    const reason = window.prompt("请输入举报原因（3–500 个字符）：");
    if (reason === null) return;
    const normalized = reason.trim();
    if (Array.from(normalized).length < 3 || Array.from(normalized).length > 500) {
      showNotice("举报原因必须为 3–500 个字符");
      return;
    }
    try {
      await api("/reports", {
        method: "POST",
        body: JSON.stringify({ targetType: "message", targetId: message.id, reason: normalized }),
      }, token || undefined);
      showNotice("举报已提交，管理员会尽快处理");
    } catch (error) {
      showNotice(error instanceof Error ? error.message : "举报提交失败");
    } finally {
      setMessageContextMenu(null);
    }
  }

  function canRecallMessage(message: Message) {
    if (!currentUser || !message.id || message.recalled) return false;
    if (message.senderType !== "ai" && message.senderId === currentUser.id) return true;
    return activeConversation?.type === "group" &&
      (activeConversation.currentUserRole === "owner" || activeConversation.currentUserRole === "admin");
  }

  async function recallMessage(message: Message) {
    if (!token || !currentUser || !message.id || !canRecallMessage(message)) return;
    setMessageContextMenu(null);
    try {
      const result = await api<{ content?: string }>(`/messages/${message.id}/recall`, { method: "POST" }, token);
      store.recallMessage(message.conversationId, message.id, result.content || `${currentUser.username} 撤回了一条消息`);
      if (quotedMessage?.id === message.id) setQuotedMessage(null);
      showNotice("消息已撤回");
    } catch (error) {
      showNotice(error instanceof Error ? error.message : "消息撤回失败");
    }
  }

  function hideMessageLocally(message: Message) {
    if (!message.id) return;
    hideMessage(message.id);
    if (quotedMessage?.id === message.id) setQuotedMessage(null);
    setMessageContextMenu(null);
    showNotice("消息已从当前账号本机隐藏，不影响其他人");
  }

  function togglePinnedUser(userId: number) {
    togglePinnedUserLocal(userId);
    setUserContextMenu(null);
    setConversationContextMenu(null);
  }

  function togglePinnedConversation(conversationId: number) {
    togglePinnedConversationLocal(conversationId);
    setConversationContextMenu(null);
  }

  function hideConversation(conversationId: number) {
    setConversationHidden(conversationId, true);
    if (activeConversationId === conversationId) store.setActiveConversation(null);
    setConversationContextMenu(null);
    showNotice("对话已从消息列表隐藏，聊天记录仍然保留");
  }

  function removeGroupLocally(conversationId: number) {
    store.removeConversation(conversationId);
    setGroupConversationId(null);
    removePinnedConversation(conversationId);
  }

  function showContactProfile(userId: number) {
    if (contactClickTimerRef.current) clearTimeout(contactClickTimerRef.current);
    contactClickTimerRef.current = setTimeout(() => {
      setProfileUserId(userId);
      contactClickTimerRef.current = null;
    }, 420);
  }

  function openContactConversation(userId: number) {
    if (contactClickTimerRef.current) {
      clearTimeout(contactClickTimerRef.current);
      contactClickTimerRef.current = null;
    }
    setProfileUserId(null);
    void startDirect(userId);
  }

  function clearLocalHistory() {
    if (!activeConversationId) return;
    clearConversation(activeConversationId);
    store.setMessages(activeConversationId, []);
    markConversationCleared(activeConversationId);
    setConversationMenuOpen(false);
    showNotice("本地会话历史已清空，对方不会受到影响");
  }

  async function restoreLocalHistory() {
    if (!activeConversationId) return;
    restoreConversation(activeConversationId);
    store.setMessages(activeConversationId, []);
    setConversationMenuOpen(false);
    await loadMessages(activeConversationId);
    showNotice("会话历史已恢复");
  }

  async function startDirect(userId: number) {
    if (!token) return;
    try {
      const result = await api<{ conversation: Conversation }>("/conversations", {
        method: "POST",
        body: JSON.stringify({ type: "direct", memberIds: [userId] }),
      }, token);
      await loadSidebar();
      setConversationHidden(result.conversation.id, false);
      store.setActiveConversation(result.conversation.id);
      setView("chats");
      setSidebarOpen(false);
    } catch (error) {
      showNotice(error instanceof Error ? error.message : "无法发起会话");
    }
  }

  async function createGroup(event: FormEvent) {
    event.preventDefault();
    if (!token || !groupName.trim() || groupMembers.length < 1) return;
    try {
      const result = await api<{ conversation: Conversation }>("/conversations", {
        method: "POST",
        body: JSON.stringify({ type: "group", name: groupName.trim(), memberIds: groupMembers }),
      }, token);
      setGroupOpen(false);
      setGroupName("");
      setGroupMembers([]);
      await loadSidebar();
      store.setActiveConversation(result.conversation.id);
    } catch (error) {
      showNotice(error instanceof Error ? error.message : "群聊创建失败");
    }
  }

  async function logout() {
    try { if (token) await api("/auth/logout", { method: "POST" }, token); } catch { /* local logout still succeeds */ }
    store.logout();
  }

  function openOwnProfile() {
    if (!currentUser) return;
    setSettingsOpen(false);
    setProfileUserId(currentUser.id);
  }

  function changeView(nextView: "chats" | "contacts" | "discover") {
    setView(nextView);
    setQuery("");
    setQuickMenuOpen(false);
    if (nextView === "discover") setDiscoverFeature(null);
  }

  function openDiscoverFeature(feature: "moments" | "games" | "ai") {
    setDiscoverFeature(feature);
    setSidebarOpen(false);
  }

  return (
    <main className={`chat-page ${preferences.compactMode ? "compact-mode" : ""}`}>
      {notice && <div className="toast">{notice}</div>}
      <ChatSidebar
        view={view}
        discoverFeature={discoverFeature}
        sidebarOpen={sidebarOpen}
        query={query}
        currentUser={currentUser}
        conversations={filteredConversations}
        friends={filteredUsers}
        activeConversationId={activeConversationId}
        onlineUserIds={onlineUserIds}
        pinnedUserIds={pinnedUserIds}
        pinnedConversationIds={pinnedConversationIds}
        connectionState={connectionState}
        quickMenuOpen={quickMenuOpen}
        quickMenuRef={quickMenuRef}
        requestCount={requestCount}
        onViewChange={changeView}
        onDiscoverFeature={openDiscoverFeature}
        onQueryChange={setQuery}
        onSettings={() => setSettingsOpen(true)}
        onLogout={() => void logout()}
        onOwnProfile={openOwnProfile}
        onToggleQuickMenu={() => setQuickMenuOpen((open) => !open)}
        onCreateGroup={() => { setQuickMenuOpen(false); setGroupOpen(true); }}
        onAddFriend={() => { setQuickMenuOpen(false); setActionCenter("add-friend"); }}
        onRequests={() => { setQuickMenuOpen(false); setActionCenter("requests"); }}
        onOpenConversation={openConversation}
        onConversationContextMenu={openConversationContextMenu}
        onContactProfile={showContactProfile}
        onContactConversation={openContactConversation}
        onUserContextMenu={openUserContextMenu}
      />

      {view === "discover" ? (
        discoverFeature === "moments" && token && currentUser ? (
          <MomentsPage
            token={token}
            currentUser={currentUser}
            onBack={() => setSidebarOpen(true)}
            onNotice={showNotice}
            onOpenProfile={setProfileUserId}
          />
        ) : discoverFeature === "games" ? (
          <GamesPage onBack={() => setSidebarOpen(true)} />
        ) : discoverFeature === "ai" && token ? (
          <AiCharactersPage
            token={token}
            onBack={() => setSidebarOpen(true)}
            onNotice={showNotice}
          />
        ) : <DiscoverHome onBack={() => setSidebarOpen(true)} />
      ) : <ChatRoom
        conversation={activeConversation}
        messages={visibleActiveMessages}
        currentUser={currentUser}
        onlineUserIds={onlineUserIds}
        typingUsers={activeConversation ? typingByConversation[activeConversation.id] || [] : []}
        aiThinkingName={activeConversation
          ? groupAiThinkingByConversation[activeConversation.id]
          : undefined}
        conversationMenuOpen={conversationMenuOpen}
        activeHistoryCleared={activeHistoryCleared}
        loadingMessages={loadingMessages}
        quotedMessage={quotedMessage}
        emojiMenuOpen={emojiMenuOpen}
        uploading={uploading}
        composer={composer}
        enterToSend={preferences.enterToSend}
        conversationMenuRef={conversationMenuRef}
        messageScrollerRef={messageScrollerRef}
        messageEndRef={messageEndRef}
        emojiMenuRef={emojiMenuRef}
        fileInputRef={fileInputRef}
        composerRef={composerRef}
        onBack={() => setSidebarOpen(true)}
        onOpenUserProfile={setProfileUserId}
        onOpenAiProfile={setGroupAiConversationId}
        onOpenGroupProfile={setGroupConversationId}
        onToggleConversationMenu={() => {
          setUserContextMenu(null);
          setEmojiMenuOpen(false);
          setConversationMenuOpen((open) => !open);
        }}
        onCloseConversationMenu={() => setConversationMenuOpen(false)}
        onClearHistory={clearLocalHistory}
        onRestoreHistory={() => void restoreLocalHistory()}
        onScroll={messageScrollerChanged}
        onMessageContextMenu={openMessageContextMenu}
        onCancelQuote={() => setQuotedMessage(null)}
        onToggleEmojiMenu={() => {
          setMessageContextMenu(null);
          setEmojiMenuOpen((open) => !open);
        }}
        onInsertEmoji={insertEmoji}
        onSelectFile={(event) => void selectedFile(event)}
        onComposerChange={composerChanged}
        onSubmitMessage={submitMessage}
      />}

      {groupOpen && (
        <CreateGroupModal
          groupName={groupName}
          selectedMemberIds={groupMembers}
          friends={acceptedFriends}
          onlineUserIds={onlineUserIds}
          onClose={() => setGroupOpen(false)}
          onSubmit={createGroup}
          onNameChange={setGroupName}
          onSelectedMemberIdsChange={setGroupMembers}
        />
      )}

      {actionCenter && token && currentUser && (
        <ActionCenterModal
          mode={actionCenter}
          token={token}
          currentUserId={currentUser.id}
          onClose={() => setActionCenter(null)}
          onNotice={showNotice}
          onUpdated={loadSidebar}
        />
      )}

      {settingsOpen && (
        <SettingsModal
          currentUser={currentUser}
          connectionState={connectionState}
          preferences={preferences}
          onClose={() => setSettingsOpen(false)}
          onOpenProfile={openOwnProfile}
          onOpenPassword={() => { setSettingsOpen(false); setPasswordOpen(true); }}
          onLogout={() => void logout()}
          onPreferenceChange={updatePreference}
        />
      )}

      {profileUserId && token && currentUser && (
        <ProfileModal
          userId={profileUserId}
          token={token}
          currentUser={currentUser}
          onClose={() => setProfileUserId(null)}
          onSession={store.setSession}
          onNotice={showNotice}
          isFriend={friends.some((friend) => friend.id === profileUserId && friend.friendshipStatus === "accepted")}
          onFriendDeleted={loadSidebar}
        />
      )}

      {groupConversationId && token && (
        <GroupProfileModal
          conversationId={groupConversationId}
          token={token}
          currentUserId={currentUser?.id || 0}
          onClose={() => setGroupConversationId(null)}
          onNotice={showNotice}
          onUpdated={loadSidebar}
          onDeleted={() => removeGroupLocally(groupConversationId)}
          onLeft={() => removeGroupLocally(groupConversationId)}
          onOpenAiProfile={setGroupAiConversationId}
        />
      )}

      {groupAiConversationId && token && (
        <GroupAiProfileModal
          conversationId={groupAiConversationId}
          token={token}
          onClose={() => setGroupAiConversationId(null)}
          onNotice={showNotice}
        />
      )}

      {(passwordOpen || currentUser?.mustChangePassword) && token && <PasswordModal
        token={token}
        required={!!currentUser?.mustChangePassword}
        onClose={() => setPasswordOpen(false)}
        onNotice={showNotice}
        onChanged={() => {
          if (currentUser) store.setSession(token, { ...currentUser, mustChangePassword: false });
        }}
      />}

      {conversationContextMenu && (
        <ConversationContextMenu
          state={conversationContextMenu}
          menuRef={conversationContextMenuRef}
          pinnedUserIds={pinnedUserIds}
          pinnedConversationIds={pinnedConversationIds}
          onOpenConversation={openConversation}
          onTogglePinnedUser={togglePinnedUser}
          onTogglePinnedConversation={togglePinnedConversation}
          onHideConversation={hideConversation}
        />
      )}

      {userContextMenu && (
        <UserContextMenu
          state={userContextMenu}
          menuRef={userContextMenuRef}
          pinned={pinnedUserIds.includes(userContextMenu.userId)}
          onStartDirect={(userId) => {
            setUserContextMenu(null);
            void startDirect(userId);
          }}
          onTogglePinned={togglePinnedUser}
        />
      )}

      {messageContextMenu && (
        <MessageContextMenu
          state={messageContextMenu}
          menuRef={messageContextMenuRef}
          currentUserId={currentUser?.id}
          canRecall={canRecallMessage(messageContextMenu.message)}
          onCopy={(message) => void copyMessage(message)}
          onQuote={quoteMessage}
          onRecall={(message) => void recallMessage(message)}
          onReport={(message) => void reportMessage(message)}
          onHide={hideMessageLocally}
        />
      )}
    </main>
  );
}
