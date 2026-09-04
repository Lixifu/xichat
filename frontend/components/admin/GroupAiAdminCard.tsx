"use client";

import { Bot, Camera, LoaderCircle, Save, Sparkles } from "lucide-react";
import { ChangeEvent, FormEvent, useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError } from "@/lib/api";
import { Avatar } from "../Avatar";

type GroupAiConfig = {
  id?: number;
  name: string;
  description: string;
  avatarUrl: string;
  backgroundUrl: string;
  systemPrompt: string;
  contextMessageCount: number;
  enabled: boolean;
};

const emptyConfig: GroupAiConfig = {
  name: "",
  description: "",
  avatarUrl: "",
  backgroundUrl: "",
  systemPrompt: "",
  contextMessageCount: 30,
  enabled: true,
};

export function GroupAiAdminCard({
  groupId,
  token,
  onNotice,
  onChanged,
}: {
  groupId: number;
  token: string;
  onNotice: (message: string) => void;
  onChanged: () => void | Promise<void>;
}) {
  const [config, setConfig] = useState<GroupAiConfig>(emptyConfig);
  const [configured, setConfigured] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState<"avatar" | "background" | null>(null);
  const avatarInput = useRef<HTMLInputElement | null>(null);
  const backgroundInput = useRef<HTMLInputElement | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const result = await api<{
        configured: boolean;
        character: GroupAiConfig | null;
      }>(`/admin/groups/${groupId}/ai-character`, {}, token);
      setConfigured(result.configured);
      setConfig(result.character || emptyConfig);
    } catch (error) {
      onNotice(error instanceof Error ? error.message : "群 AI 配置加载失败");
    } finally {
      setLoading(false);
    }
  }, [groupId, token, onNotice]);

  useEffect(() => {
    void load();
  }, [load]);

  async function upload(kind: "avatar" | "background", event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    if (!file.type.startsWith("image/") || file.size > 10 * 1024 * 1024) {
      onNotice("请选择不超过 10MB 的图片");
      return;
    }
    setUploading(kind);
    try {
      const ticket = await api<{
        uploadUrl: string;
        url: string;
      }>(`/admin/groups/${groupId}/ai-character/uploads/presign`, {
        method: "POST",
        body: JSON.stringify({
          fileName: file.name,
          mimeType: file.type,
          size: file.size,
        }),
      }, token);
      const response = await fetch(ticket.uploadUrl, {
        method: "PUT",
        headers: { "Content-Type": file.type },
        body: file,
      });
      if (!response.ok) throw new ApiError("图片上传失败", response.status);
      setConfig((current) => ({
        ...current,
        [kind === "avatar" ? "avatarUrl" : "backgroundUrl"]: ticket.url,
      }));
    } catch (error) {
      onNotice(error instanceof Error ? error.message : "图片上传失败");
    } finally {
      setUploading(null);
    }
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    const reason = window.prompt("请输入本次配置群 AI 的原因（3–500 个字符）");
    if (reason === null) return;
    const normalizedReason = reason.trim();
    if (Array.from(normalizedReason).length < 3 ||
        Array.from(normalizedReason).length > 500) {
      onNotice("操作原因必须为 3–500 个字符");
      return;
    }
    setSaving(true);
    try {
      const result = await api<{ character: GroupAiConfig }>(
        `/admin/groups/${groupId}/ai-character`,
        {
          method: "PUT",
          body: JSON.stringify({
            ...config,
            name: config.name.trim(),
            description: config.description.trim(),
            systemPrompt: config.systemPrompt.trim(),
            reason: normalizedReason,
          }),
        },
        token,
      );
      setConfig(result.character);
      setConfigured(true);
      await onChanged();
      onNotice("群 AI 角色配置已保存");
    } catch (error) {
      onNotice(error instanceof Error ? error.message : "群 AI 配置保存失败");
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="admin-group-ai-card">
      <header>
        <div>
          <span><Sparkles /> GROUP AI</span>
          <h3>群聊 AI 角色</h3>
          <p>角色只在消息正文出现其名字时回复，不进入用户、好友或在线状态系统。</p>
        </div>
        {configured && (
          <label className="admin-ai-enable">
            <input
              type="checkbox"
              checked={config.enabled}
              onChange={(event) => setConfig({ ...config, enabled: event.target.checked })}
            />
            <span>{config.enabled ? "已启用" : "已停用"}</span>
          </label>
        )}
      </header>
      {loading ? (
        <div className="admin-loading-block"><LoaderCircle className="spin" />正在加载群 AI 配置…</div>
      ) : (
        <form onSubmit={save}>
          <div
            className="admin-group-ai-cover"
            style={config.backgroundUrl
              ? { backgroundImage: `url(${config.backgroundUrl})` }
              : undefined}
          >
            <button
              type="button"
              onClick={() => backgroundInput.current?.click()}
              disabled={!!uploading}
            >
              {uploading === "background" ? <LoaderCircle className="spin" /> : <Camera />}
              更换背景
            </button>
          </div>
          <div className="admin-group-ai-identity">
            <button
              className="admin-group-ai-avatar"
              type="button"
              onClick={() => avatarInput.current?.click()}
              disabled={!!uploading}
              aria-label="更换 AI 头像"
            >
              <Avatar name={config.name || "AI"} src={config.avatarUrl} size="lg" />
              {uploading === "avatar" ? <LoaderCircle className="spin" /> : <Camera />}
            </button>
            <div><Bot /><b>{config.name || "尚未配置"}</b><small>AI 角色</small></div>
          </div>
          <div className="admin-group-ai-fields">
            <label>
              <span>角色名字（2–40 字）</span>
              <input
                required
                minLength={2}
                maxLength={40}
                value={config.name}
                onChange={(event) => setConfig({ ...config, name: event.target.value })}
                placeholder="例如：小希"
              />
            </label>
            <label>
              <span>简介</span>
              <textarea
                maxLength={500}
                rows={3}
                value={config.description}
                onChange={(event) => setConfig({ ...config, description: event.target.value })}
                placeholder="展示在只读 AI 名片中"
              />
            </label>
            <label className="admin-group-ai-prompt">
              <span>角色人设 / 系统提示词</span>
              <textarea
                required
                maxLength={8000}
                rows={8}
                value={config.systemPrompt}
                onChange={(event) => setConfig({ ...config, systemPrompt: event.target.value })}
                placeholder="描述角色性格、口吻、知识范围和边界…"
              />
              <small>{Array.from(config.systemPrompt).length} / 8000</small>
            </label>
            <label>
              <span>最近群消息上下文</span>
              <input
                type="number"
                min={10}
                max={100}
                value={config.contextMessageCount}
                onChange={(event) => setConfig({
                  ...config,
                  contextMessageCount: Number(event.target.value),
                })}
              />
              <small>允许 10–100 条，默认 30 条</small>
            </label>
          </div>
          <button
            className="admin-primary admin-group-ai-save"
            type="submit"
            disabled={saving || !!uploading || !config.name.trim() || !config.systemPrompt.trim()}
          >
            {saving ? <LoaderCircle className="spin" /> : <Save />}
            {configured ? "保存 AI 配置" : "创建 AI 角色"}
          </button>
          <input
            ref={avatarInput}
            hidden
            type="file"
            accept="image/jpeg,image/png,image/gif,image/webp"
            onChange={(event) => void upload("avatar", event)}
          />
          <input
            ref={backgroundInput}
            hidden
            type="file"
            accept="image/jpeg,image/png,image/gif,image/webp"
            onChange={(event) => void upload("background", event)}
          />
        </form>
      )}
    </section>
  );
}
