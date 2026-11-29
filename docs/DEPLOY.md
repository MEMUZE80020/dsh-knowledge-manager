# 部署手册：MariaDB / MySQL 知识库

本插件把知识库放在两种地方：本机 SQLite（默认，零配置）和你自己的 MariaDB / MySQL（可选，用于多设备共享）。检索始终在本机副本上执行，云端只负责存数据与合并。

## 一、准备一台服务器

- 系统：Linux（Debian/Ubuntu 或任意发行版），1 核 1G 起。
- 端口：3306（建议只在防火墙放行到你的 IP，或改用私有网络）。
- 建议磁盘：知识条目是纯文本；附件默认也会推送到云端（见第六节），按你要同步的附件量留足空间，纯文本知识库 10G 足够长期使用。

## 二、用 Docker Compose 起一个 MariaDB

```yaml
# /srv/dsh-kb/docker-compose.yml
services:
  mariadb:
    image: mariadb:11
    restart: unless-stopped
    environment:
      MARIADB_ROOT_PASSWORD: "换成强密码"
    ports:
      - "3306:3306"
    volumes:
      - ./data:/var/lib/mysql
      - ./conf.d:/etc/mysql/conf.d
    command: >
      --character-set-server=utf8mb4
      --collation-server=utf8mb4_unicode_ci
      --innodb-buffer-pool-size=128M
```

```sh
mkdir -p /srv/dsh-kb/conf.d && cd /srv/dsh-kb && docker compose up -d
```

## 三、进入容器建账号（不用建库）

### 3.1 先找到容器名并进入命令行

```sh
docker ps --format 'table {{.Names}}\t{{.Image}}\t{{.Ports}}'

# 在 docker-compose.yml 所在目录执行（容器名自动匹配）
docker compose exec mariadb mariadb -uroot -p

# 或指定容器名
docker exec -it dsh-kb-mariadb-1 mariadb -uroot -p
```

提示 `Enter password:` 时输入 compose 里的 `MARIADB_ROOT_PASSWORD`（输入时不显示，正常）。看到 `MariaDB [(none)]>` 就成功；`\q` 或 `exit` 退出。

> MySQL 官方镜像把命令换成 `mysql`。

### 3.2 只建账号，库交给插件建

```sql
CREATE USER IF NOT EXISTS 'dsh_kb'@'%' IDENTIFIED BY '换成你自己的强密码';

GRANT ALL PRIVILEGES ON `dshkb\_%`.* TO 'dsh_kb'@'%';

FLUSH PRIVILEGES;
```

**不要手动 `CREATE DATABASE`。** 插件会按固定规则自己建库：

```
dshkb_<账号>_<库名>
```

例如账号 `dsh_kb` 第一次同步会建 `dshkb_dsh_kb_main`；账号 `1024` 会建 `dshkb_1024_main`。这样同一台服务器上不同账号的同名库不会互相覆盖，插件也只认这个前缀的库，服务器上其它库（包括你之前手动建的）一律忽略。

如果服务端不允许通配授权（少数托管数据库会禁用），把 GRANT 换成：

```sql
GRANT CREATE ON *.* TO 'dsh_kb'@'%';
GRANT ALL PRIVILEGES ON `dshkb\_%`.* TO 'dsh_kb'@'%';
```

或者让管理员先建好 `dshkb_<账号>_main` 再授权给这个账号。

#### 每一处写的到底是什么

| SQL 里的位置 | 含义 | 能不能换成别的 |
| --- | --- | --- |
| `'dsh_kb'`（`CREATE USER` 前面） | **用户名**，登录用的账号名 | 能。如 `kb_user`、`memuze_kb`；最长 32 字符，建议小写字母+数字+下划线 |
| `'%'`（`@` 后面） | **允许从哪台机器登录**，不是邮箱也不是密码 | 能。`%` = 任意主机；`'203.0.113.10'` = 只允许这台；`'192.168.1.%'` = 只允许这个网段 |
| `'换成你自己的强密码'` | **密码** | 必须换成自己的 |
| `dshkb\_%`（GRANT 里） | 插件要用的库名前缀 | 不要改；账号名会自动嵌进前缀 |

#### 换成别的账号名

```sql
CREATE USER IF NOT EXISTS 'kb_user'@'%' IDENTIFIED BY '你的强密码';
GRANT ALL PRIVILEGES ON `dshkb\_%`.* TO 'kb_user'@'%';
FLUSH PRIVILEGES;
```

之后插件里用户名填 `kb_user`，插件建出来的库是 `dshkb_kb_user_main`。

#### 检查账号建好了没

```sql
SELECT user, host FROM mysql.user WHERE user = 'dsh_kb';
SHOW GRANTS FOR 'dsh_kb'@'%';
```

### 3.3 到插件里怎么填

打开「知识管理 → 库与连接 → 添加连接」：

| 插件里的字段 | 填什么 |
| --- | --- |
| 主机 | 服务器 IP 或域名，如 `192.168.1.20`；**别填 localhost**（那是你本机） |
| 端口 | `53306`（compose 的映射端口；容器内部才是 3306） |
| 用户名 | `dsh_kb`（或你换的名字），**不要带 `@'%'`** |
| 密码 | 3.2 里设的密码；保存后写入 `~/.dsh/dsh-knowledge-manager.json`，密码框下显示「已保存在本机（不随云端同步）」 |
| TLS | 先关；链路要加密见第四节 |

点「测试连接」→ 保存 →「立即同步」。插件会自己建 `dshkb_<账号>_main` 和六张 `dsh_kb_*` 表，不需要你建库或建表。

### 3.3.1 本插件把设置存在哪

所有设置、外部连接（含密码、敏感同步开关）都在这一个文件里，不写进知识库、也不写进 DSH 的凭据文件：

```
~/.dsh/dsh-knowledge-manager.json
```

结构大致是：

```json
{
  "version": 1,
  "connections": {
    "your-host:3306:your-user": {
      "host": "your-host", "port": 3306, "user": "your-user",
      "tls": false, "pushAttachments": true, "password": "..."
    }
  },
  "settings": { "pushAttachments": true, "syncIntervalSec": 60 }
}
```

连接本身（主机、端口、用户名、TLS、附件开关、密码、最近同步状态）也在这个文件里，知识库里不再有连接表数据。

- 权限：POSIX 系统上写成 `0600`；Windows 上走用户目录的默认权限。
- 升级后**第一次启动**会把旧版本留在 `kb_setting`、`kb_connection.password` 里的内容复制过来，并清空旧副本；文件里记了迁移标记，之后每次启动不再扫描。
- 所有设置项与连接密码都只在这个文件里；它不参与云端同步，换机器要重新填一次密码。

### 3.4 清理以前误建的库

如果之前照着旧文档手动建过库（比如 `dsh_kb_1024`），插件已经不再使用它，可以删掉：

```sql
SHOW DATABASES LIKE 'dsh_kb%';          -- 先看看有哪些
DROP DATABASE IF EXISTS `dsh_kb_1024`;  -- 换成你要删的库名，确认里面没有别的东西再删
```

只想删插件建的表、保留库本身：

```sql
DROP TABLE IF EXISTS `dsh_kb_1024`.`dsh_kb_knowledge`, `dsh_kb_1024`.`dsh_kb_revisions`,
  `dsh_kb_1024`.`dsh_kb_tombstones`, `dsh_kb_1024`.`dsh_kb_catalog`,
  `dsh_kb_1024`.`dsh_kb_meta`, `dsh_kb_1024`.`dsh_kb_attachments`;
```

## 四、加密传输

- 插件高级设置里打开 TLS 后才会用加密连接；自签证书会接受（`rejectUnauthorized: false`），生产环境建议用受信任证书。
- 只在可信内网使用时可以关闭 TLS；关闭时敏感条目依然不会上传（见下）。

## 五、敏感内容

- 关键词命中（密码、token、密钥、账号、身份证、手机号等）→ 标为敏感，永不推送云端，云端不会留下占位符。
- 公司、经营、财务、合同、客户等命中 → 标为疑似，默认也不推送，进「疑似记录」等你批量归类。
- 敏感与疑似条目在本机仍可搜索、仍可被每轮检索注入，只是不出本机。

## 六、附件同步

知识条目本身仍在你本机的本地库里（主库 `dsh-main`，还可以有多个 agent 库）；连上外部库并同步后，**每个本地库各占一个云端库**：`dshkb_<账号>_main`、`dshkb_<账号>_<库名>`……在 DBeaver 里就是各自的 `dsh_kb_knowledge` 表。

附件（图片、PDF、日志等文件本体）**默认与条目一起推送到云端**，这样换机器连上同一个库时附件也在一起。

- 关闭位置：设置 → 同步与云端 →「默认推送附件」（关掉后只同步文本），或库与连接 → 编辑某个连接 →「附件也推送到云端」单独关掉；设置页还有「应用到所有已有连接」。
- 新连接的初始值取自设置页的默认开关。
- 只推送「会被推送的条目」的附件：敏感 / 疑似条目不进云端，它们的附件也不会离开本机；取消条目同步后，附件同样不会上传。
- 如果确实要把敏感数据也同步上去：云端库 → 该连接「编辑」→「高级设置」→ 勾选「同步敏感数据」。默认关闭，跟着这条连接走（存在配置文件 `connections.<地址>.syncSensitive`），设置页没有批量开关。
- 附件以文件本体存进云端 `dsh_kb_attachments` 表（含 sha256 与体积），拉取时会落回本机 `~/.dsh/knowledge/attachments/<库>/<附件 ID>/`。
- 超过服务端单包上限的文件会自动分片：插件先读 `@@max_allowed_packet`，按它的一半切（16M → 8M 一片），主行只留元数据占位，`next_part` 指向下一片，读取时顺着链路拼回并校验 sha256。所以**不需要**为了附件去改服务器配置，16M 的默认上限也能传 100MB 的文件。
- 分片只在云端存在；本机永远是完整文件，界面也只读本机文件。
- 云端库体积按附件累计，删除条目不会自动清理云端附件；需要腾空间时请在云端手动清理。

## 七、多设备

同一账号在多台机器上连接同一个库即可：各机器保有自己的本地副本，云端按 `updated_at` + 版本合并；两边都改同一条时新者留下、旧版进历史并标「有修改」，删掉新版会回退到旧版。

## 八、排障

| 现象 | 处理 |
|---|---|
| 连接被拒 | 检查端口、防火墙与 `bind-address`；Docker 部署时确认 3306 已映射 |
| 看不到库 | 确认账号有对应 database 的权限：`SHOW GRANTS FOR 'dsh_kb'@'%'` |
| 建库失败 / 插件没有自动建库 | 账号缺 `CREATE`，按 3.2 授权 ``dshkb\_%``，或让管理员先建好 `dshkb_<账号>_main` 再授权 |
| 报 `Table '...dsh_kb_knowledge' doesn't exist` | 插件现在同步前会自动建表；如果仍出现，说明这个库里表被手工删过，再同步一次会重建。注意旧版误建的 `dsh_kb_*` 库不再被使用 |
| 报 `远程库 X 里的数据属于 Y，已跳过` | 有人把库改名或复制了；数据带库名标记，插件拒绝把两个库混在一起 |
| 「备份与恢复」一直显示加载中 | 现在会直接显示「状态加载失败」和具体原因，并提供「重试」；如果某个库损坏，页面会单独列出读不出来的库名 |
| 同步一直失败 | 侧栏「备份与恢复」看待推计数与错误；本地写入不受影响，恢复网络后自动补推 |
| 同步报 `Access denied ... (using password: NO)` | 连接没有保存密码（“测试连接”用的是表单里的密码，同步用的是本机存的密码）。打开「库与连接 → 编辑」，密码框下会显示“已保存 / 还没保存”，重新填一次密码点保存，再同步 |
| DSH 起不来，日志里 `credentials ... must match` 或 `has unknown kind` | 0.3.5 之前的版本把数据库密码写进了 DSH 凭据文件，凭据服务下次启动时校验失败。新版本密码已改存到本机插件数据库；已经卡住的机器：编辑 `~/.dsh/.credentials.yaml`，删掉 `records` 下 `dsh-knowledge-manager/` 那条，再启动 |
| 附件推送失败（`packet too large` / `ER_NET_PACKET_TOO_LARGE`） | 正常情况已按 `@@max_allowed_packet` 的一半分片；仍报错说明单包上限异常小，按第三节把 `max_allowed_packet` 调到 4M 以上 |
| 提示“附件文件在本机缺失” | 附件还没从云端拉回，或该文件只存在于另一台机器；等一次同步，或到那台机器上打开条目 |
| 附件没有上传 | 检查设置里的「默认推送附件」与库与连接里该连接的「附件同步」是否都开着；敏感条目的附件按设计不上传 |
| 中文搜索搜不到 | 本机索引正在重建或关键词不足 3 字；短语不足 3 字会退化为子串匹配 |

## 九、用 Lucky 把数据库端口转到 443（域名 + HTTPS）

先说清楚一件事：**MariaDB 不是 HTTP 服务，Lucky 的「Web 服务 / HTTPS 反向代理」不能代理它**。用 HTTPS 反代去套 MySQL 端口，客户端握手会直接失败。要让数据库走 443，必须用 Lucky 的 **TCP 端口转发**，它只做四层转发、不解析协议。

### 9.1 什么时候需要

- 服务器只开放 443（或公司/学校网络只放行 443），53306 出不去；
- 已经有域名并解析到这台服务器。

### 9.2 Lucky 里加一条 TCP 转发

1. 打开 Lucky 管理页面（默认 `http://服务器IP:16601`，以你安装时的端口为准），登录。
2. 左侧「端口转发」→「添加转发规则」。
3. 填：
   - **规则名称**：`dsh-kb`（随意）
   - **监听地址**：`0.0.0.0`，**监听端口**：`443`
   - **转发目标**：`127.0.0.1:53306`（Lucky 和 MariaDB 在同一台机器时）
   - 协议选 **TCP**
4. 保存并启用。确认 443 没有被 Lucky 的「Web 服务」或其它站点占用（同一端口只能有一个监听者）。
5. 防火墙/安全组放行 `443/tcp`。

> 如果 Lucky 自己要用 443 做 HTTPS 网站，就不能再拿 443 转发数据库。二选一，或者给数据库换一个不冲突的端口（比如 8443）再转发。

### 9.3 插件里怎么填

| 字段 | 值 |
| --- | --- |
| 主机 | 你的域名，如 `db.example.com` |
| 端口 | `443` |
| 用户名 / 密码 | 3.3 建的那个账号 |
| TLS | 纯 TCP 转发**不加密**，保持关闭；想让链路加密，用 MariaDB 自己的证书（见第四节）并在插件里打开 TLS |

### 9.4 安全提醒

把数据库暴露到公网 443 等于把它交给全互联网扫描，务必：

- 账号只授 `dsh_kb.*`，不要用 root；
- 密码用长随机串；
- 有条件就在 Lucky 上加 IP 白名单，或改用 WireGuard / SSH 隧道（`ssh -L 53306:127.0.0.1:53306 user@server`），比直接暴露端口安全得多。

## 十、不用 Docker：systemd 直接跑 MariaDB

```sh
# Debian / Ubuntu
apt install -y mariadb-server
systemctl enable --now mariadb
mysql_secure_installation
```

`/etc/mysql/mariadb.conf.d/99-dsh-kb.cnf`：

```ini
[mysqld]
character-set-server=utf8mb4
collation-server=utf8mb4_unicode_ci
bind-address=0.0.0.0
```

```sh
systemctl restart mariadb
```
