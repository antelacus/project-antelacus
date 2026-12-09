# TRACK — mcp-publishing v2.6.0

## 一、范围与裁定

- 模式：standard · 目标：Jason 在网页版 Claude、手机 App 与 Claude Code 里，经同一个连接器读取、保存并发布站上的内容，图片经上传链接进站。
- 范围（Phase 1 盘问前的草案，盘问后以 REQ 为准）：
  1. 发布核心（校验 → `save_content_item` → 缓存标签失效）从后台表单动作里拆出，成为后台与连接器共用的一个模块
  2. 连接器端点：Next 应用里的一条路由，随现有镜像发布
  3. 认证：Supabase Auth 的 OAuth 2.1 服务器；站内授权同意页；发现端点；每次调用核对管理员身份
  4. 工具：读（含草稿）与写（存草稿、发布、撤回）
  5. 图片：工具给出上传链接，图片经现有后台登录上传；连接器只读回已上传图片的地址
  6. 上线顺序：只读能力先到生产并用真实客户端跑通认证全链路，之后才加写入工具
  7. 运维文档：连接器的添加、吊销与停用步骤
- 明确不做：
  - 命令行发布工具（连接器在 Claude Code 里同样可用，一层外壳够了）
  - 上架官方连接器目录、原生文件传输（只对目录内的连接器生效）
  - 预发布站点上的连接器（它在 Cloudflare Access 之后，Claude 的服务器进不来）
  - 多用户、按工具分级的权限
- 全局约束（约束所有批次）：
  - The Floor：本版不新增任何密钥。service-role 客户端仍只在管理员校验之后、从一个出口发放（`tests/` 里的守卫测试保持通过）。令牌、授权码、请求体不进日志。草稿经工具结果到达 Jason 自己的 Claude 账号——这是本功能的用途，不是泄漏；除此之外草稿不出站
  - 公开页面保持可缓存：规则在项目 `CLAUDE.md`「Routing and languages」；新的顶层路径须登记进 `src/i18n/routing.ts`
  - content-publishing REQ §5.3 的规则（幂等、slug、新鲜度、发布时间）对连接器的写入同样成立
  - 写入工具进生产之前，认证全链路已在生产上由真实客户端验证过（范围 6）
- 已核的外部约束（Phase 2 迁入 DESIGN 的外部约束一节，届时此处只留指针）：
  - Claude 连接器（已核，官方文档）：个人账号可用的认证只有 OAuth 与无认证；静态请求头仅对少数组织开放。OAuth 须支持 S256 PKCE；未授权时端点须答 `401` 并带 `WWW-Authenticate: Bearer resource_metadata=…`；受保护资源元数据里的 `resource` 须与用户填入的地址逐字相等；回调地址为 `https://claude.ai/api/mcp/auth_callback`（文档提示将来可能换成 `claude.com`，两者都放行）；Claude Code 用本机回环回调。发现、注册、换令牌须在 10 秒内作答。出站网段 `160.79.104.0/21`
  - Claude 连接器的文件传输（已核，官方文档）：只对目录内的连接器生效；按地址添加的连接器收不到文件，也收不到报错
  - Supabase Auth（已核，对生产项目的公开端点）：OAuth 服务器处于关闭状态（发现端点答 `feature_disabled`），须在控制台打开；签名密钥已是 ES256；该功能为 beta；授权同意页的地址 = 项目的 Site URL + 配置的路径，所以它只能在生产域名上；动态客户端注册是可选开关
  - 预发布（已核，`docs/DEPLOYMENT.md`）：与生产共用一个 Supabase 项目，无 service-role 密钥；在 Cloudflare Access 之后
  - Claude Duet（只核到二手来源，官方文档未提）：多家接入方的说明称 Duet 沿用账号上已添加的连接器，自定义连接器在内；一篇实测称定时任务用不了自定义连接器。以 Jason 账号上的实测为准
  - 未核，Phase 2 前须有结论：Cloudflare 对来自 Anthropic 网段的请求是否质询；Supabase 的 OAuth 令牌能否被 `auth.getUser()` 接受；Supabase 是否声明支持 Client ID Metadata Document
- 裁定（一行一条，只记「批了什么」）：
  - 2026-11-27 · 端点放在 Next 应用内；认证用 Supabase OAuth（Jason 初判：无判断；Claude 提议，Jason 批准） · Jason · 级联：REQ（待开）
  - 2026-11-27 · Claude 可直接发布上线，图片在范围内（Jason 初判，即终判；图片的实现方式见下一条） · Jason · 级联：REQ（待开）
  - 2026-12-09 · 入口只做连接器，不做命令行工具（Jason 初判：连接器最好；Claude 反驳三点后维持） · Jason · 级联：本 TRACK 明确不做
  - 2026-12-09 · 图片走上传链接（Jason 初判为对话内直接上传，被文件传输的外部约束推翻） · Jason · 级联：本 TRACK 范围 5
  - 2026-12-09 · 开 v2.6.0，standard 模式，只读先行 · Jason · 级联：本 TRACK 范围 6
  - 2026-12-09 · 连接器覆盖全部四种内容类型；关于页不在本版（Claude 提议，Jason 批准） · Jason · 级联：REQ（待开）
  - 2026-12-09 · 连接器可撤回，不可删除（Claude 提议，Jason 批准） · Jason · 级联：REQ（待开）
  - 2026-12-09 · 「存草稿」与「改变公开内容」是两个工具，存草稿的工具碰不到已发布条目（Claude 提议，Jason 批准） · Jason · 级联：REQ（待开）
  - 2026-12-09 · 保存须带读到的版本标记，条目其间被改过即拒绝（Claude 提议，Jason 批准） · Jason · 级联：REQ（待开）
  - 2026-12-09 · 不经发布即可在几分钟内整个停用连接器（Claude 提议，Jason 批准） · Jason · 级联：REQ（待开）、范围 7
  - 2026-12-09 · 未发布草稿经工具结果进入 Jason 自己的 Claude 对话，接受（Claude 提议，Jason 批准） · Jason · 级联：全局约束 The Floor 一条
- 盘问中未决：验收的客户端（Jason 初判：网页版、手机 App、Claude Code、Claude Duet 四处，他有 Duet 资格；Claude 原提议不含 Duet）；是否留版本历史（第一轮未答）
- Phase 0 待裁：TD-031（生产镜像的定期扫描）与 TD-032（Node 版本的一致性检查）登记时写明由下一版的 Phase 0 裁定

## 二、批次

批次在 Phase 2 设计门之后切入。

## 三、门与发布

**评审发现登记**：无（尚未过门）。

## 四、Session-end pickup
