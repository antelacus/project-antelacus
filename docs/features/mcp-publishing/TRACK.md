# TRACK — mcp-publishing v2.6.0

## 一、范围与裁定

- 模式：standard · 目标：Jason 在网页版 Claude、手机 App、Claude Code 与 Claude Duet 里，经同一个连接器读取、保存并发布站上的内容，图片经上传页进站。
- 范围与明确不做：`REQ.md` §1.2。
- 全局约束（约束所有批次）：
  - The Floor：本版不新增任何密钥。service-role 客户端仍只在管理员校验之后、从一个出口发放（`tests/` 里的守卫测试保持通过）。令牌、授权码、请求体不进日志。草稿经工具结果到达 Jason 自己的 Claude 账号——这是本功能的用途，不是泄漏；除此之外草稿不出站
  - 公开页面保持可缓存：规则在项目 `CLAUDE.md`「Routing and languages」；新的顶层路径须登记进 `src/i18n/routing.ts`
  - 写入工具进生产之前，认证全链路已在生产上由真实客户端验证过（REQ §5.1 规则 5）；TD-031、TD-032 也在此之前合并
- 已核的外部约束（Phase 2 迁入 DESIGN 的外部约束一节，届时此处只留指针）：
  - Claude 连接器（已核，官方文档）：个人账号可用的认证只有 OAuth 与无认证；静态请求头仅对少数组织开放。OAuth 须支持 S256 PKCE；未授权时端点须答 `401` 并带 `WWW-Authenticate: Bearer resource_metadata=…`；受保护资源元数据里的 `resource` 须与用户填入的地址逐字相等；回调地址为 `https://claude.ai/api/mcp/auth_callback`（文档提示将来可能换成 `claude.com`，两者都放行）；Claude Code 用本机回环回调。发现、注册、换令牌须在 10 秒内作答。出站网段 `160.79.104.0/21`
  - Claude 连接器的文件传输（已核，官方文档）：只对目录内的连接器生效；按地址添加的连接器收不到文件，也收不到报错
  - Supabase Auth（已核，对生产项目的公开端点）：OAuth 服务器处于关闭状态（发现端点答 `feature_disabled`），须在控制台打开；签名密钥已是 ES256；该功能为 beta；授权同意页的地址 = 项目的 Site URL + 配置的路径，所以它只能在生产域名上；动态客户端注册是可选开关
  - 预发布（已核，`docs/DEPLOYMENT.md`）：与生产共用一个 Supabase 项目，无 service-role 密钥；在 Cloudflare Access 之后
  - Claude Duet（只核到二手来源，官方文档未提）：多家接入方的说明称 Duet 沿用账号上已添加的连接器，自定义连接器在内；一篇实测称定时任务用不了自定义连接器。以 Jason 账号上的实测为准
  - Supabase 签发的 OAuth 令牌（已核，官方文档 token-security）：它是该用户的普通访问令牌（`role: authenticated`，另带 `client_id`），现有的行级权限对它照常生效；OAuth 的 scope 只管用户资料，不限制数据库访问。所以令牌不只对本连接器有效，持有者可直接访问 Supabase 的接口。本项目的行级权限只给管理员读权限，写入只经 service-role
  - MCP TypeScript SDK（已核，官方文档）：提供面向标准 `Request`/`Response` 的无状态处理器与 Bearer 校验门（含 401 质询与资源元数据地址），校验结果以 `authInfo` 传给工具
  - Next（已核，16.4.5 文档；装的是 16.4.3，落码时以类型为准）：`updateTag` 只能在 Server Action 里用；路由处理器里立即失效用 `revalidateTag(tag, { expire: 0 })`
  - 未核，设计定稿前须有结论：Cloudflare 对来自 Anthropic 网段的请求是否质询；OAuth 令牌是否带 `app_metadata`（行级权限的管理员判断读它）、能否被 `auth.getUser()` 接受；持令牌能否经 Auth 接口改该账号的密码或邮箱；Supabase 是否支持 Client ID Metadata Document（文档只写了动态客户端注册）；工具结果里的图片能否到达模型（REQ D-Q1）
- 裁定（一行一条，只记「批了什么」）：
  - 2026-11-27 · 端点放在 Next 应用内；认证用 Supabase OAuth（Jason 初判：无判断；Claude 提议，Jason 批准） · Jason · 级联：REQ §5.1
  - 2026-11-27 · Claude 可直接发布上线，图片在范围内（Jason 初判，即终判；图片的实现方式见下文） · Jason · 级联：REQ §5.4、§5.5
  - 2026-12-09 · 入口只做连接器，不做命令行工具（Jason 初判：连接器最好；Claude 反驳三点后维持） · Jason · 级联：REQ §1.2
  - 2026-12-09 · 图片走上传链接（Jason 初判为对话内直接上传，被文件传输的外部约束推翻） · Jason · 级联：REQ §5.5
  - 2026-12-09 · 开 v2.6.0，standard 模式，只读先行 · Jason · 级联：REQ §5.1 规则 5
  - 2026-12-09 · 连接器覆盖全部四种内容类型；关于页不在本版（Claude 提议，Jason 批准） · Jason · 级联：REQ §1.2、§5.2
  - 2026-12-09 · 连接器可撤回，不可删除（Claude 提议，Jason 批准） · Jason · 级联：REQ §5.4 规则 6
  - 2026-12-09 · 「存草稿」与「改变公开内容」是两个工具，存草稿的工具碰不到已发布条目（Claude 提议，Jason 批准） · Jason · 级联：REQ §5.3 规则 1、§5.4 规则 1
  - 2026-12-09 · 保存须带读到的版本标记，条目其间被改过即拒绝（Claude 提议，Jason 批准） · Jason · 级联：REQ §5.3 规则 2
  - 2026-12-09 · 不经发布即可在几分钟内整个停用连接器（Claude 提议，Jason 批准） · Jason · 级联：REQ §5.6
  - 2026-12-09 · 未发布草稿经工具结果进入 Jason 自己的 Claude 对话，接受（Claude 提议，Jason 批准） · Jason · 级联：全局约束 The Floor 一条
  - 2026-12-09 · Phase 0：TD-031 与 TD-032 都做，另开分支，在写入工具上线前合并（Claude 提议，Jason 批准） · Jason · 级联：全局约束
  - 2026-12-09 · 不做版本历史，写入只留一行日志（Claude 提议，Jason 批准） · Jason · 级联：REQ §1.2、§5.6
  - 2026-12-09 · Duet 在验收内，限交互式会话；失败原因在 Duet 一侧时不阻塞版本（Jason 初判：四处都须能用；Claude 反驳「研究预览期的产品不该是发版硬条件」后收窄） · Jason · 级联：REQ §5.1 规则 6
  - 2026-12-09 · 发布的确认靠客户端的每次询问，服务器不设确认步骤（Claude 给出 A/B，Jason 选 A） · Jason · 级联：REQ §5.4 规则 5
  - 2026-12-09 · 上传页单独做，条目只由 Claude 经工具写入；读回的图片附缩略图（Claude 提议，Jason 批准） · Jason · 级联：REQ §5.5
  - 2026-12-09 · 已发布条目的修改立即生效，不设待审状态（Claude 提议，Jason 批准） · Jason · 级联：REQ §5.4 规则 2
  - 2026-12-09 · 正文两种改法：整篇替换与精确替换（Claude 提议，Jason 批准） · Jason · 级联：REQ §5.3 规则 5
  - 2026-12-09 · 认证走不通且非本项目可改时停下交回，不自建 OAuth 服务器（Claude 提议，Jason 批准） · Jason · 级联：REQ §1.2
  - 2026-12-09 · REQ 定稿，进入 Phase 2 · Jason · 级联：REQ 全文

## 二、批次

批次在 Phase 2 设计门之后切入。

## 三、门与发布

**评审发现登记**：无（尚未过门）。

## 四、Session-end pickup
