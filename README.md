# XiChat

XiChat 是一个前后端分离的实时聊天项目。浏览器端使用 Next.js，服务端使用 C++20 和 Drogon，消息及业务数据保存在 PostgreSQL 中，并由 Redis 和 MinIO 分别提供实时协作能力与文件存储。

项目提供普通用户界面和管理界面，支持通过 HTTP API 与 WebSocket 完成业务请求和实时消息传递。

## 架构

```text
                         ┌──────────────────┐
                         │     Browser      │
                         └────────┬─────────┘
                                  │ HTTP / WebSocket
                         ┌────────▼─────────┐
                         │      Nginx       │
                         └───────┬─┬────────┘
                                 │ │
                    ┌────────────┘ └────────────┐
                    ▼                           ▼
          ┌──────────────────┐       ┌──────────────────┐
          │ Next.js frontend │       │ Drogon backend   │
          └──────────────────┘       └────────┬─────────┘
                                              │
                         ┌────────────────────┼────────────────────┐
                         ▼                    ▼                    ▼
                  ┌────────────┐       ┌────────────┐       ┌────────────┐
                  │ PostgreSQL │       │   Redis    │       │   MinIO    │
                  │ 业务与消息  │       │ 状态与广播  │       │ 文件存储    │
                  └────────────┘       └────────────┘       └────────────┘
```

- Nginx 是统一访问入口，负责转发网页、API 和 WebSocket 请求。
- Next.js 提供用户界面、管理界面和浏览器端状态管理。
- Drogon 负责认证、业务接口、实时消息及后台任务。
- PostgreSQL 是持久化数据源；Redis 不作为聊天记录存储。
- MinIO 保存用户上传的图片和文件。

消息发送后先写入 PostgreSQL，再由服务端返回确认并向在线会话成员推送。多实例之间的实时事件通过 Redis Pub/Sub 转发。

## 本地运行

### 准备环境

需要安装：

- Docker
- Docker Compose

复制环境变量示例：

```powershell
Copy-Item .env.example .env
```

Linux 或 macOS 可以使用：

```bash
cp .env.example .env
```

打开 `.env`，替换其中的示例密码，以及 `JWT_SECRET`、`ADMIN_JWT_SECRET` 和 `AI_CREDENTIALS_KEY`。三个密钥应使用不同的随机字符串，长度至少为 32 个字符。

Compose 文件为基础服务配置了 `pull_policy: never`。如果本机尚无对应镜像，首次运行前执行：

```bash
docker pull postgres:16-alpine
docker pull redis:7-alpine
docker pull minio/minio:latest
docker pull minio/mc:latest
docker pull nginx:1.27-alpine
```

### 启动项目

```bash
docker compose build
docker compose up -d
```

查看服务状态：

```bash
docker compose ps
```

启动完成后访问：

- 用户界面：`http://127.0.0.1`
- 管理界面：`http://127.0.0.1/admin`

查看运行日志：

```bash
docker compose logs -f backend frontend nginx
```

停止项目：

```bash
docker compose down
```

## 配置

本地配置集中在 `.env`。常用变量如下：

| 变量 | 用途 | 默认值或示例 |
| --- | --- | --- |
| `POSTGRES_DB` | PostgreSQL 数据库名 | `xichat` |
| `POSTGRES_USER` | PostgreSQL 用户名 | `xichat` |
| `POSTGRES_PASSWORD` | PostgreSQL 密码 | 无安全默认值 |
| `REDIS_PASSWORD` | Redis 密码 | 无安全默认值 |
| `JWT_SECRET` | 用户令牌签名密钥 | 无安全默认值 |
| `ADMIN_JWT_SECRET` | 管理员令牌签名密钥 | 无安全默认值 |
| `AI_CREDENTIALS_KEY` | AI 凭据加密密钥 | 无安全默认值 |
| `MINIO_ROOT_USER` | MinIO 用户名 | `xichat-minio` |
| `MINIO_ROOT_PASSWORD` | MinIO 密码 | 无安全默认值 |
| `PUBLIC_BASE_URL` | 浏览器访问的基础地址 | `http://localhost` |
| `HTTP_THREADS` | 后端 HTTP 工作线程数 | `3` |
| `DB_POOL_SIZE` | 后端数据库连接池大小 | `4` |

完整配置模板见 `.env.example`。数据库表结构及初始化数据由 `database/init.sql` 管理。

## 目录结构

```text
.
├─ frontend/              Next.js 前端与管理界面
├─ backend/               C++20 / Drogon 服务端
│  ├─ src/                服务端源码
│  ├─ CMakeLists.txt      CMake 构建配置
│  └─ Dockerfile          后端容器构建文件
├─ database/
│  └─ init.sql            PostgreSQL 结构、索引和初始化脚本
├─ nginx/
│  └─ nginx.conf          HTTP 与 WebSocket 反向代理配置
├─ scripts/               冒烟测试和辅助脚本
├─ .github/workflows/     持续集成配置
├─ docker-compose.yml     本地服务编排
├─ .env.example           环境变量模板
└─ README.md              项目说明
```

## 基础检查

前端类型检查与构建：

```bash
cd frontend
npm ci
npm run typecheck
npm run build
```

服务启动后，可以在项目根目录运行基础冒烟测试：

```bash
node scripts/smoke.mjs http://127.0.0.1
```
