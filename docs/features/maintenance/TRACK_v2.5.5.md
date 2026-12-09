# TRACK — maintenance v2.5.5

## 一、范围与裁定

- 模式：maintenance · 目标：让分支闸门恢复为绿，并关掉生产依赖上的新公告；用户可见行为不变
- 范围：
  1. `next`、`eslint-config-next` 16.4.3 → 16.4.6：七条公告（GHSA-mfr8-8qww-v76h、GHSA-vc7v-qv4w-wrv8、GHSA-7qx7-33qx-rqx2、GHSA-f3mh-rxg3-f5g2、GHSA-pc58-hwjq-p385、GHSA-rhh4-g77r-r9qj、GHSA-vvgp-ww4w-46vf），受影响范围 16.0.0–16.4.4。本站没有 `use cache`、没有 Edge 运行时路由、没有把 `fetch` 的响应原样转发的路由，其中五条的前提不成立；图片优化的 SVG 绕过与自托管的响应串扰两条与本站的部署形态相关。取 16.4 线上的最新补丁版，不跨到 16.5
  2. `ws` 8.21.3 → 8.23.1（经 `@supabase/realtime-js` 引入，只改锁文件）：GHSA-37g9-w4hg-h9qr，自动回应 pong 无上限导致内存耗尽
  3. `.github/actions/vps`：`ubuntu-latest` 已指向 26.04，其 `ssh-keyscan` 输出里出现了不是公钥的行，指纹比对的循环在第一行就以 255 退出，`image` 任务因此无法到达 VPS。改为跳过空行与注释行，无法解析的行视为不匹配；没有任何主机密钥匹配时仍然中止 [infra]
  4. `Dockerfile` 运行阶段在构建时安装 Debian 已发布的安全更新：`node:24-bookworm-slim` 当前带着 6 个已有修复的 HIGH（`libpam` 四个包的 CVE-2025-6020、`libzstd1` 的 CVE-2026-124851、`zlib1g` 的 CVE-2026-85091），上游镜像尚未重建，Trivy 据此拦截。生产上正在运行的镜像同样带着它们——这正是 TD-031（只在构建时扫描）描述的情形
- 明确不做：把 runner 钉在固定的系统版本上（与 TD-032 同类的漂移问题，随它一起处理）；其他依赖升级
- 全局约束：
  - 版本地板：`package.json`（精确钉版）
  - 本版不含数据库迁移；不改本项目的源码
  - 构建键只覆盖构建上下文：上下文不变时沿用已验证的镜像，不会因为 Debian 出了新更新而重建
- 裁定：
  - 2026-12-09 · 闸门被新公告与 runner 换代同时卡住，按 maintenance 模式单独修，先于 v2.6.0 合并（Claude 提议并开工；Jason 合并 PR #22） · Jason · 级联：无

## 三、门与发布

**评审发现登记**：maintenance 模式不触发 Codex；改动不涉及源码，不跑 `/code-review`。

**Phase 4 证据**：
- 修复前：功能分支上连续五次运行（48223221365 … 48251908773）`check` 与 `image` 双红
- 运行 48253099192：`check` 转绿（审计 0 条）；`image` 越过 VPS 一步，停在镜像扫描——6 个 HIGH，全在基础镜像的 Debian 包里 → 范围 4
- 运行 48253831102（`41ac59d`）全绿：`check`、`ui` 两个分片（含 admin 的登录、保存、发布）、`image`（构建日志：16 个包被升级；扫描通过）、`staging-check`

**Phase 6 boxes**：
- [x] CHANGELOG 条目（Security）
- [x] TECHNICAL_DEBT 定稿：TD-032 补记 runner 系统版本的漂移（`ubuntu-latest`）
- [x] 旧值扫尾：`16.4.3` 在锁文件、CHANGELOG 与冻结文档之外无出处
- [x] staging：`staging-check` 绿（48253831102）；Jason 看过 staging 并勾选 `pr-checklist`，PR #22 合并 `92d7395`
- [x] 生产部署 + 核对 served key：production 48255376904 全绿、未回滚；`/api/build` 报 `3322c903…`，即 staging 验证过的镜像；容器内 Node v24.23.0、next 16.4.6，`libpam0g` 1.5.2-6+deb12u3、`libzstd1` 1.5.4+dfsg2-5+deb12u1、`zlib1g` 1:1.2.13.dfsg-1+deb12u1
- [x] tag `v2.5.5`（production 工作流的 `tag` 任务）
- [x] 各门读数（运行 / 改变了输出的拦截）：`check` 的 `npm audit` 7 / 5（功能分支上五次，拦下的是新公告）；`image` 的 VPS 指纹核对 7 / 0（五次红是检查自身坏了，不计为拦截）；`image` 的 Trivy 2 / 1（Debian 的 6 个 HIGH）；`ui` 两个分片各 2 / 0；`staging-check` 1 / 0；production `verify` 1 / 0
- [x] 文档预算为绿
- [x] **关版（最后一项）**：未了事项已归位（TD-032 的补记；已部署镜像无人扫描仍是 TD-031）→ `git mv TRACK.md TRACK_v2.5.5.md`
