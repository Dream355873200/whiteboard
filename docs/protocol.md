# 基于 WebSocket 的在线协同白板同步协议设计文档（v1.0）

## 1. 设计目标与定位

本协议面向多房间、多人实时协作白板系统，以 WebSocket 为全双工传输通道，采用**“客户端乐观应用 — 服务端单房间串行定序 — 广播 — 客户端校正重放”**的简化一致性模型。

协议不追求实现通用 OT（Operational Transformation）或完整 CRDT 框架，而是针对白板结构化图形对象的典型并发场景，在**感知延迟、状态最终一致性、断线恢复正确性与工程可测试性**之间取得可验证的平衡。

## 2. 画布对象模型（Object Model）

房间画布状态抽象为以 `objectId` 为主键的字典 `objects: map<string, BoardObject>`。

### 2.1 支持的对象类型
- `stroke`：自由笔画（支持鼠标与数位板 Pointer Events 压感/倾角采集，及预置画笔渲染参数）
- `rect`：矩形
- `ellipse`：椭圆
- `line`：直线
- `text`：文本标签

### 2.2 统一对象结构

```json
{
  "id": "obj-uuid-v4",
  "type": "rect",
  "version": 3,
  "deleted": false,
  "zIndex": 1,
  "x": 120.5,
  "y": 80.0,
  "width": 200.0,
  "height": 120.0,
  "strokeColor": "#1f2937",
  "fillColor": "#eff6ff",
  "strokeWidth": 2.0,
  "opacity": 1.0,
  "text": "",
  "fontSize": 18,
  "x2": 0,
  "y2": 0,
  "brush": {
    "preset": "pen",
    "seed": 104729
  },
  "points": [[0, 0, 128, 0, 0]],
  "createdBy": "client-a",
  "updatedBy": "client-b",
  "updatedAtSeq": 42
}
```

### 2.3 关键设计说明
1. **逻辑删除墓碑（Tombstone）**：对象删除时并不从字典物理移除，而是标记 `deleted: true` 并递增 `version`。由此服务端与客户端在面对“删改并发”时能够明确识别目标对象“已被删除”，而不是误判为不存在。
2. **相对坐标存储笔画点列**：`stroke` 对象的点列 `[dx, dy, pressure(0~255), tiltX, tiltY]` 均相对于包围盒左上角 `(x, y)` 存储。这样在移动整条笔画时只需修改 `(x, y)`，无需重传整条点列。
3. **确定性多画笔渲染**：`brush.preset`（`pen` | `pencil` | `highlighter` | `watercolor`）与固定 `brush.seed` 构成纯数据属性，多客户端用同一确定性算法渲染出一致视觉效果，同时保留对象的选中、移动、缩放、样式修改、删除与撤销能力。

---

## 3. 操作模型与粒度取舍（Operation Model）

为了避免高频绘图和光标移动撑爆操作日志与存储，协议将消息严格划分为两类：

### 3.1 持久有序操作（Ordered Operation，分配 `serverSeq` 并持久化）

| `opType` | 语义 | 必填字段 |
|---|---|---|
| `CREATE` | 创建新对象 | `opId, clientId, objectId, object` |
| `UPDATE` | 修改对象位置、尺寸、样式或文本 | `opId, clientId, objectId, baseVersion, patch` |
| `DELETE` | 逻辑删除对象（置 `deleted=true`） | `opId, clientId, objectId, baseVersion` |
| `RESTORE` | 撤销删除（仅用于局部 Undo 恢复墓碑对象） | `opId, clientId, objectId, baseVersion` |

操作结构：

```json
{
  "opId": "op-uuid-v4",
  "clientId": "client-a",
  "clientSeq": 12,
  "serverSeq": 42,
  "opType": "UPDATE",
  "objectId": "obj-1",
  "baseVersion": 2,
  "patch": {
    "x": 240,
    "y": 160
  },
  "timestamp": 1733356800000
}
```

### 3.2 临时态消息（Ephemeral Message，不分配 `serverSeq`、不落盘）
- `CURSOR_MOVE`：实时多人光标坐标与用户昵称/颜色（节流 30~50ms）。
- `STROKE_DRAFT`：绘制进行中的笔画预览点片段（节流 ~50ms 广播，抬笔时以一条抽稀后的 `CREATE` 落盘定序）。
- `SELECTION_CHANGE`：当前选中对象 ID，用于远程协作者高亮边框提示。

### 3.3 操作粒度取舍原则
- **自由笔画**：不在 `pointermove` 每帧提交有序操作（数位板可达 200~300Hz，逐点定序会造成日志爆炸），而是“落笔草稿流（Ephemeral）+ 抬笔 Douglas-Peucker 压感抽稀聚合为单条 `CREATE`”。
- **拖拽移动/缩放**：客户端本地 60fps 渲染，网络层节流（~80ms）发送 `UPDATE`，指针释放时发送最终态 `UPDATE`。
- **局部撤销/重做（Undo / Redo）**：每个客户端维护本地操作历史栈；撤销不回滚全局画布，而是生成对应的**逆操作**（`CREATE ↔ DELETE/RESTORE`，`UPDATE → 恢复旧 patch`）并分配新 `opId` 提交服务端重新定序。

---

## 4. WebSocket 消息信封格式

所有帧统一使用 UTF-8 JSON 信封：

```json
{
  "type": "OP_SUBMIT",
  "roomId": "room-demo",
  "reqId": "req-123",
  "payload": {}
}
```

### 4.1 客户端 → 服务端
| `type` | 说明 | 核心载荷 |
|---|---|---|
| `JOIN_ROOM` | 加入房间或断线重连 | `clientId, userName, color, password?, lastServerSeq`（锁定房间必填 `password`，错误返回 `ERROR{code:"WRONG_PASSWORD"}` 并拒绝入会） |
| `LEAVE_ROOM` | 主动退出房间 | `clientId` |
| `OP_SUBMIT` | 提交有序操作 | `op` |
| `SYNC_REQ` | 发现跳号/乱序超时后请求补发 | `lastServerSeq` |
| `CURSOR_MOVE` | 同步实时光标 | `clientId, x, y, tool` |
| `STROKE_DRAFT` | 绘制中临时笔画预览 | `clientId, draftId, brush, strokeColor, strokeWidth, opacity, points, active` |
| `SELECTION_CHANGE` | 同步当前选中对象 | `clientId, objectIds` |
| `PING` | 应用层心跳探测 | `ts` |

### 4.2 服务端 → 客户端
| `type` | 说明 | 核心载荷 |
|---|---|---|
| `JOIN_ACK` | 加入成功，返回同步模式与成员 | `roomId, roomName, serverSeq, members, syncMode("FULL"\|"DELTA"), snapshot?, deltaOps` |
| `OP_COMMIT` | 定序成功并全员广播（原作者视作 ACK） | `op(含 serverSeq), appliedVersion, conflictResolved, conflictNote` |
| `OP_REJECT` | 合法性或冲突拒绝（单播给提交者） | `opId, objectId, reason, currentVersion, message` |
| `SYNC_RESP` | 响应 `SYNC_REQ` 补发 | `syncMode("FULL"\|"DELTA"), snapshot?, deltaOps, latestSeq` |
| `ROOM_MEMBERS` | 成员上线/下线广播 | `members` |
| `CURSOR_MOVE` / `STROKE_DRAFT` / `SELECTION_CHANGE` | 转发临时协作态 | 同上 |
| `PONG` | 心跳响应 | `ts, serverTs` |
| `ERROR` | 协议级错误 | `code, message` |

---

## 5. 服务端定序与冲突处理策略

服务端为每个活跃房间运行单一 `RoomActor`（Go goroutine + 有序 channel），保证房间内所有操作严格串行处理并单调递增分配 `serverSeq = latestSeq + 1`。

### 5.1 幂等性校验（创建与重复投递）
1. 服务端内存缓存房间已处理 `opId -> committedOp`，并在持久化层 `operation_logs` 建立唯一索引 `(room_id, op_id)`。
2. 若收到重复 `opId`：不再次修改状态、不分配新 `serverSeq`，直接向提交者回传历史已提交的 `OP_COMMIT`（幂等 ACK）。
3. 若收到 `CREATE` 且 `objectId` 已存在（不同 `opId` 撞同对象）：同样判定为幂等冲突，拒绝重复创建并返回 `OP_REJECT(reason="DUPLICATE_OBJECT")`。

### 5.2 并发冲突规则矩阵

| 并发场景 | 判定条件 | 处理策略 | 客户端反馈 |
|---|---|---|---|
| **并发移动 / 修改同一对象** | `opType == UPDATE` 且目标存在未删除，但 `op.baseVersion < obj.version` | **版本号 + 最后写入胜出（LWW）**：按服务端定序顺序合并 `patch`，递增 `obj.version` | 广播 `OP_COMMIT` 并置 `conflictResolved: true`，前端轻提示并收敛到定序结果 |
| **删除与修改并发** | `opType == UPDATE` 且目标对象 `deleted == true` | **删除优先**：拒绝该修改，不分配 `serverSeq` | 单播 `OP_REJECT(reason="OBJECT_DELETED")`，前端回滚本地乐观修改并提示“对象已被他人删除” |
| **并发删除同一对象** | `opType == DELETE` 且目标对象已 `deleted == true` | 幂等忽略并拒绝重复序号 | 单播 `OP_REJECT(reason="ALREADY_DELETED")`，两端状态保持已删除 |
| **撤销删除 vs 修改** | `opType == RESTORE` | 仅当 `deleted == true` 时恢复 `deleted = false` 并递增 `version` | 全员收到 `OP_COMMIT` 重新显示对象 |

---

## 6. 客户端双状态与重放校正模型

为兼顾零延迟本地手感和多端严格收敛，客户端维护三元组：
- `confirmedState`：仅由连续服务端 `serverSeq` 驱动的权威状态；
- `lastServerSeq`：已连续应用的最高 `serverSeq`；
- `pendingQueue`：本地已乐观执行、尚未收到 `OP_COMMIT` 或 `OP_REJECT` 的操作队列；
- `reorderBuffer`：因网络抖动乱序先到达的高序号 `OP_COMMIT` 缓存。

渲染视图始终通过纯函数派生：
$$\text{renderState} = \text{replay}(\text{confirmedState},\ \text{pendingQueue})$$

### 校正流程
1. **本地操作**：生成 `op` → 压入 `pendingQueue` → 立即重算 `renderState` 渲染 → 发送 `OP_SUBMIT`。
2. **收到 `OP_COMMIT(seq)`**：
   - 若 `seq <= lastServerSeq`：重复包，直接丢弃。
   - 若 `seq > lastServerSeq + 1`：暂存 `reorderBuffer`，触发定时器（如 250ms 未补齐则发送 `SYNC_REQ(lastServerSeq)`）。
   - 若 `seq == lastServerSeq + 1`：连续推进 `confirmedState` 与 `lastServerSeq`，并尝试继续排空 `reorderBuffer`；同时若该 `opId` 在 `pendingQueue` 中，则移除之。
   - 重算 `renderState = replay(confirmedState, pendingQueue)`；若某条未确认操作在重放时发现目标已被远端删除，则立即剔除并提示用户。
3. **收到 `OP_REJECT(opId)`**：从 `pendingQueue` 删除该操作，重算 `renderState` 完成无闪烁回滚并弹出提示。

---

## 7. 快照、日志与断线/重启恢复机制

### 7.1 持久化机制
- **先写日志再广播**：每条通过定序的操作落盘 `operation_logs`，随后更新内存态并广播 `OP_COMMIT`。
- **周期性快照**：房间每累积 `SNAPSHOT_INTERVAL` 条操作（默认 `100`，可配置），异步序列化当前 `confirmedState` 及其 Canonical SHA-256 哈希写入 `snapshots`。

### 7.2 新成员加入与断线重连（统一 Catch-up）
1. 客户端携带 `lastServerSeq`（新成员为 `0`）发送 `JOIN_ROOM`。
2. 若 `lastServerSeq == 0` 或 `latestSeq - lastServerSeq > FULL_SYNC_THRESHOLD`（默认 `200`）或找不到连续增量：服务端读取最新快照 `S(snapshotSeq)` + 增量日志 `(snapshotSeq, latestSeq]`，返回 `syncMode: "FULL"`。
3. 否则直接返回区间 `(lastServerSeq, latestSeq]` 的增量操作，`syncMode: "DELTA"`。
4. 客户端应用完 `JOIN_ACK` 同步数据后，顺序排空同步期间到达的 `reorderBuffer`，并将断线期间留在 `pendingQueue` 的未确认操作重新提交 `OP_SUBMIT`（由服务端 `opId` 幂等保障不重复生效）。

### 7.3 服务端重启恢复与连接治理
- **重启恢复**：房间首次加载或服务预热时，读取 `snapshots` 最新快照，再顺序回放 `server_seq > snapshot_seq` 的所有 `operation_logs` 并重建近期 `opId` 幂等索引，恢复至重启前精确状态。
- **心跳与重复连接**：服务端每 15s 下发 WebSocket Ping / 响应应用层 `PING`，超过 35s 无响应自动清理成员与光标；相同 `clientId` 重复建连时主动关闭旧连接，防止幽灵双开。

---

## 8. 状态一致性哈希规范（Canonical State Hash）

为了自动化验证服务端与多个客户端的最终一致性，两端采用完全相同的规范化序列化算法计算 SHA-256：
1. 将 `objects` 按 `id` 字典序升序排列；
2. 每个对象按固定字段顺序编码，浮点数统一四舍五入至 4 位小数（避免跨语言 `-0` / 浮点尾数差异）；
3. 对编码后的 UTF-8 JSON 字节流计算 `SHA-256` 十六进制小写字符串。


---

## 8.x 房间密码与访问控制（无账号体系的单凭证模型）

系统不引入用户账号（超出课题范围），以**房间密码**作为唯一所有权凭证：

| 规则 | 说明 |
|---|---|
| 存储 | 仅存 `s1$<盐>$<SHA-256>` 摘要（每房间独立随机 16 字节盐），不存明文；`RoomMeta` 序列化时哈希字段以 `json:"-"` 隐藏，对外仅暴露 `hasPassword` 布尔值 |
| 进入 | 锁定房间的 `JOIN_ROOM` 必须携带正确密码；校验在 `RoomActor` 入会路径完成，失败单播 `ERROR{code:"WRONG_PASSWORD"}`，不发送任何快照/增量数据 |
| 修改/解除 | 已锁房间需提供当前密码（`POST /api/rooms/{id}/password`，`oldPassword + newPassword`，新密码留空即解锁）；变更经 actor 串行队列同步更新**内存哈希与数据库**，热房间立即生效 |
| 认领 | 未锁房间"先到先得"：第一个设置密码者成为事实房主 |
| 删除 | `DELETE /api/rooms/{id}` 对锁定房间要求 `{password}`，密码即所有权证明；未锁房间保持可删（向后兼容） |
| 传输 | 密码仅在 WS 帧/HTTPS 请求体中出现，不进入 URL 与日志 |

客户端策略：密码缓存于 `sessionStorage`（会话级，关闭标签页即清除）；无 `?room=` 参数的新访客首屏为房间选择页（搜索/创建），不直接落入密码框；通过分享链接直接打开锁定房间时才弹出密码对话框，密码错误即停止自动重连避免循环。

---

## 9. 协议适用边界与已知局限

1. **单房间吞吐上限**：单房间串行 `RoomActor` 适用于 10~100 人级常规协作房间；若单房间并发写入超过数千 ops/s，MySQL 单行同步落盘会成为瓶颈（可通过批量组提交或分片优化）。
2. **非字符级文本协同**：文本标签采用对象级 LWW 覆盖，不提供多用户同时编辑同一段文字的字符级合并（属于通用 OT/CRDT 范畴，明确在课题范围之外）。
3. **长离线并发修改覆盖**：若客户端长时间离线后重连，针对同一对象的旧 `baseVersion` 修改若未遇删除，仍会按 LWW 覆盖在线用户较新的位置；更精细的语义合并需引入属性级 CRDT 或冲突分支 UI。
4. **墓碑空间增长**：逻辑删除对象会保留在快照中；长期运行房间需在离线清理窗口期按保留策略定期压缩过期墓碑（GC）。
