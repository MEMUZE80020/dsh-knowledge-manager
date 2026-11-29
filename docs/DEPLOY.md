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

## 三、进入容器建账号与授权（插件侧只需填账号密码）

### 3.1 先找到容器名

```sh
docker ps --format 'table {{.Names}}\t{{.Image}}\t{{.Ports}}'
```

`docker compose up -d` 起的容器名一般是 `项目目录名-mariadb-1`（比如 `dsh-kb-mariadb-1`），下面的命令用它；用 `docker ps` 看到什么就换成什么。

### 3.2 进入数据库命令行

```sh
# 方式一：compose（在 docker-compose.yml 所在目录执行，容器名自动匹配）
docker compose exec mariadb mariadb -uroot -p

# 方式二：已有容器名
docker exec -it dsh-kb-mariadb-1 mariadb -uroot -p
```

提示 `Enter password:` 时输入 compose 文件里的 `MARIADB_ROOT_PASSWORD`（输入时不显示字符，正常）。看到 `MariaDB [(none)]>` 就成功了，可以开始敲 SQL；`\q` 或 `exit` 退出。

> MySQL 官方镜像把命令换成 `mysql`：`docker exec -it <容器名> mysql -uroot -p`。MariaDB 11 的 `mariadb` 客户端也兼容 `mysql` 命令。

### 3.3 建库、建账号、授权（一次性）

```sql
CREATE DATABASE IF NOT EXISTS `dsh_kb` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE USER IF NOT EXISTS 'dsh_kb'@'%' IDENTIFIED BY '换成你自己的强密码';

GRANT ALL PRIVILEGES ON `dsh_kb`.* TO 'dsh_kb'@'%';

FLUSH PRIVILEGES;
```

#### 每一处写的到底是什么

| SQL 里的位置 | 含义 | 能不能换成别的 |
| --- | --- | --- |
| `dsh_kb`（`CREATE DATABASE` 后面） | **库名**，装数据的数据库 | 能。任意字母/数字/下划线，建议全小写，如 `kb_data`。插件不用填它，连上后会自动列出 |
| `'dsh_kb'`（`CREATE USER` 前面） | **用户名**，登录用的账号名 | 能。如 `kb_user`、`memuze_kb`；最长 32 字符，建议小写字母+数字+下划线 |
| `'%'`（`@` 后面） | **允许从哪台机器登录**，不是邮箱也不是密码 | 能。`%` = 任意主机；`'203.0.113.10'` = 只允许这台；`'192.168.1.%'` = 只允许这个网段 |
| `'换成你自己的强密码'` | **密码** | 必须换成自己的，别照抄这行文字 |
| ``GRANT ALL PRIVILEGES ON `dsh_kb`.* TO 'dsh_kb'@'%'`` | 把上面那个库的权限授给上面那个账号 | 这两处要跟前面**完全一致**，改了用户名/库名这里也要跟着改 |

要点：

- `'用户名'@'主机'` 合起来才是一个账号：`'dsh_kb'@'%'` 和 `'dsh_kb'@'1.2.3.4'` 是两个不同的账号，别只改一半。
- 用户名和密码与库名是**互相独立**的，随便组合，只要三处 SQL 一致、插件里填对。
- `@'%'` 表示允许从任意主机登录；只想允许自己电脑，就把 `%` 换成你的公网出口 IP（查法：`curl ifconfig.me`）。
- `GRANT ALL ON 库名.*` 已包含建表权限；如果还想让插件自动建库，再执行：
  `GRANT CREATE, GRANT OPTION ON *.* TO '你的用户名'@'%';`

#### 换成别的账号名，写法示例

```sql
CREATE DATABASE IF NOT EXISTS `kb_data` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER IF NOT EXISTS 'kb_user'@'%' IDENTIFIED BY '你的强密码';
GRANT ALL PRIVILEGES ON `kb_data`.* TO 'kb_user'@'%';
FLUSH PRIVILEGES;
```

之后插件里就填：用户名 `kb_user`、密码 `你的强密码`；库名不用填。

#### 检查建好了没

```sql
SELECT user, host FROM mysql.user WHERE user = 'dsh_kb';
SHOW GRANTS FOR 'dsh_kb'@'%';
```

能查到一行、并且 GRANT 里有 ``ON `dsh_kb`.*`` 就对了。

### 3.4 到插件里怎么填

打开「知识管理 → 库与连接 → 添加连接」：

| 插件里的字段 | 填什么 | 对应 3.3 的哪一处 |
| --- | --- | --- |
| 主机 | 服务器 IP 或域名，如 `192.168.1.20`；**别填 localhost**（那是你本机） | — |
| 端口 | `53306`（你 compose 里的映射端口；容器内部才是 3306） | — |
| 用户名 | `dsh_kb`（或你换的名字），**不要带 `@'%'`** | `'dsh_kb'` |
| 密码 | 3.3 里设的密码 | `IDENTIFIED BY` 后面 |
| TLS | 先关；链路要加密见第四节 | — |

填完点「测试连接」：20 秒内会返回结果，成功会列出账号可见的库（如 `dsh_kb`）。保存后回库列表点「立即同步」，插件会在该库里自建 `dsh_kb_knowledge` / `dsh_kb_revisions` / `dsh_kb_tombstones` / `dsh_kb_catalog` / `dsh_kb_meta` / `dsh_kb_attachments` 六张表，**不需要手动 CREATE**。

宿主机验证（密码换成你的）：

```sh
mariadb -h 127.0.0.1 -P 53306 -u dsh_kb -p -e "SELECT 1"
```

连不上先看第八节排障。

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
| 同步报 `Access denied ... (using password: NO)` | 连接没有保存密码（“测试连接”用的是表单里的密码，同步用的是凭据服务里存的密码）。打开「库与连接 → 编辑」，密码框下会显示“已保存 / 还没保存”，重新填一次密码点保存，再同步 |
| 编辑页提示“凭据服务不可用” | 当前 DSH 版本的凭据服务未加载，密码无法保存；升级 DSH 或在插件页重装插件后再试 |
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
