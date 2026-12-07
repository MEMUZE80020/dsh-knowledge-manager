# 知识管理

在右侧 Sidebar 提供一个「知识管理」页，用于搜索、整理、同步知识，并让 Agent 在每轮对话中自动检索与记录知识点。

## 已实现

- **条目管理**：中文 trigram 全文检索，按会话 / 标签表 / 时间范围 / 来源 / 敏感态筛选，相关度与时间排序，分页与批量归类。
- **本轮知识卡片**：新增、更新（修订）、引用三类状态按写入时快照显示，可点击跳转。「新增」只认本机 agent 通过 `kb_record` 写入的行（`created_by = 'agent'`）；从云端拉取或从备份导入的行保留远端 `created_at`，用 `created_by = 'remote' / 'import'` 标记，不参与本轮统计，避免同步后下一轮把拉取的知识显示成本轮新增。
- **疑似记录**：待归类条目批量通过或设为敏感。
- **库与连接**：主机 / 端口 / 用户名 / 密码 + 测试连接；支持编辑已添加的连接；高级设置每项带悬停说明。
- **备份与恢复**：待推 / 待拉计数、手动同步、启动备份、按天保留、回滚。空的远程库不会生成本地镜像；已经存在的空镜像会在启动时和每次同步后自动清掉。
- **附件**：由 Agent 在 `kb_record` 时通过 `attachments`（绝对路径，每行一个）附带，界面上只读展示——图片点开放大、右键另存，其他文件给下载链接；**默认与条目一起推送云端**，大文件按 `@@max_allowed_packet` 的一半自动分片（主行占位 + `next_part` 链），本机始终是完整文件。
- **教学文档**：部署步骤（Docker Compose / systemd / `max_allowed_packet`）、连接步骤、附件同步与排障。
- **统计**：各库条数与体积、tier 与敏感分布、附件占用、修订与冲突数。

## 设置项

设置页按分类分栏展示：同步与云端、备份、敏感词、附件、注入、危险操作。

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `pushAttachments` | `true` | 新连接的默认附件同步开关；已有连接可在「库与连接 → 编辑」逐个改 |
| `syncIntervalSec` | 60 | 后台轮询云端间隔，最小 30 秒，重启生效 |
| `startupBackup` / `backupRetentionDays` | true / 30 | 启动备份与保留天数 |
| `cloudAccess` | false | 允许云端模型读取敏感条目（默认关闭，开启需二次确认） |
| `attachmentMaxMB` / `attachmentMaxTotalMB` | 20 / 1024 | 单件与单库附件上限 |
| `injectMaxEntries` / `injectMaxChars` | 3 / 600 | 每轮注入上下文的规模 |

连接级字段 `kb_connection.push_attachments`（0/1）决定该连接是否上传附件；新建连接取全局默认值。

所有设置与外部连接密码存放在 `~/.dsh/dsh-knowledge-manager.json`。旧版本留在 `kb_setting` / `kb_connection.password` 的内容只在升级后首次启动时复制一次（文件里带迁移标记，之后不再扫描），并清空旧副本。

## 限制

- 仅 Desktop / Web 侧栏提供界面；CLI 不提供。
- 本地库使用内置 SQLite（`node:sqlite`），云端使用 MariaDB / MySQL，驱动 `mysql2` 随插件打包。
- 附件上传 / 管理界面尚未完成，目前附件由数据层与同步层支持，界面只读展示占用。
