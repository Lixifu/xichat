"use client";

import {
  Bot, CheckCircle2, Clock3, Eye, KeyRound, LoaderCircle, Pencil, Plus,
  RefreshCw, Save, ServerCog, ShieldAlert, Square, Trash2, X,
} from "lucide-react";
import { FormEvent, useCallback, useEffect, useState } from "react";
import { api } from "@/lib/api";

type ProviderType = "openai" | "deepseek" | "claude" | "gemini" | "glm" | "custom";
type ApiFormat = "openai" | "anthropic";

type AiProvider = {
  id: number;
  name: string;
  providerType: ProviderType;
  apiFormat: ApiFormat;
  baseUrl: string;
  model: string;
  hasApiKey: boolean;
  enabled: boolean;
  isDefault: boolean;
  concurrencyLimit: number;
  activeJobs: number;
  queuedJobs: number;
  timeoutSeconds: number;
  maxOutputTokens: number;
  temperature: number;
  createdAt: string;
  updatedAt: string;
};

type AiSettings = {
  acceptingJobs: boolean;
  maxQueuedPerUser: number;
  maxTotalQueued: number;
  recentMessageCount: number;
  summaryTriggerMessages: number;
  updatedAt: string;
};

type AiJob = {
  jobType: "personal" | "group";
  id: number;
  status: "queued" | "running" | "completed" | "failed" | "cancelled";
  userId: number;
  username: string;
  conversationId: number;
  providerId: number;
  providerName: string;
  error: string;
  createdAt: string;
  startedAt: string;
  completedAt: string;
};

type AiRequestMessage = {
  role?: string;
  content?: string;
};

type AiRequestSnapshot = {
  version?: number;
  jobType?: string;
  provider?: {
    id?: number;
    name?: string;
    providerType?: string;
    apiFormat?: string;
    baseUrl?: string;
    endpoint?: string;
    model?: string;
    timeoutSeconds?: number;
  };
  request?: {
    system?: string;
    messages?: AiRequestMessage[];
    [key: string]: unknown;
  };
};

type AiJobDetail = AiJob & {
  conversationTitle: string;
  characterName: string;
  sourceMessageId: number;
  sourceMessageType: string;
  sourceContent: string;
  assistantMessageId: number;
  regenerateMessageId: number;
  providerType: string;
  apiFormat: string;
  baseUrl: string;
  model: string;
  timeoutSeconds: number;
  maxOutputTokens: number;
  temperature: number;
  snapshotAvailable: boolean;
  requestSnapshot: AiRequestSnapshot | null;
  output: string;
  cancelRequested: boolean;
  workerId: string;
  heartbeatAt: string;
};

type ProviderDraft = {
  name: string;
  providerType: ProviderType;
  apiFormat: ApiFormat;
  baseUrl: string;
  model: string;
  apiKey: string;
  enabled: boolean;
  isDefault: boolean;
  concurrencyLimit: number;
  timeoutSeconds: number;
  maxOutputTokens: number;
  temperature: number;
  reason: string;
};

const presets: Record<ProviderType, Omit<ProviderDraft, "apiKey" | "reason">> = {
  openai: {
    name: "OpenAI", providerType: "openai", apiFormat: "openai",
    baseUrl: "https://api.openai.com/v1", model: "gpt-5-mini", enabled: true,
    isDefault: false, concurrencyLimit: 3, timeoutSeconds: 180,
    maxOutputTokens: 2048, temperature: 0.8,
  },
  deepseek: {
    name: "DeepSeek", providerType: "deepseek", apiFormat: "openai",
    baseUrl: "https://api.deepseek.com", model: "deepseek-v4-flash", enabled: true,
    isDefault: false, concurrencyLimit: 3, timeoutSeconds: 180,
    maxOutputTokens: 2048, temperature: 0.8,
  },
  claude: {
    name: "Claude", providerType: "claude", apiFormat: "anthropic",
    baseUrl: "https://api.anthropic.com/v1", model: "claude-sonnet-4-5", enabled: true,
    isDefault: false, concurrencyLimit: 2, timeoutSeconds: 180,
    maxOutputTokens: 2048, temperature: 0.8,
  },
  gemini: {
    name: "Gemini", providerType: "gemini", apiFormat: "openai",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    model: "gemini-3.6-flash", enabled: true, isDefault: false,
    concurrencyLimit: 3, timeoutSeconds: 180, maxOutputTokens: 2048, temperature: 0.8,
  },
  glm: {
    name: "GLM", providerType: "glm", apiFormat: "openai",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4", model: "glm-4.5-flash",
    enabled: true, isDefault: false, concurrencyLimit: 3,
    timeoutSeconds: 180, maxOutputTokens: 2048, temperature: 0.8,
  },
  custom: {
    name: "自定义供应商", providerType: "custom", apiFormat: "openai",
    baseUrl: "https://", model: "", enabled: true, isDefault: false,
    concurrencyLimit: 2, timeoutSeconds: 180, maxOutputTokens: 2048, temperature: 0.8,
  },
};

const freshDraft = (type: ProviderType = "openai"): ProviderDraft => ({
  ...presets[type],
  apiKey: "",
  reason: "",
});

function formatDate(value?: string) {
  return value ? new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  }).format(new Date(value)) : "—";
}

function formatFullDate(value?: string) {
  return value ? new Intl.DateTimeFormat("zh-CN", {
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).format(new Date(value)) : "—";
}

function requiredReason(action: string) {
  const value = window.prompt(`${action}\n请输入操作原因（3–500 个字符）：`);
  if (value === null) return null;
  const reason = value.trim();
  if (Array.from(reason).length < 3 || Array.from(reason).length > 500) {
    window.alert("操作原因必须为 3–500 个字符");
    return null;
  }
  return reason;
}

export function AdminAiView({
  token,
  onNotice,
}: {
  token: string;
  onNotice: (message: string) => void;
}) {
  const [providers, setProviders] = useState<AiProvider[]>([]);
  const [settings, setSettings] = useState<AiSettings | null>(null);
  const [stats, setStats] = useState({ queued: 0, running: 0 });
  const [jobs, setJobs] = useState<AiJob[]>([]);
  const [jobTotal, setJobTotal] = useState(0);
  const [jobPage, setJobPage] = useState(1);
  const [jobStatus, setJobStatus] = useState("");
  const [jobDetailOpen, setJobDetailOpen] = useState(false);
  const [jobDetailLoading, setJobDetailLoading] = useState(false);
  const [jobDetailError, setJobDetailError] = useState("");
  const [jobDetail, setJobDetail] = useState<AiJobDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [providerOpen, setProviderOpen] = useState(false);
  const [editing, setEditing] = useState<AiProvider | null>(null);
  const [draft, setDraft] = useState<ProviderDraft>(freshDraft());
  const [saving, setSaving] = useState(false);
  const [settingsReason, setSettingsReason] = useState("");

  const loadProvidersAndSettings = useCallback(async () => {
    const [providerData, settingData] = await Promise.all([
      api<{ providers: AiProvider[] }>("/admin/ai/providers", {}, token),
      api<{ settings: AiSettings; stats: { queued: number; running: number } }>("/admin/ai/settings", {}, token),
    ]);
    setProviders(providerData.providers);
    setSettings(settingData.settings);
    setStats(settingData.stats);
  }, [token]);

  const loadJobs = useCallback(async () => {
    const params = new URLSearchParams({
      page: String(jobPage),
      pageSize: "12",
      ...(jobStatus ? { status: jobStatus } : {}),
    });
    const result = await api<{ jobs: AiJob[]; total: number }>(`/admin/ai/jobs?${params}`, {}, token);
    setJobs(result.jobs);
    setJobTotal(result.total);
  }, [jobPage, jobStatus, token]);

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      await Promise.all([loadProvidersAndSettings(), loadJobs()]);
    } catch (error) {
      onNotice(error instanceof Error ? error.message : "AI 管理数据加载失败");
    } finally {
      setLoading(false);
    }
  }, [loadJobs, loadProvidersAndSettings, onNotice]);

  useEffect(() => { void loadAll(); }, [loadAll]);

  function newProvider(type: ProviderType = "openai") {
    setEditing(null);
    setDraft(freshDraft(type));
    setProviderOpen(true);
  }

  function editProvider(provider: AiProvider) {
    setEditing(provider);
    setDraft({
      name: provider.name,
      providerType: provider.providerType,
      apiFormat: provider.apiFormat,
      baseUrl: provider.baseUrl,
      model: provider.model,
      apiKey: "",
      enabled: provider.enabled,
      isDefault: provider.isDefault,
      concurrencyLimit: provider.concurrencyLimit,
      timeoutSeconds: provider.timeoutSeconds,
      maxOutputTokens: provider.maxOutputTokens,
      temperature: provider.temperature,
      reason: "",
    });
    setProviderOpen(true);
  }

  async function saveProvider(event: FormEvent) {
    event.preventDefault();
    const reason = draft.reason.trim();
    if (Array.from(reason).length < 3) {
      onNotice("请填写至少 3 个字符的操作原因");
      return;
    }
    setSaving(true);
    try {
      await api(
        editing ? `/admin/ai/providers/${editing.id}` : "/admin/ai/providers",
        {
          method: editing ? "PATCH" : "POST",
          body: JSON.stringify(draft),
        },
        token,
      );
      setProviderOpen(false);
      onNotice(editing ? "供应商配置已更新，API Key 未回显" : "供应商已添加，API Key 已加密保存");
      await loadProvidersAndSettings();
    } catch (error) {
      onNotice(error instanceof Error ? error.message : "保存供应商失败");
    } finally {
      setSaving(false);
    }
  }

  async function removeProvider(provider: AiProvider) {
    const reason = requiredReason(`删除供应商“${provider.name}”`);
    if (!reason) return;
    try {
      await api(`/admin/ai/providers/${provider.id}`, {
        method: "DELETE",
        body: JSON.stringify({ reason }),
      }, token);
      onNotice("供应商已删除");
      await loadProvidersAndSettings();
    } catch (error) {
      onNotice(error instanceof Error ? error.message : "删除失败");
    }
  }

  async function saveSettings(event: FormEvent) {
    event.preventDefault();
    if (!settings) return;
    if (Array.from(settingsReason.trim()).length < 3) {
      onNotice("请填写至少 3 个字符的设置变更原因");
      return;
    }
    try {
      await api("/admin/ai/settings", {
        method: "PATCH",
        body: JSON.stringify({ ...settings, reason: settingsReason.trim() }),
      }, token);
      setSettingsReason("");
      onNotice("AI 队列与记忆设置已保存");
      await loadProvidersAndSettings();
    } catch (error) {
      onNotice(error instanceof Error ? error.message : "设置保存失败");
    }
  }

  async function cancelJob(job: AiJob) {
    const reason = requiredReason(`停止任务 #${job.id}`);
    if (!reason) return;
    try {
      await api(`/admin/ai/jobs/${job.id}/cancel?type=${job.jobType}`, {
        method: "POST",
        body: JSON.stringify({ reason }),
      }, token);
      onNotice("停止请求已发送");
      await Promise.all([loadJobs(), loadProvidersAndSettings()]);
    } catch (error) {
      onNotice(error instanceof Error ? error.message : "停止任务失败");
    }
  }

  async function openJob(job: AiJob) {
    setJobDetailOpen(true);
    setJobDetail(null);
    setJobDetailError("");
    setJobDetailLoading(true);
    try {
      const result = await api<{ job: AiJobDetail }>(
        `/admin/ai/jobs/${job.id}?type=${job.jobType}`,
        {},
        token,
      );
      setJobDetail(result.job);
    } catch (error) {
      const message = error instanceof Error ? error.message : "任务详情加载失败";
      setJobDetailError(message);
      onNotice(message);
    } finally {
      setJobDetailLoading(false);
    }
  }

  const pageCount = Math.max(1, Math.ceil(jobTotal / 12));

  return (
    <>
      <header className="admin-page-heading">
        <div><span>AI SERVICE</span><h1>AI 供应商与队列</h1><p>密钥只写入、不回显；并发槽位与持久化队列共同控制生成压力。</p></div>
        <button onClick={() => void loadAll()}><RefreshCw />刷新</button>
      </header>

      {loading ? <div className="admin-loading-block"><LoaderCircle className="spin" />正在加载 AI 服务</div> : (
        <div className="admin-ai-view">
          <section className="admin-ai-stats">
            <article><Clock3 /><div><small>正在排队</small><strong>{stats.queued}</strong></div></article>
            <article><Bot /><div><small>生成中</small><strong>{stats.running}</strong></div></article>
            <article><ServerCog /><div><small>启用供应商</small><strong>{providers.filter((item) => item.enabled).length}</strong></div></article>
            <article><KeyRound /><div><small>已保存密钥</small><strong>{providers.filter((item) => item.hasApiKey).length}</strong></div></article>
          </section>

          <section className="admin-ai-section">
            <header><div><h2>API 供应商</h2><p>兼容 OpenAI Chat Completions 与 Anthropic Messages 流式协议。</p></div><button className="admin-primary" onClick={() => newProvider()}><Plus />添加供应商</button></header>
            <div className="admin-provider-grid">
              {providers.length ? providers.map((provider) => (
                <article className={`${provider.enabled ? "" : "disabled"} ${provider.isDefault ? "default" : ""}`} key={provider.id}>
                  <header>
                    <span><Bot /></span>
                    <div><b>{provider.name}</b><small>{provider.providerType.toUpperCase()} · {provider.apiFormat}</small></div>
                    {provider.isDefault && <em>默认</em>}
                  </header>
                  <dl>
                    <div><dt>模型</dt><dd>{provider.model}</dd></div>
                    <div><dt>并发</dt><dd>{provider.activeJobs}/{provider.concurrencyLimit}</dd></div>
                    <div><dt>排队</dt><dd>{provider.queuedJobs}</dd></div>
                    <div><dt>密钥</dt><dd>{provider.hasApiKey ? <><CheckCircle2 />已安全保存</> : "未配置"}</dd></div>
                  </dl>
                  <p title={provider.baseUrl}>{provider.baseUrl}</p>
                  <footer><button onClick={() => editProvider(provider)}><Pencil />编辑</button><button className="danger" onClick={() => void removeProvider(provider)}><Trash2 />删除</button></footer>
                </article>
              )) : <div className="admin-empty-state"><ServerCog /><b>尚未配置供应商</b><p>添加至少一个启用的供应商后，用户才能开始 AI 对话。</p><button className="admin-primary" onClick={() => newProvider()}><Plus />开始配置</button></div>}
            </div>
          </section>

          {settings && <form className="admin-ai-section admin-ai-settings" onSubmit={saveSettings}>
            <header><div><h2>队列与记忆策略</h2><p>设置系统总排队上限、单用户公平配额，以及长对话压缩策略。</p></div><label className="admin-switch"><input type="checkbox" checked={settings.acceptingJobs} onChange={(event) => setSettings({ ...settings, acceptingJobs: event.target.checked })} /><span />{settings.acceptingJobs ? "接收任务" : "暂停新任务"}</label></header>
            <div className="admin-ai-form-grid">
              <label>单用户最多排队<input type="number" min={1} max={20} value={settings.maxQueuedPerUser} onChange={(event) => setSettings({ ...settings, maxQueuedPerUser: Number(event.target.value) })} /></label>
              <label>系统最多排队<input type="number" min={10} max={5000} value={settings.maxTotalQueued} onChange={(event) => setSettings({ ...settings, maxTotalQueued: Number(event.target.value) })} /></label>
              <label>保留最近消息数<input type="number" min={4} max={50} value={settings.recentMessageCount} onChange={(event) => setSettings({ ...settings, recentMessageCount: Number(event.target.value) })} /></label>
              <label>触发长摘要消息数<input type="number" min={12} max={200} value={settings.summaryTriggerMessages} onChange={(event) => setSettings({ ...settings, summaryTriggerMessages: Number(event.target.value) })} /></label>
              <label className="wide">变更原因<input required minLength={3} maxLength={500} value={settingsReason} onChange={(event) => setSettingsReason(event.target.value)} placeholder="用于审计，例如：根据高峰期负载调整队列" /></label>
            </div>
            <footer><small>摘要触发数必须大于最近消息数；修改记录会写入审计日志。</small><button className="admin-primary"><Save />保存策略</button></footer>
          </form>}

          <section className="admin-ai-section">
            <header><div><h2>生成任务</h2><p>查看排队、运行和失败任务，必要时可由管理员停止。</p></div><select value={jobStatus} onChange={(event) => { setJobPage(1); setJobStatus(event.target.value); }}><option value="">全部状态</option><option value="queued">排队中</option><option value="running">生成中</option><option value="completed">已完成</option><option value="failed">失败</option><option value="cancelled">已停止</option></select></header>
            <div className="admin-ai-job-list">
              {jobs.length ? jobs.map((job) => <article
                className="admin-ai-job-row"
                key={`${job.jobType}-${job.id}`}
                role="button"
                tabIndex={0}
                onClick={() => void openJob(job)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    void openJob(job);
                  }
                }}
              >
                <span className={`admin-ai-job-state ${job.status}`}>{job.status}</span>
                <div className="admin-ai-job-main"><b>#{job.id} · {job.username}</b><small>{job.jobType === "group" ? "群聊 AI" : "个人 AI"} · {job.providerName} · 会话 #{job.conversationId}</small>{job.error && <p>{job.error}</p>}</div>
                <time>{formatDate(job.startedAt || job.createdAt)}</time>
                <div className="admin-ai-job-actions">
                  <button onClick={(event) => { event.stopPropagation(); void openJob(job); }}><Eye />查看</button>
                  {["queued", "running"].includes(job.status) && <button className="danger" onClick={(event) => { event.stopPropagation(); void cancelJob(job); }}><Square />停止</button>}
                </div>
              </article>) : <div className="admin-empty-state small"><Clock3 /><b>没有符合条件的任务</b></div>}
            </div>
            <footer className="admin-ai-pager"><span>共 {jobTotal} 条 · 第 {jobPage}/{pageCount} 页</span><button disabled={jobPage <= 1} onClick={() => setJobPage((page) => page - 1)}>上一页</button><button disabled={jobPage >= pageCount} onClick={() => setJobPage((page) => page + 1)}>下一页</button></footer>
          </section>
        </div>
      )}

      {providerOpen && <div className="admin-modal-backdrop" onMouseDown={(event) => {
        if (event.target === event.currentTarget) setProviderOpen(false);
      }}>
        <form className="admin-modal admin-ai-provider-modal" onSubmit={saveProvider}>
          <header><div><span>PROVIDER</span><h2>{editing ? "编辑供应商" : "添加 AI 供应商"}</h2></div><button type="button" onClick={() => setProviderOpen(false)} aria-label="关闭供应商表单"><X /></button></header>
          <div className="admin-ai-provider-scroll">
            <div className="admin-ai-provider-types">
              {(Object.keys(presets) as ProviderType[]).map((type) => <button className={draft.providerType === type ? "active" : ""} type="button" key={type} onClick={() => {
                if (editing) setDraft((current) => ({ ...current, providerType: type, apiFormat: presets[type].apiFormat }));
                else setDraft(freshDraft(type));
              }}>{type === "custom" ? "自定义" : presets[type].name}</button>)}
            </div>
            <div className="admin-ai-form-grid">
              <label>显示名称<input required maxLength={80} value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} /></label>
              <label>协议格式<select value={draft.apiFormat} onChange={(event) => setDraft({ ...draft, apiFormat: event.target.value as ApiFormat })}><option value="openai">OpenAI 兼容</option><option value="anthropic">Anthropic Messages</option></select></label>
              <label className="wide">API 基础地址<input required type="url" value={draft.baseUrl} onChange={(event) => setDraft({ ...draft, baseUrl: event.target.value })} placeholder="https://api.example.com/v1" /></label>
              {draft.providerType === "custom" && /^http:\/\//i.test(draft.baseUrl.trim()) && <div className="admin-ai-http-warning"><ShieldAlert /><span><b>当前使用 HTTP 明文连接</b><small>API Key、提示词和回复可能在传输途中被读取。请只连接可信内网服务，并优先升级为 HTTPS。</small></span></div>}
              <label>模型名称<input required maxLength={160} value={draft.model} onChange={(event) => setDraft({ ...draft, model: event.target.value })} /></label>
              <label>API Key<input required={!editing} type="password" autoComplete="new-password" value={draft.apiKey} onChange={(event) => setDraft({ ...draft, apiKey: event.target.value })} placeholder={editing && editing.hasApiKey ? "已保存；留空则不修改" : "仅本次输入可见"} /><small>保存后不会再次显示，也不会由接口返回。</small></label>
              <label>并发数<input type="number" min={1} max={64} value={draft.concurrencyLimit} onChange={(event) => setDraft({ ...draft, concurrencyLimit: Number(event.target.value) })} /></label>
              <label>超时（秒）<input type="number" min={10} max={600} value={draft.timeoutSeconds} onChange={(event) => setDraft({ ...draft, timeoutSeconds: Number(event.target.value) })} /></label>
              <label>最大输出 Token<input type="number" min={64} max={32768} value={draft.maxOutputTokens} onChange={(event) => setDraft({ ...draft, maxOutputTokens: Number(event.target.value) })} /></label>
              <label>温度（0–2）<input type="number" min={0} max={2} step={0.1} value={draft.temperature} onChange={(event) => setDraft({ ...draft, temperature: Number(event.target.value) })} /></label>
              <label className="wide">操作原因<input required minLength={3} maxLength={500} value={draft.reason} onChange={(event) => setDraft({ ...draft, reason: event.target.value })} placeholder="用于安全审计" /></label>
            </div>
            <div className="admin-ai-checkboxes"><label><input type="checkbox" checked={draft.enabled} onChange={(event) => setDraft({ ...draft, enabled: event.target.checked })} />启用此供应商</label><label><input type="checkbox" checked={draft.isDefault} onChange={(event) => setDraft({ ...draft, isDefault: event.target.checked })} />设为默认供应商</label></div>
          </div>
          <footer><button type="button" onClick={() => setProviderOpen(false)}>取消</button><button className="admin-primary" disabled={saving}>{saving ? <LoaderCircle className="spin" /> : <Save />}保存配置</button></footer>
        </form>
      </div>}

      {jobDetailOpen && <div className="admin-modal-backdrop" onMouseDown={(event) => {
        if (event.target === event.currentTarget) setJobDetailOpen(false);
      }}>
        <section className="admin-modal admin-ai-job-modal" aria-label="AI 生成任务详情">
          <header><div><span>GENERATION JOB</span><h2>{jobDetail ? `任务 #${jobDetail.id}` : "任务详情"}</h2></div><button type="button" onClick={() => setJobDetailOpen(false)} aria-label="关闭任务详情"><X /></button></header>
          <div className="admin-ai-job-detail-scroll">
            {jobDetailLoading && <div className="admin-loading-block"><LoaderCircle className="spin" />正在读取任务完整内容</div>}
            {!jobDetailLoading && jobDetailError && <div className="admin-empty-state small"><ShieldAlert /><b>任务详情加载失败</b><p>{jobDetailError}</p></div>}
            {!jobDetailLoading && jobDetail && <>
              <section className="admin-ai-job-summary">
                <span className={`admin-ai-job-state ${jobDetail.status}`}>{jobDetail.status}</span>
                <div><b>{jobDetail.jobType === "group" ? "群聊 AI" : "个人 AI"} · {jobDetail.characterName}</b><small>{jobDetail.username} · {jobDetail.conversationTitle || `会话 #${jobDetail.conversationId}`}</small></div>
              </section>
              <dl className="admin-ai-job-meta">
                <div><dt>供应商 / 模型</dt><dd>{jobDetail.providerName} / {jobDetail.requestSnapshot?.provider?.model || jobDetail.model}</dd></div>
                <div><dt>协议</dt><dd>{jobDetail.requestSnapshot?.provider?.apiFormat || jobDetail.apiFormat}</dd></div>
                <div><dt>创建时间</dt><dd>{formatFullDate(jobDetail.createdAt)}</dd></div>
                <div><dt>开始 / 完成</dt><dd>{formatFullDate(jobDetail.startedAt)} / {formatFullDate(jobDetail.completedAt)}</dd></div>
                <div><dt>来源消息</dt><dd>#{jobDetail.sourceMessageId} · {jobDetail.sourceMessageType}</dd></div>
                <div><dt>输出消息</dt><dd>{jobDetail.assistantMessageId ? `#${jobDetail.assistantMessageId}` : "尚未生成"}</dd></div>
              </dl>

              <h3>触发内容</h3>
              <pre className="admin-ai-job-content">{jobDetail.sourceContent || "（空内容）"}</pre>

              <h3>完整提示词与请求内容</h3>
              {jobDetail.snapshotAvailable && jobDetail.requestSnapshot?.request ? <>
                <p className="admin-ai-job-security-note"><ShieldAlert />该快照是任务实际发给供应商的请求，不包含 API Key；查看行为已写入审计日志。</p>
                {[
                  ...(typeof jobDetail.requestSnapshot.request.system === "string" ? [{ role: "system", content: jobDetail.requestSnapshot.request.system }] : []),
                  ...(Array.isArray(jobDetail.requestSnapshot.request.messages) ? jobDetail.requestSnapshot.request.messages : []),
                ].map((message, index) => <article className="admin-ai-prompt-message" key={`${message.role || "message"}-${index}`}><span>{message.role || "message"}</span><pre>{message.content || ""}</pre></article>)}
                <details className="admin-ai-raw-request"><summary>查看完整原始请求 JSON</summary><pre>{JSON.stringify(jobDetail.requestSnapshot.request, null, 2)}</pre></details>
              </> : <p className="admin-ai-job-legacy-note">此任务创建于请求快照功能启用之前，或尚在排队、未实际调用供应商，因此没有可验证的完整提示词快照。上方仅显示原始触发内容。</p>}

              <h3>生成结果</h3>
              <pre className="admin-ai-job-content output">{jobDetail.output || "（暂无输出）"}</pre>
              {jobDetail.error && <p className="admin-ai-job-error"><ShieldAlert />{jobDetail.error}</p>}
            </>}
          </div>
          <footer><small>完整内容属于敏感数据，请仅在排查任务时查看。</small><button type="button" onClick={() => setJobDetailOpen(false)}>关闭</button></footer>
        </section>
      </div>}
    </>
  );
}
