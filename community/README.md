# Community Distribution Pack · 社区分发材料草稿

本目录提供向 Magpie 社区插件仓库/市场提交收录所需的**草稿材料**，方便维护者或用户按需提交。

> **重要状态声明（诚实口径）**：
> 1. 本仓库**尚未**向任何社区插件仓库（如 `magpie-community/plugins`）提交 Pull Request。
> 2. Magpie 社区注册表的具体目录结构、字段 schema（如是否要求 `manifest.json`、`icon` 路径格式、下载 tarball URL 格式或 npm 包名规范）会随时间变化；提交前**务必先阅读目标仓库当时的 `README`、贡献指南与已有条目的字段格式**，再基于 `registry-entry.draft.json` 调整。
> 3. 当前已验证的安装方式是**本地目录安装**（`magpie plugin add --yes <本地目录路径>`，源码目录或 GitHub Release ZIP 解压后的目录），Magpie CLI 也支持 `github:owner/repo` / git / npm 等来源（以 `magpie plugin --help` 当时输出为准；本仓库在发布说明中只承诺已实测的本地路径安装方式）。

## 文件说明

- `PR_DESCRIPTION.md`：向社区插件索引仓库提交收录 PR 时可直接复用的中英文 PR 正文模板（含插件功能、权限说明、测试报告摘要与验证命令）。
- `registry-entry.draft.json`：参考现有社区条目字段习惯整理的草稿 JSON（字段需按目标仓库 schema 核对后使用）。
- `PERMISSIONS_AND_SECURITY.md`：为什么本插件声明 `"permissions": []`、只监听 `127.0.0.1`、访问外部归档目录的安全论证。

## 建议的仓库 Topics 与元数据

- **GitHub Topics**：`magpie-plugin`、`magpie`、`usage-tracking`、`backup`、`claude-code`、`claude-desktop`
- **License**：MIT
- **版本**：`0.2.0`
