"use client";

import { Copy, Flag, MessageSquareText, Pin, PinOff, Quote, Trash2, Undo2 } from "lucide-react";
import type { RefObject } from "react";
import type { Message } from "@/lib/types";
import type { ConversationContextMenuState, UserContextMenuState } from "./chatPresentation";

type MenuRef = RefObject<HTMLDivElement | null>;

type ConversationContextMenuProps = {
  state: ConversationContextMenuState;
  menuRef: MenuRef;
  pinnedUserIds: number[];
  pinnedConversationIds: number[];
  onOpenConversation: (conversationId: number) => void;
  onTogglePinnedUser: (userId: number) => void;
  onTogglePinnedConversation: (conversationId: number) => void;
  onHideConversation: (conversationId: number) => void;
};

export function ConversationContextMenu({
  state,
  menuRef,
  pinnedUserIds,
  pinnedConversationIds,
  onOpenConversation,
  onTogglePinnedUser,
  onTogglePinnedConversation,
  onHideConversation,
}: ConversationContextMenuProps) {
  const target = state.conversation;
  const pinned = target.type === "group"
    ? pinnedConversationIds.includes(target.id)
    : !!target.peerId && pinnedUserIds.includes(target.peerId);

  return (
    <div
      className="conversation-context-menu popover-menu"
      role="menu"
      aria-label={`${target.name} 会话操作`}
      ref={menuRef}
      style={{ left: state.x, top: state.y }}
    >
      <button type="button" role="menuitem" onClick={() => onOpenConversation(target.id)}>
        <MessageSquareText />
        <span><b>{target.type === "group" ? "打开群聊" : "发消息"}</b><small>进入当前对话页面</small></span>
      </button>
      <button type="button" role="menuitem" onClick={() => target.type === "group" || !target.peerId ? onTogglePinnedConversation(target.id) : onTogglePinnedUser(target.peerId)}>
        {pinned ? <PinOff /> : <Pin />}
        <span><b>{pinned ? "取消置顶" : target.type === "group" ? "置顶群聊" : "置顶用户"}</b><small>{pinned ? "恢复默认排序" : "固定显示在消息列表顶部"}</small></span>
      </button>
      {target.type === "direct" && (
        <button className="danger-menu-item" type="button" role="menuitem" onClick={() => onHideConversation(target.id)}>
          <Trash2 /><span><b>删除聊天</b><small>仅从当前消息列表隐藏</small></span>
        </button>
      )}
    </div>
  );
}

type UserContextMenuProps = {
  state: UserContextMenuState;
  menuRef: MenuRef;
  pinned: boolean;
  onStartDirect: (userId: number) => void;
  onTogglePinned: (userId: number) => void;
};

export function UserContextMenu({
  state,
  menuRef,
  pinned,
  onStartDirect,
  onTogglePinned,
}: UserContextMenuProps) {
  return (
    <div
      className="user-context-menu popover-menu"
      role="menu"
      aria-label={`${state.username} 操作`}
      ref={menuRef}
      style={{ left: state.x, top: state.y }}
    >
      <button type="button" role="menuitem" onClick={() => onStartDirect(state.userId)}>
        <MessageSquareText /><span><b>发消息</b><small>打开与该用户的对话</small></span>
      </button>
      <button type="button" role="menuitem" onClick={() => onTogglePinned(state.userId)}>
        {pinned ? <PinOff /> : <Pin />}
        <span><b>{pinned ? "取消置顶" : "置顶用户"}</b><small>{pinned ? "恢复默认排序" : "固定显示在列表顶部"}</small></span>
      </button>
    </div>
  );
}

type MessageContextMenuProps = {
  state: { x: number; y: number; message: Message };
  menuRef: MenuRef;
  currentUserId?: number;
  canRecall: boolean;
  onCopy: (message: Message) => void;
  onQuote: (message: Message) => void;
  onRecall: (message: Message) => void;
  onReport: (message: Message) => void;
  onHide: (message: Message) => void;
};

export function MessageContextMenu({
  state,
  menuRef,
  currentUserId,
  canRecall,
  onCopy,
  onQuote,
  onRecall,
  onReport,
  onHide,
}: MessageContextMenuProps) {
  const { message } = state;
  return (
    <div
      className="message-context-menu popover-menu"
      role="menu"
      aria-label="消息操作"
      ref={menuRef}
      style={{ left: state.x, top: state.y }}
    >
      {!message.recalled && (
        <button type="button" role="menuitem" onClick={() => onCopy(message)}>
          <Copy /><span><b>复制消息</b><small>{message.messageType === "text" ? "复制消息文字" : "复制文件地址"}</small></span>
        </button>
      )}
      {!message.recalled && (
        <button type="button" role="menuitem" onClick={() => onQuote(message)}>
          <Quote /><span><b>引用消息</b><small>在下一条消息中引用</small></span>
        </button>
      )}
      {canRecall && (
        <button type="button" role="menuitem" onClick={() => onRecall(message)}>
          <Undo2 /><span><b>撤回消息</b><small>{message.senderType !== "ai" && message.senderId === currentUserId ? "仅支持发送后 10 分钟内撤回" : "以群管理员身份撤回此消息"}</small></span>
        </button>
      )}
      {!!message.id && (message.senderType === "ai" || message.senderId !== currentUserId) && (
        <button type="button" role="menuitem" onClick={() => onReport(message)}>
          <Flag /><span><b>举报消息</b><small>提交给管理员审核处理</small></span>
        </button>
      )}
      {!!message.id && (
        <button className="danger-menu-item" type="button" role="menuitem" onClick={() => onHide(message)}>
          <Trash2 /><span><b>删除消息</b><small>仅在当前账号本机隐藏</small></span>
        </button>
      )}
    </div>
  );
}
