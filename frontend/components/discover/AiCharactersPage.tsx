"use client";

import {
  ArrowLeft, Bot, BrainCircuit, LoaderCircle, Pencil, Plus, RefreshCw,
  Send, Sparkles, Square, Trash2, X,
} from "lucide-react";
import { FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError } from "@/lib/api";

type AiCharacter = {
  id: number;
  name: string;
  description: string;
  systemPrompt: string;
  avatarColor: string;
  conversationId?: number;
  lastMessage: string;
  updatedAt: string;
};

type AiConversation = {
  id: number;
  characterId: number;
  title: string;
  hasSummary: boolean;
  createdAt: string;
};

type AiMessage = {
  id: number;
  conversationId: number;
  role: "user" | "assistant";
  content: string;
  finishReason: string;
  createdAt: string;
};

type AiJob = {
  id: number;
  status: string;
  queuePosition: number;
};

type AiStatus = {
  available: boolean;
  acceptingJobs: boolean;
  queued: number;
  running: number;
};

type CharacterDraft = {
  name: string;
  description: string;
  systemPrompt: string;
  avatarColor: string;
};

const emptyDraft: CharacterDraft = {
  name: "",
  description: "",
  systemPrompt: "",
  avatarColor: "#75b6e5",
};

function formatTime(value: string) {
  return new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  }).format(new Date(value));
}

function readSseBlock(block: string) {
  let event = "message";
  const data: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith("event:")) event = line.slice(6).trim();
    if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
  }
  if (!data.length) return null;
  try {
    return { event, data: JSON.parse(data.join("\n")) as Record<string, unknown> };
  } catch {
    return null;
  }
}

export function AiCharactersPage({
  token,
  onBack,
  onNotice,
}: {
  token: string;
  onBack: () => void;
  onNotice: (message: string) => void;
}) {
  const [characters, setCharacters] = useState<AiCharacter[]>([]);
  const [selected, setSelected] = useState<AiCharacter | null>(null);
  const [conversation, setConversation] = useState<AiConversation | null>(null);
  const [messages, setMessages] = useState<AiMessage[]>([]);
  const [memorySummary, setMemorySummary] = useState("");
  const [status, setStatus] = useState<AiStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingChat, setLoadingChat] = useState(false);
  const [draftOpen, setDraftOpen] = useState(false);
  const [editing, setEditing] = useState<AiCharacter | null>(null);
  const [draft, setDraft] = useState<CharacterDraft>(emptyDraft);
  const [saving, setSaving] = useState(false);
  const [composer, setComposer] = useState("");
  const [activeJob, setActiveJob] = useState<{
    id: number;
    status: string;
    queuePosition: number;
    content: string;
    replacingId?: number;
  } | null>(null);
  const streamAbortRef = useRef<AbortController | null>(null);
  const scrollerRef = useRef<HTMLDivElement | null>(null);

  const loadHome = useCallback(async () => {
    setLoading(true);
    try {
      const [characterData, serviceStatus] = await Promise.all([
        api<{ characters: AiCharacter[] }>("/ai/characters", {}, token),
        api<AiStatus>("/ai/status", {}, token),
      ]);
      setCharacters(characterData.characters);
      setStatus(serviceStatus);
    } catch (error) {
      onNotice(error instanceof Error ? error.message : "AI 角色加载失败");
    } finally {
      setLoading(false);
    }
  }, [onNotice, token]);

  useEffect(() => {
    void loadHome();
    return () => streamAbortRef.current?.abort();
  }, [loadHome]);

  useEffect(() => {
    scrollerRef.current?.scrollTo({ top: scrollerRef.current.scrollHeight, behavior: "smooth" });
  }, [messages, activeJob?.content]);

  function openDraft(character?: AiCharacter) {
    if (character) {
      setEditing(character);
      setDraft({
        name: character.name,
        description: character.description,
        systemPrompt: character.systemPrompt,
        avatarColor: character.avatarColor,
      });
    } else {
      setEditing(null);
      setDraft(emptyDraft);
    }
    setDraftOpen(true);
  }

  async function saveCharacter(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    try {
      const result = await api<{ character: AiCharacter }>(
        editing ? `/ai/characters/${editing.id}` : "/ai/characters",
        {
          method: editing ? "PATCH" : "POST",
          body: JSON.stringify(draft),
        },
        token,
      );
      setCharacters((current) => editing
        ? current.map((item) => item.id === result.character.id ? result.character : item)
        : [result.character, ...current]);
      if (selected?.id === result.character.id) setSelected(result.character);
      setDraftOpen(false);
      onNotice(editing ? "角色设定已更新" : "AI 角色已创建");
    } catch (error) {
      onNotice(error instanceof Error ? error.message : "保存失败");
    } finally {
      setSaving(false);
    }
  }

  async function deleteCharacter(character: AiCharacter) {
    if (!window.confirm(`确定删除角色“${character.name}”吗？对话也将不再显示。`)) return;
    try {
      await api(`/ai/characters/${character.id}`, { method: "DELETE" }, token);
      setCharacters((current) => current.filter((item) => item.id !== character.id));
      if (selected?.id === character.id) {
        setSelected(null);
        setConversation(null);
        setMessages([]);
        setMemorySummary("");
      }
      onNotice("角色已删除");
    } catch (error) {
      onNotice(error instanceof Error ? error.message : "删除失败");
    }
  }

  async function openCharacter(character: AiCharacter) {
    if (activeJob) {
      onNotice("请先等待当前回复完成，或停止生成");
      return;
    }
    setSelected(character);
    setLoadingChat(true);
    try {
      const opened = await api<{ conversation: AiConversation }>(
        `/ai/characters/${character.id}/conversation`,
        { method: "POST" },
        token,
      );
      const history = await api<{
        messages: AiMessage[];
        memorySummary: string;
        character: AiCharacter;
      }>(`/ai/conversations/${opened.conversation.id}/messages?limit=100`, {}, token);
      setConversation(opened.conversation);
      setMessages(history.messages);
      setMemorySummary(history.memorySummary);
      setSelected((current) => current ? { ...current, ...history.character } : history.character);
    } catch (error) {
      onNotice(error instanceof Error ? error.message : "对话加载失败");
    } finally {
      setLoadingChat(false);
    }
  }

  function applyTerminalMessage(message: unknown, replacingId?: number) {
    if (!message || typeof message !== "object") return;
    const completed = message as AiMessage;
    if (!completed.id) return;
    setMessages((current) => [
      ...current.filter((item) => item.id !== replacingId && item.id !== completed.id),
      completed,
    ]);
  }

  async function streamJob(job: AiJob, replacingId?: number) {
    streamAbortRef.current?.abort();
    const controller = new AbortController();
    streamAbortRef.current = controller;
    setActiveJob({
      id: job.id,
      status: job.status,
      queuePosition: job.queuePosition,
      content: "",
      replacingId,
    });
    try {
      const response = await fetch(`/api/ai/jobs/${job.id}/stream`, {
        headers: { Authorization: `Bearer ${token}` },
        credentials: "include",
        signal: controller.signal,
      });
      if (!response.ok || !response.body) {
        const body = await response.json().catch(() => ({}));
        throw new ApiError(body.error || "无法连接流式回复", response.status);
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let terminal = false;
      while (!terminal) {
        const { done, value } = await reader.read();
        buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
        const blocks = buffer.split(/\r?\n\r?\n/);
        buffer = blocks.pop() || "";
        for (const block of blocks) {
          const parsed = readSseBlock(block);
          if (!parsed) continue;
          const data = parsed.data;
          if (parsed.event === "status") {
            setActiveJob((current) => current ? {
              ...current,
              status: String(data.status || current.status),
              queuePosition: Number(data.queuePosition || current.queuePosition),
            } : current);
          } else if (parsed.event === "snapshot") {
            setActiveJob((current) => current
              ? { ...current, content: String(data.content || "") }
              : current);
          } else if (parsed.event === "delta") {
            setActiveJob((current) => current
              ? { ...current, content: current.content + String(data.delta || "") }
              : current);
          } else if (parsed.event === "done" || parsed.event === "stopped") {
            applyTerminalMessage(data.message, replacingId);
            terminal = true;
          } else if (parsed.event === "error") {
            throw new Error(String(data.message || "AI 生成失败"));
          }
        }
        if (done) break;
      }
      if (!terminal) {
        const latest = await api<{ job: { status: string; output: string; error: string } }>(
          `/ai/jobs/${job.id}`,
          {},
          token,
        );
        if (latest.job.status === "failed") throw new Error(latest.job.error || "AI 生成失败");
        if (!["completed", "cancelled"].includes(latest.job.status))
          throw new Error("流式连接意外中断，请稍后重试");
        await reloadConversation();
      }
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "AbortError"))
        onNotice(error instanceof Error ? error.message : "AI 生成失败");
    } finally {
      if (streamAbortRef.current === controller) {
        streamAbortRef.current = null;
        setActiveJob(null);
        void loadHome();
      }
    }
  }

  async function reloadConversation() {
    if (!conversation) return;
    const history = await api<{ messages: AiMessage[]; memorySummary: string }>(
      `/ai/conversations/${conversation.id}/messages?limit=100`,
      {},
      token,
    );
    setMessages(history.messages);
    setMemorySummary(history.memorySummary);
  }

  async function sendMessage(event: FormEvent) {
    event.preventDefault();
    const content = composer.trim();
    if (!content || !conversation || activeJob) return;
    setComposer("");
    try {
      const result = await api<{ message: AiMessage; job: AiJob }>(
        `/ai/conversations/${conversation.id}/messages`,
        { method: "POST", body: JSON.stringify({ content }) },
        token,
      );
      setMessages((current) => [...current, result.message]);
      void streamJob(result.job);
    } catch (error) {
      setComposer(content);
      onNotice(error instanceof Error ? error.message : "消息发送失败");
    }
  }

  async function regenerate(message: AiMessage) {
    if (activeJob) return;
    try {
      const result = await api<{ job: AiJob }>(
        `/ai/messages/${message.id}/regenerate`,
        { method: "POST" },
        token,
      );
      void streamJob(result.job, message.id);
    } catch (error) {
      onNotice(error instanceof Error ? error.message : "重新生成失败");
    }
  }

  async function stopGeneration() {
    if (!activeJob) return;
    try {
      await api(`/ai/jobs/${activeJob.id}/cancel`, { method: "POST" }, token);
      setActiveJob((current) => current ? { ...current, status: "stopping" } : current);
    } catch (error) {
      onNotice(error instanceof Error ? error.message : "停止生成失败");
    }
  }

  return (
    <section className="ai-page">
      <header className="ai-header">
        <button className="discover-mobile-back" type="button" onClick={onBack} aria-label="返回"><ArrowLeft /></button>
        <div><span className="tiny-label">AI CHARACTERS</span><h2>AI 角色</h2></div>
        <div className="ai-service-state">
          <i className={status?.available && status.acceptingJobs ? "online" : "offline"} />
          <span>{status?.available
            ? status.acceptingJobs ? `${status.running} 个生成中 · ${status.queued} 个排队`
              : "暂不接收新任务"
            : "等待管理员配置 API"}</span>
        </div>
        <button className="ai-icon-button" type="button" onClick={() => void loadHome()} aria-label="刷新"><RefreshCw /></button>
      </header>

      <div className="ai-workspace">
        <aside className="ai-character-panel">
          <div className="ai-character-heading">
            <div><b>我的角色</b><small>创建只属于你的对话伙伴</small></div>
            <button type="button" onClick={() => openDraft()} aria-label="创建 AI 角色"><Plus /></button>
          </div>
          <div className="ai-character-list">
            {loading ? <div className="ai-empty"><LoaderCircle className="spin" />正在加载</div>
              : characters.length ? characters.map((character) => (
                <button
                  className={`ai-character-row ${selected?.id === character.id ? "active" : ""}`}
                  key={character.id}
                  type="button"
                  onClick={() => void openCharacter(character)}
                >
                  <span className="ai-character-avatar" style={{ background: character.avatarColor }}><Bot /></span>
                  <span><b>{character.name}</b><small>{character.lastMessage || character.description || "开始新的对话"}</small></span>
                  <span className="ai-character-actions">
                    <i role="button" tabIndex={0} title="编辑" onClick={(event) => { event.stopPropagation(); openDraft(character); }}><Pencil /></i>
                    <i role="button" tabIndex={0} title="删除" onClick={(event) => { event.stopPropagation(); void deleteCharacter(character); }}><Trash2 /></i>
                  </span>
                </button>
              )) : <div className="ai-empty"><Sparkles /><b>还没有 AI 角色</b><span>创建角色并填写人设，就能开始专属对话。</span><button onClick={() => openDraft()}><Plus />创建第一个角色</button></div>}
          </div>
        </aside>

        <main className="ai-chat-panel">
          {!selected ? (
            <div className="ai-chat-placeholder"><BrainCircuit /><h3>选择一个 AI 角色</h3><p>每个角色都有独立人设、最近对话和长期记忆。</p></div>
          ) : (
            <>
              <div className="ai-chat-title">
                <span className="ai-character-avatar" style={{ background: selected.avatarColor }}><Bot /></span>
                <div><b>{selected.name}</b><small>{selected.description || "你的专属 AI 角色"}</small></div>
                {memorySummary && <details><summary><BrainCircuit />长期记忆</summary><p>{memorySummary}</p></details>}
              </div>
              <div className="ai-message-scroller" ref={scrollerRef}>
                {loadingChat ? <div className="ai-empty"><LoaderCircle className="spin" />正在读取对话</div>
                  : !messages.length && !activeJob ? <div className="ai-chat-placeholder compact"><Sparkles /><h3>从一句话开始</h3><p>角色会记住近期内容，长对话会自动整理为摘要。</p></div>
                    : messages.map((message) => (
                      <article className={`ai-message ${message.role}`} key={message.id}>
                        {message.role === "assistant" && <span className="ai-message-avatar" style={{ background: selected.avatarColor }}><Bot /></span>}
                        <div>
                          <p>{message.content}</p>
                          <footer>
                            <time>{formatTime(message.createdAt)}</time>
                            {message.role === "assistant" && (
                              <button disabled={!!activeJob} onClick={() => void regenerate(message)}><RefreshCw />重新生成</button>
                            )}
                          </footer>
                        </div>
                      </article>
                    ))}
                {activeJob && (
                  <article className="ai-message assistant streaming">
                    <span className="ai-message-avatar" style={{ background: selected.avatarColor }}><Bot /></span>
                    <div>
                      <p>{activeJob.content || (activeJob.status === "queued"
                        ? `正在排队${activeJob.queuePosition ? `（前方约 ${Math.max(0, activeJob.queuePosition - 1)} 个任务）` : ""}…`
                        : activeJob.status === "stopping" ? "正在停止…" : "正在思考…")}</p>
                      <footer><span><LoaderCircle className="spin" />流式生成中</span></footer>
                    </div>
                  </article>
                )}
              </div>
              <form className="ai-composer" onSubmit={sendMessage}>
                <textarea
                  value={composer}
                  maxLength={4000}
                  placeholder={status?.available ? "输入消息，Enter 发送，Shift + Enter 换行" : "管理员配置 API 后即可对话"}
                  disabled={!status?.available || !status.acceptingJobs || loadingChat}
                  onChange={(event) => setComposer(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && !event.shiftKey) {
                      event.preventDefault();
                      event.currentTarget.form?.requestSubmit();
                    }
                  }}
                />
                {activeJob
                  ? <button className="stop" type="button" onClick={() => void stopGeneration()}><Square />停止</button>
                  : <button type="submit" disabled={!composer.trim() || !conversation || !status?.available}><Send />发送</button>}
              </form>
            </>
          )}
        </main>
      </div>

      {draftOpen && (
        <div className="ai-modal-backdrop" role="presentation" onMouseDown={(event) => {
          if (event.target === event.currentTarget) setDraftOpen(false);
        }}>
          <form className="ai-role-modal" onSubmit={saveCharacter}>
            <header><div><span>{editing ? "EDIT CHARACTER" : "NEW CHARACTER"}</span><h3>{editing ? "修改角色设定" : "创建 AI 角色"}</h3></div><button type="button" onClick={() => setDraftOpen(false)} aria-label="关闭角色表单"><X /></button></header>
            <div className="ai-role-preview">
              <span className="ai-character-avatar" style={{ background: draft.avatarColor }}><Bot /></span>
              <div><b>{draft.name || "新角色"}</b><small>{draft.description || "填写一句简短介绍"}</small></div>
              <input aria-label="角色颜色" type="color" value={draft.avatarColor} onChange={(event) => setDraft((current) => ({ ...current, avatarColor: event.target.value }))} />
            </div>
            <label>角色名称<input required maxLength={40} value={draft.name} onChange={(event) => setDraft((current) => ({ ...current, name: event.target.value }))} placeholder="例如：旅行规划师小夏" /></label>
            <label>简介<textarea maxLength={500} value={draft.description} onChange={(event) => setDraft((current) => ({ ...current, description: event.target.value }))} placeholder="她是谁、擅长什么" /></label>
            <label>人设与提示词<textarea className="prompt" required maxLength={8000} value={draft.systemPrompt} onChange={(event) => setDraft((current) => ({ ...current, systemPrompt: event.target.value }))} placeholder="描述角色身份、说话风格、知识范围、行为边界……" /><small>{Array.from(draft.systemPrompt).length}/8000</small></label>
            <footer><button type="button" onClick={() => setDraftOpen(false)}>取消</button><button className="primary" disabled={saving}>{saving ? <LoaderCircle className="spin" /> : <Sparkles />}{editing ? "保存设定" : "创建角色"}</button></footer>
          </form>
        </div>
      )}
    </section>
  );
}
