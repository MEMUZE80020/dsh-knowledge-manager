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

## 三、建账号与授权（插件侧只需填账号密码）

插件连接后会自动列出该账号可见的 database，并自动建本地副本；如果本地有新库而云端没有，会用当前账号尝试 `CREATE DATABASE`。因此账号需要：

```sql
-- 用 root 执行一次
CREATE USER 'dsh_kb'@'%' IDENTIFIED BY '换成强密码';
GRANT CREATE, GRANT OPTION ON *.* TO 'dsh_kb'@'%';
```

> 不想给 `CREATE`/`GRANT OPTION` 也可以：由管理员先建好库再 `GRANT ALL ON db名.* TO 'dsh_kb'@'%'`，插件只会同步已授权的库，不会尝试建库。

已有账号时最省事的是直接给数据权限（库由你建好）：

```sql
CREATE DATABASE IF NOT EXISTS dsh_kb CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
GRANT ALL PRIVILEGES ON dsh_kb.* TO 'dsh_kb'@'%';
FLUSH PRIVILEGES;
```

插件首次同步会自己建表（`dsh_kb_knowledge`、`dsh_kb_revisions`、`dsh_kb_tombstones`、`dsh_kb_catalog`、`dsh_kb_meta`、`dsh_kb_attachments`），**不需要手动执行 CREATE 语句**；你只需要保证账号有 `CREATE` 或库已存在并授权。查看当前上限：

```sql
SHOW VARIABLES LIKE 'max_allowed_packet';
```

附件以文件本体（`LONGBLOB`）写进同一个库的 `dsh_kb_attachments` 表，所以还要确认服务端的 `max_allowed_packet` 不小于你的单个附件上限（默认 20MB，MariaDB 默认 `max_allowed_packet` 通常只有 16M，会被拒）。Docker 部署加一条启动参数，或写进 `conf.d`：

```ini
[mysqld]
max_allowed_packet=64M
```

```yaml
# docker-compose.yml 的 command 里追加
      --max-allowed-packet=64M
```

## 四、加密传输

- 插件高级设置里打开 TLS 后才会用加密连接；自签证书会接受（`rejectUnauthorized: false`），生产环境建议用受信任证书。
- 只在可信内网使用时可以关闭 TLS；关闭时敏感条目依然不会上传（见下）。

## 五、敏感内容

- 关键词命中（密码、token、密钥、账号、身份证、手机号等）→ 标为敏感，永不推送云端，云端不会留下占位符。
- 公司、经营、财务、合同、客户等命中 → 标为疑似，默认也不推送，进「疑似记录」等你批量归类。
- 敏感与疑似条目在本机仍可搜索、仍可被每轮检索注入，只是不出本机。

## 六、附件同步

附件（图片、PDF、日志等文件本体）**默认与条目一起推送到云端**，这样换机器连上同一个库时附件也在一起。

- 关闭位置：设置 → 同步与云端 →「默认推送附件」（关掉后只同步文本），或库与连接 → 编辑某个连接 →「附件也推送到云端」单独关掉；设置页还有「应用到所有已有连接」。
- 新连接的初始值取自设置页的默认开关。
- 只推送「会被推送的条目」的附件：敏感 / 疑似条目不进云端，它们的附件也不会离开本机；取消条目同步后，附件同样不会上传。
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
| 建库失败 | 账号缺 `CREATE`，按第三节补授权，或让管理员建好后授权 |
| 同步一直失败 | 侧栏「同步与备份」看待推计数与错误；本地写入不受影响，恢复网络后自动补推 |
| 附件推送失败（`packet too large` / `ER_NET_PACKET_TOO_LARGE`） | 正常情况已按 `@@max_allowed_packet` 的一半分片；仍报错说明单包上限异常小，按第三节把 `max_allowed_packet` 调到 4M 以上 |
| 提示“附件文件在本机缺失” | 附件还没从云端拉回，或该文件只存在于另一台机器；等一次同步，或到那台机器上打开条目 |
| 附件没有上传 | 检查设置里的「默认推送附件」与库与连接里该连接的「附件同步」是否都开着；敏感条目的附件按设计不上传 |
| 中文搜索搜不到 | 本机索引正在重建或关键词不足 3 字；短语不足 3 字会退化为子串匹配 |

## 九、不用 Docker：systemd 直接跑 MariaDB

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
