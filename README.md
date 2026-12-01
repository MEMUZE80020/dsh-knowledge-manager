# dsh-knowledge-manager

**让 DSH 记住你们一起踩过的坑、定下的规矩和验证过的结论——下次对话它自己会查。**

装上它，你不需要再手动整理笔记：DSH 每轮回答前会查本地知识库，回答完把值得留下的东西记下来；敏感内容会被标红、默认不外传。

![条目管理](https://gitee.com/memuze/dsh-knowledge-manager/releases/download/v0.3.7/entries.png)

## 仓库

| 站点 | 地址 |
| --- | --- |
| Gitee（国内推荐） | https://gitee.com/memuze/dsh-knowledge-manager |
| GitHub | https://github.com/MEMUZE80020/dsh-knowledge-manager |

两个仓库同步发布同一份代码；更新检查会同时查询，优先采用 Gitee 的结果。

## 装好之后，你会得到什么

- **不再重复踩坑**：以前调试过的报错、配置、项目约定，下次提问会自动被检索出来，不用你重新解释一遍。
- **知识自动沉淀**：DSH 回答完会检查“这轮有没有值得记的”，把认可过的结论、踩坑经验拆成一条条知识点存进本地库。
- **敏感内容有护栏**：密码、token、合同、客户名单这类内容自动标红/标黄，默认不推送云端，避免误发。
- **对话里能看见“这轮学到了什么”**：每轮结束后的知识卡片显示新增/更新/引用了哪些条目，点一下就能跳转定位。

![对话中的本轮知识卡片](https://gitee.com/memuze/dsh-knowledge-manager/releases/download/v0.3.7/turn-card.png)

## 安装

```bash
# 国内推荐（Gitee）
dsh plugin --profile web add https://gitee.com/memuze/dsh-knowledge-manager.git

# 或 GitHub
dsh plugin --profile web add github:MEMUZE80020/dsh-knowledge-manager
```

或在 DSH 的「插件 → 添加插件」里填：

```
https://gitee.com/memuze/dsh-knowledge-manager.git
```

（GitHub 用户填 `github:MEMUZE80020/dsh-knowledge-manager`。）

也可以在 DSH 插件市场的「发现」页里装：**管理索引源…** 添加
`https://gitee.com/memuze/dsh-knowledge-manager/raw/main/market-index.json`，
然后搜索「知识管理」。详见 [docs/MARKET.md](docs/MARKET.md)。

重启 DSH 后，侧栏出现「知识管理」，同时注册 `kb_search` / `kb_record` / `kb_catalog` 等工具。

## 手动安装（ZIP）

1. 下载安装包（任选其一）：
   - Gitee：[dsh-knowledge-manager-0.3.7.tgz](https://gitee.com/memuze/dsh-knowledge-manager/releases/download/v0.3.7/dsh-knowledge-manager-0.3.7.tgz)
   - GitHub：[dsh-knowledge-manager-0.3.7.tgz](https://github.com/MEMUZE80020/dsh-knowledge-manager/releases/download/v0.3.7/dsh-knowledge-manager-0.3.7.tgz)
2. 解压到一个目录（`tar -xzf`，无需构建）
3. DSH「插件 → 添加插件」选择解压目录；或 `dsh plugin --profile web add <解压目录绝对路径>`
4. 重启 DSH 生效

## 主要能力

- 本地 SQLite 多库（主库 `dsh-main` + 主题库），中文子串检索（FTS5 trigram）
- 「本地库」与「云端库」分开：本地库列出本机所有库；云端库按连接地址展开云端副本，每个本地库各占一个 `dshkb_<账号>_<库名>` 的云端库
- 增量同步：以 `operated_at` 操作时间为游标，没变化的条目不重复上传/拉取；附件带 pushed 标记，大文件按服务端单包上限自动分片
- 数据管理：导出 / 导入单个 `.dshk` 文件（库、表结构、条目、附件）；导入支持替换 / 覆盖 / 增量，3 秒确认、进度条、导入前自动备份
- 备份与恢复：手动备份、分页、全选/多选删除、下载、重命名、回滚；备份内容可树形预览并搜索
- 条目管理：搜索（已删除条目也能搜到并带徽章）、时间/来源/敏感态筛选、分页、批量分类
- 三种时间：创建时间（不可变）、修改时间（内容变化）、操作时间（同步依据）；删除走墓碑，可还原并同步
- 疑似（黄色）/ 敏感（红色）标签；连接级「同步敏感数据」开关（高级设置，默认关闭）
- 对话知识卡片：新增、更新（修订）、引用，按写入时快照显示
- 本地即时推送、云端轮询、手动同步；同步队列在云端库页的悬浮窗查看
- 版本号从 `package.json` 读取；更新检查同时查 Gitee 与 GitHub（含国内加速镜像），优先采纳 Gitee，下载时两个源并行竞速

## 已完成的清单

- ✅ 本地 SQLite 多库与主题表，FTS5 trigram 中文子串检索
- ✅ 条目管理：搜索、时间/来源/敏感态筛选、分页（每页 10 条）、批量设为敏感/普通、删除、跳转闪烁定位
- ✅ 已删除条目：墓碑保留、可还原；搜索仍能命中并显示「已删除」徽章，详情可读
- ✅ 疑似（黄色）/ 敏感（红色）标签，手动通过、设为敏感、随时切换；对话卡片按写入时快照显示
- ✅ 对话知识卡片：新增 / 更新（修订）/ 引用，可点击打开对应条目
- ✅ 本地库 / 云端库两个页面；一个连接地址对应一组 `dshkb_<账号>_*` 云端库
- ✅ 每个本地库独立同步到自己的云端库；空远程库不生成空壳，启动时清理空镜像与孤儿文件
- ✅ 增量同步（`operated_at` 游标、附件 pushed 标记）；同步不再自动产生备份
- ✅ 敏感数据默认不出本机；需要时可在「连接 → 编辑 → 高级设置」按连接开启同步
- ✅ 附件由 Agent 记录时附带，默认随条目推送；按 `max_allowed_packet` 一半分片，主行占位 + `next_part` 链，拉取校验 sha256
- ✅ 条目详情展示附件：图片灯箱（背景点击/按钮/Esc 关闭，右键另存），其他文件下载
- ✅ `.dshk` 专用格式：导出/导入/备份统一；导入替换 / 覆盖 / 增量，导入前自动备份（`<时间戳>-<文件名>-备份`）
- ✅ 备份与恢复页：手动备份、导入、分页、多选删除、下载、重命名、回滚
- ✅ 备份与导入内容预览：树形展开库与条目，搜索自动展开并高亮命中；条目展开看正文、三种时间、附件
- ✅ 设置页按分类分栏（同步与云端 / 敏感词 / 附件 / 注入 / 数据管理）；「数据管理」只保留导出、导入、清除
- ✅ 连接密码与全部设置只存 `~/.dsh/dsh-knowledge-manager.json`，旧配置一次性迁移；空密码保存不会覆盖已存密码
- ✅ 一键清除全部数据（10 秒二次确认）
- ✅ HTTP 接口接入 DSH 准入校验（Host/Origin 围栏 + 登录令牌）
- ✅ 版本号由服务端读 `package.json`，面板不会把自己当成待更新
- ✅ 已收录进 awesome-dsh-plugin 插件市场（memory 分类）
- ✅ GitHub 更新检查 / 自动更新，内置国内加速通道；Release 提供 `.tgz` 预构建包

## 未完成 / 待验证（欢迎提 Issues 或 PR）

- ⚠️ **上传到远程库（本地 → 云端推送）**：代码已实现，但**未经多设备并发、冲突、断网重试的完整人工验证**；遇到问题请反馈。
- ⚠️ 附件只能由 Agent 在记录时附带，界面不提供上传入口（按设计：条目不开放用户手动添加附件）
- ⚠️ macOS / Linux 未实测（当前仅在 Windows + DSH 桌面端验证）
- ✅ **移动端适配**：窗口收窄或开在右侧侧边栏时自动切单列布局（顶部横向导航、按钮置底）
- ~~⚠️ 深色主题个别颜色、窄窗口布局尚未打磨~~（**暂时不做**）
- ~~⚠️ 英文界面与英文文档未完整翻译~~（**暂时不做**）
- ~~⚠️ npm 发布未完成（当前仅 GitHub 安装）~~（**暂时不做**）

> 带 ⚠️ 的项属于“能跑但没被充分验证”或“还没做”，发现问题请直接开 Issue；划掉的项暂时不计划处理。
## 数据与隐私

- 所有知识只存在本机：`~/.dsh/knowledge/`，不上传仓库。
- 所有设置项与外部连接密码只存在 `~/.dsh/dsh-knowledge-manager.json`（仅本机、不随云端同步，也不写入 DSH 的凭据文件）；旧版本的设置只在升级后首次启动时复制一次。
- 本地 HTTP 接口（`/kb-api`）接入 DSH 准入校验，只接受本机 DSH 页面发起的请求。
- 附件默认上传云端（可在设置或单个连接里关闭）；敏感条目的附件不会上传，只留在本机。
- 更新检查只访问 GitHub（含国内镜像），不包含任何私人服务器地址。

## 链接

- GitHub：https://github.com/MEMUZE80020/dsh-knowledge-manager
- 作者主页（B 站）：https://space.bilibili.com/41158746
- License：MIT（见 [LICENSE](LICENSE)）
