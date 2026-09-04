"use client";

import { ArrowLeft, History, MoreHorizontal, Paperclip, Quote, Send, Smile, Trash2, UserRound, Users, X } from "lucide-react";
import type {
  ChangeEvent,
  FormEvent,
  KeyboardEvent,
  MouseEvent as ReactMouseEvent,
  RefObject,
  UIEvent,
} from "react";
import type { Conversation, Message, User } from "@/lib/types";
import { Avatar } from "../Avatar";
import { commonEmojis } from "./chatPresentation";
import { MessageBubble } from "./MessageBubble";

type ChatRoomProps = {
  conversation: Conversation | null;
  messages: Message[];
  currentUser: User | null;
  onlineUserIds: number[];
  typingUsers: string[];
  aiThinkingName?: string;
  conversationMenuOpen: boolean;
  activeHistoryCleared: boolean;
  loadingMessages: boolean;
  quotedMessage: Message | null;
  emojiMenuOpen: boolean;
  uploading: boolean;
  composer: string;
  enterToSend: boolean;
  conversationMenuRef: RefObject<HTMLDivElement | null>;
  messageScrollerRef: RefObject<HTMLDivElement | null>;
  messageEndRef: RefObject<HTMLDivElement | null>;
  emojiMenuRef: RefObject<HTMLDivElement | null>;
  fileInputRef: RefObject<HTMLInputElement | null>;
  composerRef: RefObject<HTMLTextAreaElement | null>;
  onBack: () => void;
  onOpenUserProfile: (userId: number) => void;
  onOpenAiProfile: (conversationId: number) => void;
  onOpenGroupProfile: (conversationId: number) => void;
  onToggleConversationMenu: () => void;
  onCloseConversationMenu: () => void;
  onClearHistory: () => void;
  onRestoreHistory: () => void;
  onScroll: (event: UIEvent<HTMLDivElement>) => void;
  onMessageContextMenu: (event: ReactMouseEvent, message: Message) => void;
  onCancelQuote: () => void;
  onToggleEmojiMenu: () => void;
  onInsertEmoji: (emoji: string) => void;
  onSelectFile: (event: ChangeEvent<HTMLInputElement>) => void;
  onComposerChange: (value: string) => void;
  onSubmitMessage: (event: FormEvent) => void;
};

export function ChatRoom({
  conversation,
  messages,
  currentUser,
  onlineUserIds,
  typingUsers,
  aiThinkingName,
  conversationMenuOpen,
  activeHistoryCleared,
  loadingMessages,
  quotedMessage,
  emojiMenuOpen,
  uploading,
  composer,
  enterToSend,
  conversationMenuRef,
  messageScrollerRef,
  messageEndRef,
  emojiMenuRef,
  fileInputRef,
  composerRef,
  onBack,
  onOpenUserProfile,
  onOpenAiProfile,
  onOpenGroupProfile,
  onToggleConversationMenu,
  onCloseConversationMenu,
  onClearHistory,
  onRestoreHistory,
  onScroll,
  onMessageContextMenu,
  onCancelQuote,
  onToggleEmojiMenu,
  onInsertEmoji,
  onSelectFile,
  onComposerChange,
  onSubmitMessage,
}: ChatRoomProps) {
  function composerKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    const sendWithEnter = enterToSend && event.key === "Enter" && !event.shiftKey;
    const sendWithShortcut = !enterToSend && event.key === "Enter" && (event.ctrlKey || event.metaKey);
    if (sendWithEnter || sendWithShortcut) {
      event.preventDefault();
      onSubmitMessage(event as unknown as FormEvent);
    }
  }

  return (
    <section className={`chat-room ${conversation ? "has-active" : ""}`}>
      {conversation ? (
        <>
          <header className="chat-header">
            <button className="mobile-back" onClick={onBack} aria-label="返回"><ArrowLeft /></button>
            {conversation.peerId ? (
              <button className="avatar-link header-avatar-link" type="button" onClick={() => onOpenUserProfile(conversation.peerId!)} aria-label={`查看 ${conversation.name} 的个人资料`}>
                <Avatar name={conversation.name} src={conversation.avatarUrl} online={onlineUserIds.includes(conversation.peerId)} />
              </button>
            ) : (
              <button className="avatar-link header-avatar-link" type="button" onClick={() => onOpenGroupProfile(conversation.id)} aria-label={`查看 ${conversation.name} 的群聊资料`}>
                <Avatar name={conversation.name} src={conversation.avatarUrl} />
              </button>
            )}
            <div className="chat-title">
              <h3>{conversation.name}</h3>
              <span>
                {aiThinkingName
                  ? `${aiThinkingName} 正在思考…`
                  : typingUsers.length
                  ? `${typingUsers.join("、")} 正在输入…`
                  : conversation.type === "group"
                    ? `${conversation.memberCount || 1} 位成员`
                    : conversation.peerId && onlineUserIds.includes(conversation.peerId) ? "在线" : "离线"}
              </span>
            </div>
            <div className="header-actions" ref={conversationMenuRef}>
              <button type="button" aria-label="会话菜单" aria-haspopup="menu" aria-expanded={conversationMenuOpen} onClick={onToggleConversationMenu}><MoreHorizontal /></button>
              {conversationMenuOpen && (
                <div className="conversation-menu popover-menu" role="menu" aria-label="当前会话操作">
                  {conversation.peerId && (
                    <button type="button" role="menuitem" onClick={() => { onCloseConversationMenu(); onOpenUserProfile(conversation.peerId!); }}>
                      <UserRound /><span><b>用户信息</b><small>查看对方个人资料</small></span>
                    </button>
                  )}
                  {conversation.type === "group" && (
                    <button type="button" role="menuitem" onClick={() => { onCloseConversationMenu(); onOpenGroupProfile(conversation.id); }}>
                      <Users /><span><b>{conversation.currentUserRole === "member" ? "群聊介绍" : "群聊管理"}</b><small>{conversation.currentUserRole === "member" ? "查看群资料与成员" : "编辑群资料与成员权限"}</small></span>
                    </button>
                  )}
                  <button type="button" role="menuitem" disabled={activeHistoryCleared} onClick={onClearHistory}>
                    <Trash2 /><span><b>清空会话</b><small>仅清空本机显示</small></span>
                  </button>
                  <button type="button" role="menuitem" disabled={!activeHistoryCleared} onClick={onRestoreHistory}>
                    <History /><span><b>恢复会话历史</b><small>重新载入已隐藏消息</small></span>
                  </button>
                </div>
              )}
            </div>
          </header>

          <div className="message-scroller" ref={messageScrollerRef} onScroll={onScroll}>
            {activeHistoryCleared && (
              <div className="local-history-note">
                <History /><span>较早的会话历史已在本机隐藏</span>
                <button type="button" onClick={onRestoreHistory}>恢复</button>
              </div>
            )}
            {loadingMessages && messages.length > 0 && <div className="message-loading">正在加载更早的消息…</div>}
            {messages.length === 0 && !loadingMessages && !activeHistoryCleared && (
              <div className="conversation-start">
                <Avatar name={conversation.name} src={conversation.avatarUrl} size="lg" />
                <h3>你们的故事从这里开始</h3>
                <p>向 {conversation.name} 发送第一条消息吧。</p>
              </div>
            )}
            <div className="message-stack">
              {messages.map((message, index) => {
                const mine = message.senderType !== "ai" && message.senderId === currentUser?.id;
                const previous = messages[index - 1];
                const grouped = previous?.senderId === message.senderId &&
                  (previous.senderType || "user") === (message.senderType || "user") &&
                  new Date(message.createdAt).getTime() - new Date(previous.createdAt).getTime() < 5 * 60 * 1000;
                return (
                  <MessageBubble
                    key={message.id || message.clientRequestId}
                    message={message}
                    mine={mine}
                    grouped={grouped}
                    showName={conversation.type === "group"}
                    ownUser={currentUser || undefined}
                    onAvatarClick={() => {
                      if (message.senderType === "ai") onOpenAiProfile(message.conversationId);
                      else onOpenUserProfile(message.senderId);
                    }}
                    onContextMenu={(event) => onMessageContextMenu(event, message)}
                  />
                );
              })}
            </div>
            <div ref={messageEndRef} />
          </div>

          <form className="composer" onSubmit={onSubmitMessage}>
            {quotedMessage && (
              <div className="composer-quote">
                <Quote />
                <span>
                  <b>引用 {quotedMessage.senderName}</b>
                  <small>{quotedMessage.messageType === "text" ? quotedMessage.content : quotedMessage.messageType === "image" ? "[图片]" : "[文件]"}</small>
                </span>
                <button type="button" onClick={onCancelQuote} aria-label="取消引用"><X /></button>
              </div>
            )}
            <div className="composer-tools" ref={emojiMenuRef}>
              <button type="button" aria-label="选择表情" aria-haspopup="menu" aria-expanded={emojiMenuOpen} onClick={onToggleEmojiMenu}><Smile /></button>
              {emojiMenuOpen && (
                <div className="emoji-menu" role="menu" aria-label="常用表情">
                  <span>常用表情</span>
                  <div>
                    {commonEmojis.map((emoji) => <button type="button" role="menuitem" aria-label={`表情 ${emoji}`} key={emoji} onClick={() => onInsertEmoji(emoji)}>{emoji}</button>)}
                  </div>
                </div>
              )}
              <button type="button" aria-label="添加附件" onClick={() => fileInputRef.current?.click()} disabled={uploading}><Paperclip /></button>
              <input ref={fileInputRef} hidden type="file" accept="image/jpeg,image/png,image/gif,image/webp,.pdf,.txt,.zip,.doc,.docx" onChange={onSelectFile} />
            </div>
            <textarea
              ref={composerRef}
              rows={1}
              value={composer}
              onChange={(event) => onComposerChange(event.target.value)}
              onKeyDown={composerKeyDown}
              placeholder={uploading ? "正在上传…" : `发消息给 ${conversation.name}`}
              maxLength={8000}
            />
            <button className="send-button" type="submit" disabled={!composer.trim() || uploading} aria-label="发送"><Send /></button>
            <span className="composer-tip">{enterToSend ? "Enter 发送 · Shift + Enter 换行" : "Ctrl / ⌘ + Enter 发送"}</span>
          </form>
        </>
      ) : null}
    </section>
  );
}
