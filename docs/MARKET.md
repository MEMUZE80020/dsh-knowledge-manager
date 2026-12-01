# 在 DSH 插件市场里安装

本仓库自带一份 DSH 插件市场索引（`market-index.json`），安装源指向 Gitee，
所以国内网络不用代理也能装。

## 添加索引

1. 打开 DSH → **插件** → **发现**（Discover）
2. 点 **管理索引源…**（Manage index sources…）
3. 添加下面这个地址：

```
https://gitee.com/memuze/dsh-knowledge-manager/raw/main/market-index.json
```

4. 回到「发现」，搜索 `知识管理` 即可安装。

## 关于两个仓库

索引里的 `source` 指向 Gitee。GitHub 用户如果不方便访问 Gitee，仍可直接用命令安装：

```bash
dsh plugin --profile web add github:MEMUZE80020/dsh-knowledge-manager
```
