# SyncBoard — 基于 WebSocket 的在线协同白板系统

本科毕业设计《基于 WebSocket 的在线协同白板系统设计与实现》完整工程实现，包含 **Go + MySQL 实时协同后端**、**React + TypeScript + Tailwind CSS 分层 Canvas 白板前端**（兼容数位板压感/倾角与多画笔渲染）、**跨端一致性测试向量** 与 **自动化并发混沌测试工具**。

## 目录结构

```text
.
├── docker-compose.yml              # MySQL 8.0 一键容器编排（映射本地 3307 端口）
├── docs/
│   ├── protocol.md                 # 同步协议设计文档（操作模型、定序、冲突、快照恢复、适用边界）
│   ├── evaluation.md               # 并发测试与一致性评估报告（含实测数据）
│   └── chaos-results.json          # 自动化混沌测试原始指标输出
├── spec/
│   └── conformance-vectors.json    # Go 与 TypeScript 共享的协议状态机一致性测试向量
├── server/                         # Go 后端服务与混沌测试 CLI
│   ├── cmd/server/main.go          # HTTP + WebSocket 同步服务入口
│   ├── cmd/chaos/main.go           # 6 大场景并发/故障自动化压测工具
│   ├── internal/protocol/          # 操作模型、状态机、冲突判定、Canonical SHA-256 哈希
│   ├── internal/room/              # 单房间 RoomActor 串行定序、快照与增量补发
│   ├── internal/storage/           # MySQL 持久化层（rooms / operation_logs / snapshots）与内存实现
│   ├── internal/transport/         # WebSocket 读写泵、心跳保活、重复连接顶替、REST API
│   └── migrations/001_init.sql     # MySQL 建表脚本
└── web/                            # React + TypeScript + Tailwind CSS 前端白板
    └── src/
        ├── protocol/               # 与 Go 完全等价的 TS 状态机与 confirmed+pending 重放引擎
        ├── network/                # WebSocket 客户端、自动重连 Catch-up、弱网/断网模拟拦截器
        ├── engine/                 # 3 层 Canvas 渲染、命中检测、Douglas-Peucker 压感抽稀、多画笔引擎
        └── components/             # 画板交互、房间管理弹窗、协议观测与故障模拟侧边抽屉
```

## 快速启动

### 1. 启动 MySQL（Docker）

```bash
docker compose up -d
```

> 默认连接串：`root:whiteboard123@tcp(127.0.0.1:3307)/collab_whiteboard`（映射 3307 端口，避免与本机已有 3306 MySQL 冲突）。

### 2. 启动 Go 协同后端

```bash
cd server
MYSQL_DSN="root:whiteboard123@tcp(127.0.0.1:3307)/collab_whiteboard" go run ./cmd/server
```

服务默认监听 `http://127.0.0.1:8080`（WebSocket 端点 `ws://127.0.0.1:8080/ws`）。若不设置 `MYSQL_DSN` 则自动回退为内存模式，便于快速本地试用。

### 3. 启动前端白板

```bash
cd web
npm install
npm run dev
```

打开浏览器访问 `http://localhost:5173`，可打开**两个或多个浏览器窗口**体验多人实时协同、多人光标、远程操作高亮、数位板压感/多画笔绘图以及右侧**「协议观测」**面板中的断网离线绘制与重连自动一致收敛演示。

## 运行全部测试与混沌评估

```bash
# 1. Go 后端单元、跨端测试向量、WebSocket 端到端与 MySQL 重启恢复测试
cd server
MYSQL_DSN="root:whiteboard123@tcp(127.0.0.1:3307)/collab_whiteboard" go test -v ./...

# 2. 前端 TypeScript 跨端测试向量与乐观重放/乱序缓冲测试
cd ../web
npm test

# 3. 运行 6 大并发与故障注入场景（并发移动、删改冲突、乱序重发、断线重连、服务端强杀重启、快照加速）
cd ../server
MYSQL_DSN="root:whiteboard123@tcp(127.0.0.1:3307)/collab_whiteboard" go run ./cmd/chaos -out ../docs/chaos-results.json
```
