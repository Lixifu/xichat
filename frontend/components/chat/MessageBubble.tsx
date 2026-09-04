"use client";

import { CheckCheck, FileText, Quote } from "lucide-react";
import type { MouseEvent as ReactMouseEvent } from "react";
import type { Message, User } from "@/lib/types";
import { Avatar } from "../Avatar";

type MessageQuote = {
  messageId?: number;
  senderId: number;
  senderName: string;
  content: string;
  messageType: Message["messageType"];
};

type MessageBubbleProps = {
  message: Message;
  mine: boolean;
  grouped: boolean;
  showName: boolean;
  ownUser?: User;
  onAvatarClick: (userId: number) => void;
  onContextMenu: (event: ReactMouseEvent) => void;
};

function messageTime(value: string) {
  return new Date(value).toLocaleString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

export function MessageBubble({
  message,
  mine,
  grouped,
  showName,
  ownUser,
  onAvatarClick,
  onContextMenu,
}: MessageBubbleProps) {
  const fileName = String(message.metadata?.fileName || "下载文件");
  const rawQuote = message.metadata?.quote;
  const quote = rawQuote && typeof rawQuote === "object" ? rawQuote as Partial<MessageQuote> : null;

  return (
    <article className={`message-row ${mine ? "mine" : "theirs"} ${grouped ? "grouped" : ""} ${message.recalled ? "recalled" : ""} ${message.senderType === "ai" ? "ai-message" : ""}`} onContextMenu={onContextMenu}>
      {!mine && !grouped ? (
        <button className="avatar-link message-avatar-link" type="button" onClick={() => onAvatarClick(message.senderId)} aria-label={`查看 ${message.senderName} 的个人资料`}>
          <Avatar name={message.senderName} src={message.senderAvatar} size="sm" />
        </button>
      ) : !mine ? <span className="avatar-spacer" /> : null}
      <div className="message-body">
        {!mine && showName && !grouped && <span className="sender-name">{message.senderName}</span>}
        <div className={`bubble bubble-${message.messageType}`}>
          {quote?.senderName && (
            <div className="quoted-message">
              <Quote />
              <span>
                <b>{quote.senderName}</b>
                <small>{quote.messageType === "text" ? quote.content : quote.messageType === "image" ? "[图片]" : "[文件]"}</small>
              </span>
            </div>
          )}
          {message.messageType === "image" ? (
            <a href={message.content} target="_blank" rel="noreferrer"><img src={message.content} alt={fileName} /></a>
          ) : message.messageType === "file" ? (
            <a className="file-message" href={message.content} target="_blank" rel="noreferrer">
              <span><FileText /></span>
              <span>
                <b>{fileName}</b>
                <small>{Number(message.metadata?.size || 0) ? `${(Number(message.metadata?.size) / 1024).toFixed(1)} KB` : "附件"}</small>
              </span>
            </a>
          ) : (
            <p>{message.content}</p>
          )}
        </div>
        <span className="message-meta">
          <time>{messageTime(message.createdAt)}</time>
          {mine && <CheckCheck className={message.status === "failed" ? "failed" : ""} />}
        </span>
      </div>
      {mine && (
        <button className="avatar-link message-avatar-link" type="button" onClick={() => onAvatarClick(ownUser?.id || message.senderId)} aria-label="查看我的个人资料">
          <Avatar name={ownUser?.username || message.senderName} src={ownUser?.avatarUrl || message.senderAvatar} size="sm" />
        </button>
      )}
    </article>
  );
}
