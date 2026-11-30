<p align="center">
  <a href="https://github.com/sqing33/ChillCode">
    <img src="./assets/prod/t3-black-web-icon-192x192.png" width="96" height="96" alt="Chill Code logo" />
  </a>
</p>

<h1 align="center">Chill Code</h1>

<p align="center">A personal, unofficial fork of T3 Code.</p>

# Chill Code 二开说明

本仓库是 [pingdotgg/t3code](https://github.com/pingdotgg/t3code)（T3 Code）的二次开发版本，遵循其开源许可（MIT）。

上游项目是一个编码代理客户端：桌面端（Electron）、Web 端、手机端（React Native）加一个服务端运行时，支持多家编码代理供应商、终端、远程配对与 MCP。**本仓库保留上游的全部核心能力**，在此基础上做了下列改动。

完整的项目介绍、功能特性、供应商支持、部署文档，请查阅上游：

- 上游仓库：https://github.com/pingdotgg/t3code
- 上游文档：仓库内 `docs/` 目录（`docs/user/` 面向用户，`docs/internals/` 面向实现）

仓库内也保留了上游的 README 快照，供参考：

- [README.upstream.md](README.upstream.md)（英文）

> 该快照对应本仓库 fork 时的上游版本，其内容与链接均指向上游项目，不适用于本仓库。上游当前版本的 README 请以上游仓库为准。

本文件只描述**本仓库相对上游的差异**。

---

## 与上游的关系

| 项目 | 说明 |
| --- | --- |
| 上游 | [pingdotgg/t3code](https://github.com/pingdotgg/t3code) |
| 许可 | MIT，保留上游的 `LICENSE` 与 `NOTICE.md` |
| 同步策略 | 个人自用，不做整体合并；需要时按需 cherry-pick 上游的单个修复 |
| 发布 | 不发布任何软件包、安装程序、应用商店条目或托管服务 |

本仓库的改动集中在**产品名、图标、面向用户的下载与仓库链接**，以及**移除上游官网**。协议、运行时、数据结构均未改动。

---

## 本仓库的改动

- **产品名**：T3 Code 改为 Chill Code，覆盖 Web、桌面、手机、构建产物元数据与服务端 CLI 的用户可见文案。
- **图标**：上游应用图标替换为占位的 CC 字母标（51 个文件，含 Icon Composer 与 DMG 背景）。正式图标待定稿。
- **移除上游官网**：删除 `apps/marketing`（105 个文件）及其发布流程中的两个 job。
- **官方链接**：指向 T3 官方下载与仓库的链接改为指向本仓库或从源码构建；安全上报改为本仓库的 private security advisories。
- **保留未改动**：协议版本、包作用域、环境变量、数据目录、scheme、CLI 命令名与 bundle id 全部保持上游原样，以保证官方手机客户端与旧数据兼容。

两项**功能性依赖未改动**，需要改指向时设环境变量即可，无需改代码：

- `relay.t3.codes`（`T3CODE_RELAY_URL`）：远程连接中继，改动会导致手机端无法远程连接。
- `scripts/install.sh` / `install.ps1` 内的下载源（`T3CODE_RELEASE_BASE_URL`）：本仓库未发布 release，改指向会导致 404。

**已知未完成项**：

- i18n 正文（约 3852 处）仍为 T3 Code，需重跑 `i18n:generate` 并补齐翻译。
- `t3 update` 与手机端的 "Update server" 仍会拉取官方构建并覆盖本仓库，请勿执行。

---

## 维护说明

本文件随改动更新。新增二开改动时，请在「本仓库的改动」下补充条目。

上游迭代很快，本仓库优先按需 cherry-pick 单个修复，而非整体合并 `upstream/main`。合并上游改动时需注意：涉及产品名的改动会与本仓库冲突，涉及 `apps/marketing` 的改动本仓库已无对应目标。

---

## 许可与署名

本项目基于 [T3 Code](https://github.com/pingdotgg/t3code)，由 T3 Tools, Inc. 及贡献者开发，遵循 MIT License。

- 核心代码与架构由 T3 Code 贡献者完成
- 原项目地址：https://github.com/pingdotgg/t3code
- 本仓库的改动由本仓库维护者负责

"T3 Code" 名称、字标、标识与应用图标归 T3 Tools, Inc. 所有。本仓库与 T3 Tools, Inc. 无关联，未获其认可或支持，也不声称是官方 T3 Code 发布版本。

详见 [LICENSE](LICENSE)、[NOTICE.md](NOTICE.md) 与 [TRADEMARK.md](TRADEMARK.md)。
