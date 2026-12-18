# Amazon Location Service Proxy

地址自动补全 + 地图定位服务端代理，基于 Amazon Location Service 和 MapLibre GL JS。它把搜索和地图瓦片请求路由到与请求国家最匹配的 Amazon Location Service (ALS) 区域，同时确保所有 API Key 都不出现在客户端。

[English](README.md)

## 项目特点

**API Key 不进客户端**：Amazon Location Service 官方示例通常将 API Key 直接嵌入前端代码，任何人打开浏览器 DevTools 即可获取。本项目通过服务端代理 + CloudFront 边缘注入，使 API Key 不出现在浏览器请求或响应中，降低客户端泄露风险。

- 地址搜索请求由 Express 后端代理，API Key 仅在服务端使用
- 地图瓦片请求通过 CloudFront 代理，CloudFront Function 在边缘节点注入 API Key，浏览器请求中不携带任何凭证
- Style descriptor 由服务端拉取后重写 URL，剥离所有 key 参数再返回前端
- API Key 存储在 AWS Secrets Manager；轮换后需重新部署 CloudFront 地图代理和 ECS task 才会加载新值

**多区域路由**：不同 ALS 区域的地图数据来源不同，且有针对性优化（例如东南亚的 GrabMaps）。本代理根据请求国家路由到对应区域，让用户获得最佳的本地地图/搜索质量。路由由「国家→区域」映射驱动，并可用一个总开关整体开启/关闭。

**弹性伸缩降低成本**：生产环境采用 ECS Fargate + Auto Scaling，根据 CPU 利用率在最小实例数与上限之间调整容量。低流量仍保留高可用所需的最小 task，高峰期自动扩容。

## 功能

- 🔍 地址搜索自动补全（Amazon Location Service Geo Places API）
- 📍 浏览器定位（Geolocation API）
- 🗺️ 可视化地图展示（MapLibre GL + Amazon Location Map Tiles）
- 🎨 地图模式切换（Standard / Monochrome / Hybrid / Satellite）
- 🌏 按国家路由到对应 ALS 区域（搜索 + 地图瓦片）
- 🔤 地图标注语言可选，缺省按国家码决定（见下文「地图标注语言」）
- 👆 点击地图任意位置识别该处地点（逆地理编码，见下文「点击地图识别地点」）

## 多区域路由如何工作

每个请求先解析出一个**目标区域**，然后代理用该区域的 key 调用该区域的 ALS 端点：

```
请求
  ├── 带 countryCode            → 在映射中查区域 → 目标区域
  ├── 带 lat/lng、无国家         → 判定所在国家（COUNTRY_RESOLVER）→ 查映射 → 目标区域
  └── 无输入 / 未匹配 / 出错      → home 区域（回落）
```

- **「国家→区域」映射**（`config/country-region-map.json`）是**唯一事实源**：其顶层 key 即为区域集（每个 key 生成一条 CloudFront 行为、需要一个 API key、启动时校验），其中一个区域在国家列表里用 `"*"` 标记为 **home**。
- **home 区域**是缺省区域：坐标判定不出国家、或国家没有匹配时都回落到它；`COUNTRY_RESOLVER=als` 时它还负责把坐标逆地理编码为国家（见下文「坐标→国家判定」）。通过在该区域的国家列表里放 `"*"` 来指定（如 `"ap-northeast-1": ["*"]`，或 `["*", "JP"]` 表示它同时也服务具体国家）。必须且只能有一个区域被标记。**没有 `HOME_REGION` 环境变量**——由映射文件定义。
- home 区域在路由开启时必须是全球覆盖区域（不能是 GrabMaps 区 `ap-southeast-1` / `ap-southeast-5`），因为全球任何未映射或判定不出国家的坐标都由它应答。
- 路由**关闭**时，所有请求都走 home 区域——与普通单区域代理完全一致。

## 架构

```
浏览器
  ├── 地址搜索 → Express 后端 → ALS Geo Places（目标区域，服务端 key）
  ├── 地图样式 → Express 后端（拉取 descriptor + 重写瓦片 URL 到 CloudFront）
  └── 地图瓦片 → CloudFront /<region>/*（注入该区域 key，不缓存）→ ALS Geo Maps
```

## 地图数据署名

Amazon Location 的数据来自第三方提供方（HERE、GrabMaps、Esri 以及 Overture/OpenStreetMap）。[AWS Service Terms 第 82.10 条](https://aws.amazon.com/service-terms/)要求把这些署名传递给最终用户，不得删除、修改或遮挡。

- **地图上：** 每个 style descriptor 都带有其提供方的署名，内容随区域而不同。MapLibre 把它显示在右下角。演示页面保留这个位置，并把定位按钮放在署名上方，避免遮挡。窄屏时 MapLibre 会把署名收起为 ⓘ 按钮，用户可以展开查看。
- **数据来源链接：** 署名旁边显示指向 AWS [Terms of use and data attribution](https://docs.aws.amazon.com/location/latest/developerguide/data-attribution.html) 页面的链接。这个页面是固定的，所有区域和提供方通用。
- **自建前端：** 如果基于本 API 开发自己的界面，请保持地图署名控件可见且不被遮挡，不要覆盖 style 中的 `attribution` 字段，并向最终用户提供同一个链接，例如放在地图角落或最终用户条款中。`/api/suggest`、`/api/place` 和 `/api/reverse-geocode` 返回的地址和地点文本同样是 Amazon Location 数据，也适用这个链接。

## API 防护与安全说明

**CORS（`/api`）** —— 不设置 `ALLOWED_ORIGINS` 时不发送 CORS 允许头，跨源浏览器 JavaScript 因而无法读取响应；需要跨域时显式配置允许的前端源。CORS 不是身份验证或配额边界：非浏览器客户端可以不发或伪造 `Origin`，且浏览器仍可能发送不受允许的简单请求，只是不把响应暴露给脚本。前端域名较少时显式列出；域名较多（例如数千个独立站）时可设为 `*`，改由[边缘 Origin 白名单](#5-可选边缘-origin-白名单)决定哪些站点能调用。无论哪种，都要配合限流、WAF 和回源防护控制滥用。API 不携带 cookie/凭证，因此这里不涉及 CSRF。

**边缘 Origin 白名单（可选，瓦片 + `/api`）** —— CloudFront Function 在边缘检查浏览器发送的 `Origin`，不在 KeyValueStore 白名单里的请求直接返回 403（响应头 `x-origin-allowlist: denied`），不回源、不调用 ALS、不产生 ALS 费用。与 CORS 的区别：CORS 只决定浏览器能否*读取*响应，请求本身照常回源计费，且只覆盖 `/api`；白名单在边缘*拒绝*请求，并同时覆盖瓦片分发。它能阻止**其他网站**在访客浏览器里盗用地图和接口（浏览器 JS 无法伪造 `Origin`），但**不是身份验证**：脚本、服务端程序可以伪造任意 `Origin`，这部分由 WAF 限流兜底。见[步骤 5](#5-可选边缘-origin-白名单)。

> 在 CloudFront 后面必须转发 `Origin`、`Access-Control-Request-Method` 和 `Access-Control-Request-Headers`；`infra/ecs-fargate.yaml` 已配置。

**限流（`/api`）** —— 基于源 IP 的令牌桶做基础防护（`API_RATE_PER_SEC` 持续速率 + `API_RATE_BURST` 突发），`/health` 豁免以免 ALB 健康检查被限流打挂。这是**下限,不是 WAF 的替代**：它是**每 task 内存态**的,N 个 ECS task 时全局速率最高可达 N × `API_RATE_PER_SEC`。要在 CloudFront 边缘做全局上限,挂上可选的 WAF 规则（[步骤 4](#4-可选用-aws-waf-做边缘限流)）。`TRUST_PROXY=2`（CloudFront→ALB 的跳数）确保限流以真实、不可伪造的客户端 IP 为键,而非 ALB 的 IP。

**CloudFront → ALB 回源防护** —— ALB 虽是 internet-facing,但有两道控制确保只能经过*本*分发访问它:其**安全组**只放行 [CloudFront 托管前缀列表](https://docs.aws.amazon.com/vpc/latest/userguide/working-with-aws-managed-prefix-lists.html);其监听器**在请求缺少本分发注入的 `X-Origin-Verify` 共享密钥头时直接返回 403**（`OriginVerifySecret`）。由于前缀列表覆盖*所有* CloudFront 分发,这个密钥头才是阻止别人把自己的分发指向你 ALB 的 DNS 的关键。（健康检查直连目标,不受影响。）

**CloudFront → ALB 回源流量（明文）** —— 对外 HTTPS 在 CloudFront 终结,CloudFront→ALB 这一跳是 HTTP,但走 **AWS 骨干网**、不经公共互联网。因此残留暴露面是"AWS 自有网络上的明文查询词/坐标",而非凭证(ALS key 和 `X-Origin-Verify` 密钥都不会离开骨干网)。默认保持明文;若要加密:用自有域名给 ALB 配 ACM 证书,并把 CloudFront 回源指向该域名(缺省的 `*.elb.amazonaws.com` 域名无法绑 ACM 证书)。

**安全响应头** —— 每个响应都带有 `X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Content-Security-Policy: frame-ancestors 'none'` 和 `Referrer-Policy: no-referrer`。CSP 只限于 `frame-ancestors`,因为 API 返回的是 JSON;把 API 嵌入自建前端的一方应在其渲染层施加完整的 CSP。

## API 端点

所有端点都是 `GET`，返回 JSON。`/api/*` 应用 CORS 响应策略和每源 IP 令牌桶限流；`/health` 刻意不在 `/api` 下，以便 ALB 健康检查不被限流。

| 端点 | 参数 | 返回 |
|---|---|---|
| `/health` | — | `{"status":"ok"}` |
| `/api/suggest` | `query`(必填) + 路由参数 + `lang` + `limit` | `[{placeId, text, address, position, region}]`。`query` 为空时返回 `[]`（200） |
| `/api/place/:placeId` | `region` + 路由参数 + `lang` | `{label, position, address, tileRegion, country}` |
| `/api/reverse-geocode` | `lat`+`lng`(**必填**), `lang` | `{place, country, tileRegion, language}`，`place` 可为 `null` |
| `/api/tile-region` | `lat`+`lng` | `{tileRegion, country}` |
| `/api/map-style` | `style`, `region` + 路由参数 | MapLibre style JSON（瓦片 URL 已改写、key 已剥除） |
| `/api/map-labels` | 同 `/api/map-style` | `{language, source, layers}` |
| `/api/map-styles` | — | `["Standard","Monochrome",…]`（启动时探测到的） |
| `/api/map-languages` | — | `{languages:[…], default:"en"}` |
| `/api/map-config` | — | `{center:[lng,lat], zoom, region}` |

**共用的路由参数**（决定请求落到哪个 ALS 区域，优先级见「多区域路由如何工作」）：

| 参数 | 说明 |
|---|---|
| `countryCode` | ISO 3166-1 alpha-2。优先级最高，同时作为硬过滤条件。必须是映射文件里服务的国家，否则 400 |
| `lat` / `lng` | 十进制度数，**必须成对出现**。范围 `lat∈[-90,90]`、`lng∈[-180,180]`，否则 400 |

**语言参数：** `lang` 可选，接受 `zh-CN` 这类 BCP 47 标签。`/api/map-style` 与 `/api/map-labels` 会提取主语言 ISO 639-1 代码，并要求它属于配置的 68 种标注语言；`/api/suggest`、`/api/place` 与 `/api/reverse-geocode` 则采用独立的 GeoPlaces 语言契约：保留规范化后的完整标签（`zh-CN` 仍是 `zh-CN`），格式错误的标签返回 400，主语言不在 Amazon Location 任何一份清单里的标签（如 `lang=cn`、`lang=xx`）同样返回 400；路由到 GrabMaps 时会钳制到该提供方公开支持的子集。

**省略 `lang` 时，这三个端点不会退回英文**——它们走与地图标注相同的链路：先看请求的 `countryCode`（或由 `lat`/`lng` 判定出的国家），再看 `DEFAULT_MAP_LANGUAGE`。因此在东京搜索无需客户端指定就会返回日文。两点需要知道：

- 这与直接调用 GeoPlaces 不同（后者默认英文）。想要固定英文的客户端必须显式传 `lang=en`。
- 由 `lat`/`lng` 推导国家按 `COUNTRY_RESOLVER` 进行（见下文「坐标→国家判定」）：默认在本地查边界，设为 `als` 时调用一次 ALS 逆地理编码且不缓存。传 `countryCode` 或显式 `lang` 可以省掉这一步。


几处需要注意的地方：

- **`/api/suggest` 的 `limit` 是上限，不是条数。** 它对应 Suggest API 的 `MaxResults`（1–100 的整数；其它取值在本代理层直接返回 400，不再浪费一次上游调用）。不传时代理请求 5 条，而 Amazon Location 自身的默认值是 20。实际返回可能更少：服务本身可能返回更少，且非 `Place` 类型的建议会被过滤掉。计费按请求次数而非结果条数，所以放大 `limit` 只增加响应体大小，不额外产生费用。
- **`limit` 取大值是为了「多取后处理」，不是为了多显示。** API 允许到 100，是给需要后处理的调用方用的：按类别或距离过滤、去重、重新排序、与自有数据关联，先拿到更大的候选集，再只显示挑出来的那几条。这是服务端或客户端有意设计的处理流水线，而不是把下拉列表拉长。所以本 demo 前端只提供 5/10/20——一个没人会去滚动的自动补全列表，拿 50 条原始建议没有意义。
- **`/api/place` 的 `region` 必须回传。** PlaceId 是**区域作用域**的，GetPlace 必须在产生它的区域执行——所以 `/api/suggest` 的每条结果都带 `region`，客户端要原样传回。不传则退回常规区域解析，可能因区域不匹配而查不到。
- **`tileRegion` ≠ 查询所用区域。** 它是覆盖**结果所在国家**的区域，供客户端切换地图瓦片；跨境结果两者会不同。
- **`/api/map-style` 与 `/api/map-labels` 额外返回两个响应头**：`X-Map-Label-Language` 和 `X-Map-Label-Language-Source`（值为 `explicit` / `country-map` / `config-default` / `fallback`），并通过 `Access-Control-Expose-Headers` 暴露给跨源调用方。
- **`/api/reverse-geocode` 的 `place: null` 是正常结果**（海面或无数据区域），不是错误。两个分支返回相同的键（`country` 为 `null`），客户端无需判断哪些字段存在。

**错误响应**统一为 `{"error":"…"}`：

| 状态码 | 含义 |
|---|---|
| 400 | 请求参数有问题（坐标格式/范围、不支持的 `countryCode`/`region`/地图标注 `lang`/`style`，或 Places 的 BCP 47 `lang` 格式错误**或不受支持**），或上游 ALS 返回了调用方导致的 4xx。响应体为通用文案，细节只记在服务端日志 |
| 429 | 超出每源 IP 限流，带 `Retry-After` 头（秒） |
| 500 | 服务端或上游问题（含 ALS 403 密钥错误、重试后仍被 429 限流、超时或 5xx）。响应体固定为 `{"error":"Internal server error"}`，绝不泄漏区域、key 或上游细节 |

## 前置条件

1. AWS 账号，已开通 Amazon Location Service
2. 为**映射中的每个区域**创建一个 Location Service **API Key**（每个 key 需同时包含 `geo-places` 和 `geo-maps` 权限）。之所以每区域一个 key，是因为 ALS API key 是按区域绑定的。
3. 已安装 `node`（v20+）和已配置凭证的 `aws` CLI。

全文使用两个刻意区分的区域概念：

| 术语 | 含义 |
|---|---|
| **部署区域**（`<deploy-region>`） | 承载基础设施的**单一**区域：Secrets Manager secret、CloudFront 栈、ECS 栈、ECR 仓库都在这里。 |
| **ALS 区域**（`<als-region>`） | 代理要路由到的区域——映射文件里的某个 key，**可以有多个**。 |

home 区域与部署区域相互独立，可相同也可不同（例如：为降低延迟部署在新加坡，但由于新加坡是 GrabMaps 区、不能作逆地理编码引导，于是把 `ap-northeast-1` 用 `"*"` 标记为 home）。

## 环境变量

| 变量 | 说明 | 示例 |
|---|---|---|
| `MULTI_REGION_ROUTING` | 总开关，默认 `false`（单区域：一切走 home 区域）。 | `true` |
| `LOCATION_API_KEYS` | region→API Key 的 JSON（每 key 含 geo-places + geo-maps）。以一个 Secrets Manager secret 提供。 | `{"ap-northeast-1":"v1.public.xxx"}` |
| `MAP_TILE_DOMAIN` | CloudFront 瓦片域名（CloudFront 栈的输出）。 | `d123.cloudfront.net` |
| `ALLOWED_ORIGINS` | `/api` 的 CORS 允许源列表（逗号分隔）。不设置则不发 CORS 允许头；这只控制浏览器脚本能否读取跨源响应，不是身份验证。**前端与 API 不同域时必须设置**；域名较多时可设为 `*`，配合边缘 Origin 白名单（步骤 5）。 | `https://app.example.com` |
| `API_RATE_PER_SEC` | `/api` 每源 IP 的持续速率（令牌桶补充速率）。默认 `10`。 | `20` |
| `API_RATE_BURST` | `/api` 每源 IP 的突发容量（令牌桶大小）。默认 `20`。 | `40` |
| `TRUST_PROXY` | Express `trust proxy` 值——代理跳数，使限流拿到真实、不可伪造的客户端 IP。**默认 `false`**（安全兜底：未设置/为空或无法识别的值都不信任客户端传来的 `X-Forwarded-For`，限流无法被绕过；坏值还会打告警）。在 CloudFront→ALB 之后应设为 `2`（跳数）——ECS 栈默认已传 `TrustProxy=2`。 | `2` |
| `COUNTRY_RESOLVER` | 路由和默认语言所需的「坐标→国家」判定方式：`local`（内置 Natural Earth 边界，不调用 ALS）或 `als`（每次在 home 区域调用一次 ReverseGeocode，不缓存）。默认 `local`。取值非法则**启动即失败**。见「坐标→国家判定」。 | `als` |
| `DEFAULT_MAP_LANGUAGE` | 兜底的地图标注语言（ISO 639-1）。仅在既无显式 `lang`、也无法从国家码推断时使用。默认 `en`。取值非法则**启动即失败**（避免全站悄悄退回英文）。 | `zh` |

> 在用区域**和 home 区域**都**不是**环境变量——它们来自 `config/country-region-map.json`（其 key,以及被 `"*"` 标记的区域）。本地通过 `export` 设置上面这些变量；生产环境通过 CloudFormation 参数传入（见下文）。两种机制相互独立。

## 国家→区域映射文件

`config/country-region-map.json` 采用区域优先结构（`{ 区域: [ISO 国家代码] }`），是区域集与 home 区域的唯一事实源：

```json
{
  "ap-northeast-1": ["*", "JP", "KR"],
  "ap-southeast-1": ["SG", "MY", "TH", "ID", "VN", "PH"],
  "eu-central-1": ["GB", "DE", "FR", "NL", "IE", "ES", "IT"],
  "us-east-1": ["US", "CA", "MX"]
}
```

- 每个顶层 key 都是一个在用区域（生成 CloudFront 行为、需要 key、启动时校验）。
- 必须且只能有一个区域在国家列表里含 `"*"`——它标记 **home 区域**（回落区域；`COUNTRY_RESOLVER=als` 时也是逆地理编码区域）。该区域也可同时服务具体国家（如上），或仅作回落（`"ap-northeast-1": ["*"]`）。
- 未列出的国家分两种情况，取决于请求怎么给出这个国家：**显式传 `countryCode`** 会被拒绝并返回 **400**（`Unsupported countryCode "XX" (not a served country in the mapping)`）——映射表就是「已服务国家」的准入名单，光是合法的 ISO 码还不够；而由 **`lat`/`lng` 判定出的国家**则回落到 home 区域（记日志，不报错）。所以新开一个市场，必须把它加进这个文件。
- 加入某个国家之前，先确认目标区域的地图数据提供方对它的覆盖质量。把一个国家路由到本地数据薄弱的区域，比不列出、让它走 home 区域更糟——所以示例文件故意只列了一部分国家，它是一份需要你逐个核实的起点，而不是照着往下抄的清单。

**真实的** `config/country-region-map.json` 已加入 `.gitignore`（国家清单因部署而异），仓库只跟踪 `config/country-region-map-example.json`。请从示例创建你的真实文件：

```bash
cp config/country-region-map-example.json config/country-region-map.json
```

- **多区域**：按业务修改副本（区域 + 国家），并保持恰好一个区域用 `"*"` 标记为 home。
- **单区域**：只保留一个区域并标记为 home，例如 `{ "us-east-1": ["*"] }`（所有国家都回落到它）。

该文件是运行时必需的：应用启动时读取它，缺失会直接启动失败（错误信息会提示执行上面的 `cp`）。`docker build` 也会把它打包进镜像，因此构建前同样需先准备好。

## 坐标→国家判定（`COUNTRY_RESOLVER`）

请求带 `lat`/`lng` 但没有 `countryCode` 时（例如每次点击地图），需要先判定所在国家，才能决定路由区域和默认语言。`COUNTRY_RESOLVER` 决定判定方式：

| | `local`（默认） | `als` |
|---|---|---|
| 方式 | 用内置的 [Natural Earth](https://www.naturalearthdata.com/) 1:10m 国界（`data/country-boundaries.json.gz`）做点在多边形内判定 | 每次在 home 区域调用一次 `ReverseGeocode` |
| 延迟 | 进程内计算，几十微秒 | 一次 ALS 往返，且发生在请求本身的 ALS 调用之前 |
| ALS 费用 | 无 | 每次多一次 ReverseGeocode |
| 与 ALS 是否一致 | 通常一致；边境线几百米范围内可能不同 | 始终一致（同一份数据） |
| 适用场景 | 更看重延迟和成本、不要求边境处与 ALS 完全一致 | 国家必须与 ALS 返回的一致 |

**两种模式都不缓存 ALS 结果。** [AWS Service Terms 第 82.4(a) 条](https://aws.amazon.com/service-terms/)只允许缓存以 `IntendedUse=Storage` 请求得到的地理编码结果，而第 82.5(a) 条规定 HERE 的日本数据即使设为 Storage 也不能缓存。Natural Earth 属于公有领域，不是 Amazon Location 的数据，所以本地模式可以把它保存在内存里。

`local` 模式的已知局限：

- 国界按 1:10m 概化，距边境几百米以内的点可能被判到邻国。请求仍会成功，只是按邻国路由区域和选择语言。
- 只覆盖陆地。近海的点判定不出国家，回落到 home 区域。
- 没有 ISO 代码的地区同样回落到 home 区域，包括索马里兰、北塞浦路斯、克里米亚、朝韩非军事区和部分礁屿等争议或特殊地区。
- 启动时，若映射里有边界数据无法判定出的国家，应用会打印告警；这类国家只能通过显式 `countryCode` 访问。

按内置数据实测：每个任务加载约 0.1 秒、内存增加约 10 MB；单次判定平均约 17 µs，最慢约 100 µs（加拿大北极海岸）。

### 更新国家边界数据

Natural Earth 很少发布新版本（当前锁定 `v5.1.2`），国界本身也很少变化，所以这是偶尔手工执行的任务，不需要定时更新：

1. 到 [Natural Earth Releases](https://github.com/nvkelso/natural-earth-vector/releases) 查看是否有新版本。
2. 在 `scripts/build-country-boundaries.js` 中同时更新 `SOURCE.version`、`SOURCE.url` 和 `SOURCE.sha256`。校验和不匹配时构建会直接拒绝。
3. 运行 `npm run build:boundaries`。网络较慢时可以先自行下载 GeoJSON，再传入路径：`node scripts/build-country-boundaries.js <file.geojson>`。脚本会打印新增和删除的国家代码。
4. 运行 `npm test`。测试会检查一组参考坐标（包括 Natural Earth 存储方式特殊的法国、挪威等代码），并确认示例映射中的每个国家都能被判定出来。之后提交重新生成的文件，并发布新镜像。

## 点击地图识别地点

在地图上缩放、平移到任意位置后点击，即可获得该处的地点信息（逆地理编码）。前端把点击坐标发给 `GET /api/reverse-geocode?lat=&lng=&lang=`，返回：

```json
{ "place": { "label": "東京駅", "address": { "Label": "…", "Locality": "千代田区" },
             "position": [139.7671, 35.6812], "placeType": "PointAddress", "distanceMeters": 12.5 },
  "country": "JP", "tileRegion": "ap-northeast-1", "language": "ja" }
```

点击同样会跟随国家上下文：勾选「跟随所选结果的国家上下文」时会回填国家框，并按需切换瓦片区域（保持当前视野不动）和标注语言。

> **GrabMaps 区域的语言子集。** AWS 公开说明 `ap-southeast-1` / `ap-southeast-5` 的 GeoPlaces 支持 `en, id, km, lo, ms, my, pt, th, tl, vi, zh`。因此标注语言为日文时请求新加坡，代码会先把语言钳到该子集（`clampPlacesLanguage`）。钳制时优先用 `DEFAULT_MAP_LANGUAGE`（前提是它本身也在该区域的公开子集中），都不行才回落 `en`。注意这个集合和地图标注的 68 种语言互不包含——它含 `lo`/`tl`，而标注语言集不含。参见 [GeoPlaces `Language` 参考](https://docs.aws.amazon.com/cli/latest/reference/geo-places/reverse-geocode.html)。
>
> 响应里的 `language` 字段回报实际使用的语言，且当它与用户所选语言不同时，演示页面会在信息面板里标出来——这样「日文标注下出现英文地址」读起来是有意的降级，而不是 bug。

> **`IntendedUse` 保持默认的 `SingleUse`，结果一律不缓存。** 每次逆地理编码的结果只用于发起它的那个请求。按 AWS Service Terms 第 82.4(a) 条，存储或缓存地理编码结果必须设为 `IntendedUse=Storage`，且计费更高；HERE 的日本数据则完全不允许（第 82.5(a) 条）。这必须是一个明确的决定，不能是默认行为。

## 地图标注语言

Amazon Location 的**动态（矢量瓦片）地图没有服务端语言参数**——`GetStyleDescriptor` 只接受 `ColorScheme` / `PoliticalView` / `Terrain` 等；带 `Language` 参数的只有栅格的 `GetStaticMap`。因此本代理按 AWS 文档的做法，在 style descriptor 里把 symbol 图层的 `text-field` 改写为优先取瓦片的 `name:<语言>` 属性（[首选语言指南](https://docs.aws.amazon.com/location/latest/developerguide/how-to-set-preferred-language-map.html)）：

```
["coalesce", ["get","name:zh"], ["get","name:en"], ["get","name"]]
```

`config/map-languages.js` 的 68 个代码抄录自 [`GetStaticMap Language` 的公开取值](https://docs.aws.amazon.com/cli/latest/reference/geo-maps/get-static-map.html)，并保守地复用于矢量瓦片的 `name:<lang>` 属性。AWS 并未公开保证栅格 API 枚举与矢量瓦片属性集合今后始终完全一致。

保留 `name:en` 与 `name` 作为兜底，所以缺少该语言译名的要素仍有标注。改写只发生在 `/api/map-style` 的响应里，**瓦片 URL 不变**，因此 CloudFront 缓存与瓦片代理都不受影响（瓦片本身已内含各语言的 name 字段）。

语言的决定顺序：

1. `GET /api/map-style?lang=<ISO 639-1>` —— 显式指定，优先级最高。接受完整 BCP 47 标签（`zh-CN` → `zh`）。**不支持的取值返回 400**（例如 `lang=cn`，中文的 ISO 639-1 是 `zh`），而不是悄悄退回英文。
2. **按国家码**（缺省行为）：由请求里的 `countryCode`，或由 `lat`/`lng` 判定出的国家，查 `config/map-languages.js` 的 `COUNTRY_LANGUAGE` 表得到。判定结果复用路由已经算出的国家，不会多判定一次。
3. `DEFAULT_MAP_LANGUAGE`（默认 `en`）。

注意 `?region` 只决定**瓦片来自哪个区域**，不影响语言——一个区域覆盖多个国家，两件事是独立的决策。

响应头 `X-Map-Label-Language` 与 `X-Map-Label-Language-Source` 会回报实际生效的语言及其来源（`explicit` / `country-map` / `config-default` / `fallback`），前端在「自动」模式下据此显示当前语言。`GET /api/map-languages` 返回可选语言列表与默认值，供前端渲染下拉框，避免在前端另存一份会过期的清单。

按国家的默认语言在 `config/map-languages.js` 里维护。若某国的主要语言不在 ALS 支持的 68 种之列（如僧伽罗语 LK、尼泊尔语 NP、乌尔都语 PK、斯瓦希里语 KE/TZ、蒙古语 MN），表里退回该国通用的行政语言（通常是 `en`）——用不支持的代码只会得到没有译名的标注。

Satellite 样式没有标注图层，ALS 文档也说明它不支持语言，此时改写为空操作。

> **CJK 标注依赖本地字形栅格化。** 实测线上服务，ALS 的 glyph 端点对 CJK 汉字、假名、谚文区间返回**零个字形**，而其它文字都正常提供（拉丁、西里尔、阿拉伯、天城体、泰文、希腊、希伯来、格鲁吉亚、高棉、缅甸以及各印度系文字均有内容）。MapLibre **默认**就会用本地字体栅格化这些区间——`localIdeographFontFamily` 的默认值是 `'sans-serif'`——所以前端那一行只是指定更合适的平台字体。把该选项设为 `false` 会关闭本地栅格化，导致所有 CJK 标注消失，只剩数字路牌。

### 只改语言时的轻量路径

在一个区域内换国家（`eu-central-1` 有 67 个国家、38 种语言）只需要换语言，不需要换瓦片。为此重新拉取整份 descriptor 代价过高：约 136 KB，且 `map.setStyle()` 会重建整个样式——重新请求 glyph 与 sprite、抹掉客户端自行添加的图层、还要用回调把视图恢复回去。

`GET /api/map-labels` 只返回改写后的标注表达式，按图层 id 索引：

```json
{ "language": "fr", "source": "country-map",
  "layers": { "place_label": ["coalesce",["get","name:fr"],["get","name:en"],["get","name"]], "...": [] } }
```

约 3 KB（比完整 descriptor 小 45 倍），前端用 `map.setLayoutProperty(id, "text-field", expr)` 原地赋值。查询参数与 `/api/map-style` 完全一致，且服务端复用同一个 `applyPreferredLanguage`，因此结果与完整重载逐字节相同——语言决策和表达式改写都不下移到前端，前端只做赋值。

区域切换和地图样式切换仍走 `/api/map-style`：它们本来就需要新的 descriptor，而那个请求已经带上了正确的语言。

注意这条路径省的是浏览器流量和样式重建，**不省上游那次 ALS `GetStyleDescriptor` 调用**。

## 部署

以下步骤**单区域与多区域通用**。有差异处用 **单区域** / **多区域** 提示标出。全程 `<deploy-region>` 是你唯一的基础设施区域，`<als-region>` 是映射里的某个区域。

### 0. 创建映射文件

```bash
cp config/country-region-map-example.json config/country-region-map.json
# 然后按你的区域/国家编辑 config/country-region-map.json
```

- **单区域**：精简为一个区域并标记为 home，例如 `{ "us-east-1": ["*"] }`。
- **多区域**：列出每个区域及其国家；恰好一个区域用 `"*"` 标记为 home。

### 1. 创建各区域 API Key 并存入 Secrets Manager

ALS API key 按区域绑定，因此映射里每个区域各需一个 key。辅助脚本会从映射文件推导区域集、在每个区域创建 key、拼出 `LOCATION_API_KEYS` JSON，并（在 `--write-secret` 时）写入 Secrets Manager：

```bash
scripts/create-api-keys.sh \
  --mapping-file config/country-region-map.json \
  --secret-name location-proxy/api-keys \
  --deploy-region <deploy-region> \
  --write-secret
```

不加 `--write-secret` 时，脚本只把 JSON 打印到 stdout 供你先行审阅。它会为每个区域创建一个名为 `ProxyApiKey-<als-region>` 的 key。单/多区域通用（单区域即只有一个区域 → 一个 key）。

<details>
<summary>想手动执行？</summary>

对映射里的每个 `<als-region>` 各执行一次，然后自行把各 key 合并成一个 JSON secret：

```bash
aws location create-key \
  --key-name ProxyApiKey-<als-region> \
  --restrictions '{
    "AllowActions":["geo-places:*","geo-maps:*"],
    "AllowResources":[
      "arn:aws:geo-maps:<als-region>::provider/*",
      "arn:aws:geo-places:<als-region>::provider/*"
    ]}' \
  --expire-time "2028-08-08T08:08:08Z" \
  --region <als-region>

aws secretsmanager create-secret \
  --name location-proxy/api-keys \
  --secret-string '{"<als-region-1>":"v1.public.xxx","<als-region-2>":"v1.public.yyy"}' \
  --region <deploy-region>
```
</details>

### 2. 生成并部署 CloudFront 地图瓦片代理

CloudFront 模板 `infra/cloudfront-map-proxy.yaml` 由映射文件生成（每个区域生成一个 origin、一条 `/<region>/*` 行为，以及一个在边缘注入该区域 key 并剥掉区域路径前缀的 CloudFront Function）：

```bash
node scripts/generate-cloudfront-template.js
```

**该代理不缓存地图数据。** 所有行为都使用托管的 `CachingDisabled` 策略，每个瓦片、字体和 sprite 请求都会转发到 Amazon Location。[AWS Service Terms 第 82.4(a) 条](https://aws.amazon.com/service-terms/)不允许缓存地图瓦片（不像地理编码结果那样有 `IntendedUse=Storage` 例外）。这里的 CloudFront 只负责让 API Key 不出现在客户端。该策略同时关闭了 CloudFront 边缘压缩，而 CloudFront 不允许在回源请求策略里转发 `Accept-Encoding`，因此瓦片响应不经压缩。每次看地图产生的请求都按 Maps 请求计费。浏览器在一次会话内的瓦片内存缓存属于正常渲染，不受影响。

模板里的 OriginRequestPolicy 名称是账号级全局唯一的（CloudFront 是全局服务），因此生成器会自动追加一个短随机后缀，避免跨 stack、跨区域或重复部署时出现 `AlreadyExists` 冲突。可用 `POLICY_NAME_SUFFIX` 固定它（如需可复现的输出）：`POLICY_NAME_SUFFIX=v1 node scripts/generate-cloudfront-template.js`。为已有栈重新生成模板时，请沿用部署时的后缀（它在策略名里，如 `…-ForwardApiKey-v1`），这样策略会原地更新，而不是被替换。

> **升级原先旧版本的栈：** 重新生成模板并按下文重新部署。CloudFormation 会把所有行为切换到 `CachingDisabled`；如需立即清除，对这个分发执行一次 `/*` 失效即可。

生成的模板会通过 `{{resolve:secretsmanager:location-proxy/api-keys:SecretString:<region>}}` 直接读取 JSON secret，无需再传参。在部署区域部署：

```bash
aws cloudformation deploy \
  --template-file infra/cloudfront-map-proxy.yaml \
  --stack-name location-map-proxy \
  --region <deploy-region>
```

模板还有两个可选参数，默认为空（不启用），可在之后单独开启：`WebACLArn`（瓦片分发的边缘 WAF 限流，见[步骤 4](#4-可选用-aws-waf-做边缘限流)）和 `OriginAllowlistKvsArn`（边缘 Origin 白名单，见[步骤 5](#5-可选边缘-origin-白名单)）。

获取 CloudFront 域名（即你的 `MAP_TILE_DOMAIN`）：

```bash
aws cloudformation describe-stacks \
  --stack-name location-map-proxy \
  --query 'Stacks[0].Outputs[?OutputKey==`CloudFrontDomain`].OutputValue' \
  --output text \
  --region <deploy-region>
```

### 3. 运行应用

#### 本地运行

```bash
npm install
# （映射文件已在步骤 0 创建；被 "*" 标记的区域即为 home 区域）

export MULTI_REGION_ROUTING=true   # 单区域：false
export LOCATION_API_KEYS='{"ap-northeast-1":"v1.public.xxx","eu-central-1":"v1.public.yyy"}'
export MAP_TILE_DOMAIN=d1234567890.cloudfront.net   # 步骤 2 获取

npm start
```

> `LOCATION_API_KEYS` 必须为**映射文件里的每个区域**都包含一个条目（上面示例是两个区域——请与你的映射保持一致）。缺少某区域的 key 会导致启动校验失败。步骤 1 的 `create-api-keys.sh` 脚本会帮你拼好这段 JSON。

打开 http://localhost:3000

- **单区域**：设 `MULTI_REGION_ROUTING=false`，映射和 `LOCATION_API_KEYS` 里都只放一个区域。

#### 生产部署（CloudFront + ALB + ECS Fargate）

高可用架构：CloudFront 边缘加速 + ALB + 多 AZ ECS Fargate + Auto Scaling。配置通过 CloudFormation 参数传入（不是 `export`）。

```
浏览器
  ├── 静态资源 → CloudFront（边缘缓存）→ ALB → ECS Fargate
  ├── API 请求 → CloudFront（AWS 骨干网）→ ALB → ECS Fargate → Amazon Location Service
  └── 地图瓦片 → CloudFront（注入 API Key，不缓存）→ Amazon Location Service
```

**a. 创建 ECR 仓库并推送镜像**（在部署区域）：

```bash
aws ecr create-repository --repository-name location-proxy --region <deploy-region>

# 登录 ECR
aws ecr get-login-password --region <deploy-region> | \
  docker login --username AWS --password-stdin <ACCOUNT_ID>.dkr.ecr.<deploy-region>.amazonaws.com

# 构建并推送（config/country-region-map.json 必须存在——它会被打包进镜像）
docker build --platform linux/arm64 -t location-proxy .
docker tag location-proxy:latest <ACCOUNT_ID>.dkr.ecr.<deploy-region>.amazonaws.com/location-proxy:latest
docker push <ACCOUNT_ID>.dkr.ecr.<deploy-region>.amazonaws.com/location-proxy:latest
```

**b. 部署 ECS Fargate 栈**（在部署区域）。区域集与 home 区域都来自镜像里打包的映射文件。首次部署需提供路由开关、API key secret、地图瓦片域名、镜像和回源校验密钥；`DefaultMapLanguage` 可选，默认 `en`。先为首次部署生成一个强随机的 `OriginVerifySecret`（它让 ALB 拒绝任何不是经由本 CloudFront 分发而来的请求）：

```bash
ORIGIN_VERIFY_SECRET=$(openssl rand -hex 32)

aws cloudformation deploy \
  --template-file infra/ecs-fargate.yaml \
  --stack-name location-proxy-ecs \
  --capabilities CAPABILITY_IAM \
  --region <deploy-region> \
  --parameter-overrides \
    LocationApiKeysSecretArn=arn:aws:secretsmanager:<deploy-region>:<ACCOUNT_ID>:secret:location-proxy/api-keys-XXXXXX \
    MultiRegionRouting=true \
    MapTileDomain=d1234567890.cloudfront.net \
    ImageUri=<ACCOUNT_ID>.dkr.ecr.<deploy-region>.amazonaws.com/location-proxy:latest \
    DefaultMapLanguage=en \
    OriginVerifySecret=$ORIGIN_VERIFY_SECRET
    # 前端与 API 不同域时必须设置 AllowedOrigins（取消下一行注释，并在上一行末尾补上 " \"）。
    # 逗号分隔列出前端源；域名较多时可填 '*'（须加引号），配合步骤 5 的边缘 Origin 白名单控制哪些站点能调用：
    # AllowedOrigins='https://shop-a.example.com,https://shop-b.example.com'
```

- **单区域**：设 `MultiRegionRouting=false`（home 区域即你在映射里用 `"*"` 标记的那个）。
- **`DefaultMapLanguage`**：对应 `DEFAULT_MAP_LANGUAGE`，默认 `en`，所以可省略；上面的命令显式写出 `en` 以说明默认使用英文。它仅在请求既无显式语言、也无可推断国家时使用。可改成 `zh` 等受支持的两字母语言代码；取值非法会导致任务启动失败。
- **`CountryResolver`**（可选）：对应 `COUNTRY_RESOLVER`，取值 `local`（默认）或 `als`，取舍见「坐标→国家判定」。原来的 `ReverseGeoCacheMax` 参数已删除；如果现有部署命令传了它，请从 `--parameter-overrides` 中去掉，否则 CloudFormation 会拒绝更新。
- **`OriginVerifySecret`**（首次部署必填，至少 16 字符）：CloudFront 注入为 `X-Origin-Verify` 的共享密钥；缺少它的请求 ALB 一律返回 403。**更新现有栈时无需找回这个 `NoEcho` 参数的明文，也不要重新生成：从 `--parameter-overrides` 中省略 `OriginVerifySecret` 即可沿用栈中的现有值。**只有明确轮换时才传入新值。
- **可选防护参数**（均有合理默认，按需覆盖）：`AllowedOrigins=https://app.example.com`（允许该前端读取 `/api` 的跨源响应；前端与 API 不同域时必须设置，域名较多时可填 `'*'`）、`ApiRatePerSec=10` / `ApiRateBurst=20`（`/api` 每源 IP 限流）、`TrustProxy=2`（CloudFront→ALB 跳数，用于取真实客户端 IP；默认已是 `2`）、`WebACLArn=...`（挂载边缘 WAF——见步骤 4）、`OriginAllowlistKvsArn=...`（`/api/*` 的边缘 Origin 白名单——见步骤 5）。详见[API 防护与安全说明](#api-防护与安全说明)。
- **`EcrRepositoryName`**（默认 `location-proxy`，与步骤 **a** 中创建的仓库一致）：将任务执行角色的 `ecr:BatchGetImage` / `GetDownloadUrlForLayer` / `BatchCheckLayerAvailability` 权限限定到这一个仓库，而不是账户内所有仓库。仅当你的 ECR 仓库使用了不同名称时才需要覆盖此参数——必须与 `ImageUri` 中的仓库路径一致，且在同一账户和区域内。

> **以后仅更新代码/映射时**：如果重新 build 并推送到同一个镜像 tag（`:latest`），模板和参数都没有变化，`cloudformation deploy` 会提示 *"No changes to deploy"*，此时需要：
> - 执行 `aws ecs update-service --cluster <cluster> --service <service> --force-new-deployment --region <deploy-region>`。

**c. 获取访问地址**：

```bash
aws cloudformation describe-stacks \
  --stack-name location-proxy-ecs \
  --query 'Stacks[0].Outputs[?OutputKey==`ServiceUrl`].OutputValue' \
  --output text \
  --region <deploy-region>
```

> **页面缓存（仅在更新部署后仍看到旧页面时处理）**：CloudFront 配置部署本身不承诺清除所有已有对象缓存，因此若某个边缘节点仍返回旧的 `public/index.html`，或业务要求立即保证页面刷新，请按需失效 ECS 栈创建的**应用 CloudFront**（不是步骤 2 的地图瓦片代理）：
>
> ```bash
> DIST_ID=$(aws cloudformation describe-stacks \
>   --stack-name location-proxy-ecs \
>   --query 'Stacks[0].Outputs[?OutputKey==`CloudFrontDistributionId`].OutputValue' \
>   --output text \
>   --region <deploy-region>)
>
> aws cloudfront create-invalidation \
>   --distribution-id "$DIST_ID" \
>   --paths "/" "/index.html"
> ```
>
> `/api/*` 使用禁用缓存策略，不需要失效 API 缓存。

### 4. 可选：用 AWS WAF 做边缘限流

WAF 速率规则在 CloudFront 边缘按客户端 IP 限流，被拦的请求不回源、不调用 ALS。它是每 task 应用内限流之上的全局兜底；瓦片分发没有应用内限流，只能靠它。跳过此步则 `/api` 仅有应用内限流，瓦片不限流。

`CLOUDFRONT` 作用域的 WebACL **只能**在 **us-east-1** 创建,因此无论你的部署区域是哪里,它都单独放在一个小栈（`infra/waf-webacl.yaml`）里。**为两个分发各部署一份**：一次浏览地图产生的瓦片请求远多于 API 调用，两者需要不同的阈值。

```bash
# 应用 / API 分发
aws cloudformation deploy \
  --template-file infra/waf-webacl.yaml \
  --stack-name location-proxy-waf \
  --parameter-overrides WafRateLimit=2000 \
  --region us-east-1

# 地图瓦片分发（阈值更高，按实际流量调整）
aws cloudformation deploy \
  --template-file infra/waf-webacl.yaml \
  --stack-name location-proxy-tiles-waf \
  --parameter-overrides WafRateLimit=10000 \
  --region us-east-1
```

取得两个 WebACL ARN：

```bash
for s in location-proxy-waf location-proxy-tiles-waf; do
  aws cloudformation describe-stacks --stack-name $s \
    --query 'Stacks[0].Outputs[?OutputKey==`WebACLArn`].OutputValue' \
    --output text --region us-east-1
done
```

分别挂到两个分发上（CloudFront 是全局服务，us-east-1 的 WebACL 能挂到任何区域栈创建的分发；`cloudformation deploy` 对未传入的参数沿用栈中现有值）：

```bash
# API 分发：在 ECS 栈上加 WebACLArn
aws cloudformation deploy \
  --template-file infra/ecs-fargate.yaml \
  --stack-name location-proxy-ecs \
  --capabilities CAPABILITY_IAM \
  --region <deploy-region> \
  --parameter-overrides WebACLArn=<location-proxy-waf 的 ARN>

# 瓦片分发：在瓦片栈上加 WebACLArn
aws cloudformation deploy \
  --template-file infra/cloudfront-map-proxy.yaml \
  --stack-name location-map-proxy \
  --region <deploy-region> \
  --parameter-overrides WebACLArn=<location-proxy-tiles-waf 的 ARN>
```

> - `WafRateLimit` 是每个 IP 每滚动 5 分钟窗口的请求数（默认 `2000`，最小 `100`）。移动网络和企业出口常有大量用户共用一个 IP（运营商级 NAT），瓦片阈值宜宽松，先从 `10000` 起步，再按 CloudWatch 指标 `<stack>-ratelimit` 调整。
> - **可选：按站点（`Origin`）限流** —— 设 `WafOriginRateLimit=<n>`（默认 `0` 即不启用，启用时至少 `10`）会再加一条规则：每个 `Origin` 每 5 分钟最多 `n` 个请求，**统计的是该站点所有访客的总和**。它限制的是"单个站点（包括被冒用的已授权 `Origin`）最多能消耗多少"，阈值必须高于你最繁忙站点的正常峰值。不带 `Origin` 的请求不计入此规则。**注意它可以被人为触发**：`Origin` 由客户端决定，攻击者从足够多的 IP（每个都低于按 IP 限流的阈值）发送某个站点的 `Origin`，就能把该站点推过上限；动作为 Block 时，这个站点的真实用户会在该 5 分钟窗口内全部拿到 403。因此规则动作由 `WafOriginRateAction` 控制，默认 `Count`（只在 CloudWatch 指标 `<栈名>-ratelimit-origin` 和采样请求中记录，不拦截）。建议先用 `Count` 观察各站点的实际请求量来确定阈值；只有确认某站点的额度正被滥用、并接受上述误伤风险时，再设 `WafOriginRateAction=Block`。
> - 重新生成瓦片模板时请沿用原来的 `POLICY_NAME_SUFFIX`（见步骤 2）。

### 5. 可选：边缘 Origin 白名单

只允许你登记过的前端站点在浏览器里调用 `/api` 和加载瓦片。其他网站的请求在 CloudFront 边缘直接返回 403，不回源、不调用 ALS、不计费；独立站侧无需任何改造。原理与局限见[API 防护与安全说明](#api-防护与安全说明)：**它不能阻止伪造 `Origin` 的脚本**，务必同时启用步骤 4 的 WAF 限流。

**a. 创建白名单存储**（CloudFront KeyValueStore，单独成栈；删除栈时保留数据）：

```bash
aws cloudformation deploy \
  --template-file infra/origin-allowlist.yaml \
  --stack-name location-proxy-origin-allowlist \
  --region <deploy-region>

aws cloudformation describe-stacks \
  --stack-name location-proxy-origin-allowlist \
  --query 'Stacks[0].Outputs[?OutputKey==`KvsArn`].OutputValue' \
  --output text --region <deploy-region>
```

**b. 写入允许的站点**。从示例文件复制一份再编辑（`config/origins.txt` 已在 `.gitignore` 中，不会被提交）：

```bash
cp config/origins-example.txt config/origins.txt
```

每行一个 origin，格式为 `scheme://host[:port]`，不带路径和结尾斜杠，`#` 之后为注释。只做精确匹配、不支持通配符，所以 www 与裸域名要分别列出；国际化域名写 punycode（`xn--…`）。如果使用自带演示页（步骤 3 的 `ServiceUrl`），它跨域加载瓦片，必须把它取消注释并列入。

用同步脚本写入（需要 AWS CLI v2；**文件即唯一事实源**，存储中有而文件中没有的站点会被删除；脚本默认只预览）：

```bash
node scripts/sync-origin-allowlist.js --kvs-arn <KvsArn> --file config/origins.txt          # 预览增删
node scripts/sync-origin-allowlist.js --kvs-arn <KvsArn> --file config/origins.txt --apply  # 写入
```

脚本会把每行规范化成浏览器实际发送的格式（小写、去掉默认端口），格式错误的行会报出行号并中止；文件为空时拒绝执行（空白名单会拒绝所有请求）。每次 API 调用最多写 50 个 key，数千个站点会自动分批。之后增删站点只需改文件再运行一次，几秒内在边缘生效，无需重新部署。

**c. 挂到两个分发上**。**务必在 b 完成后再做**——函数是 fail closed 的，白名单为空或缺了某个站点，该站点会立即被拒绝：

```bash
# 瓦片分发
aws cloudformation deploy \
  --template-file infra/cloudfront-map-proxy.yaml \
  --stack-name location-map-proxy \
  --region <deploy-region> \
  --parameter-overrides OriginAllowlistKvsArn=<KvsArn>

# API 分发（/api/*）；有边缘白名单把关后，CORS 可放开为 '*'
aws cloudformation deploy \
  --template-file infra/ecs-fargate.yaml \
  --stack-name location-proxy-ecs \
  --capabilities CAPABILITY_IAM \
  --region <deploy-region> \
  --parameter-overrides OriginAllowlistKvsArn=<KvsArn> AllowedOrigins='*'
```

**d. 验证**：未登记的 `Origin` 应得到带 `x-origin-allowlist: denied` 头的 403，已登记的应正常返回：

```bash
curl -s -o /dev/null -w '%{http_code}\n' -H 'Origin: https://not-listed.example' https://<ServiceUrl 域名>/api/map-styles    # 403
curl -s -o /dev/null -w '%{http_code}\n' -H 'Origin: https://shop-a.example.com' https://<ServiceUrl 域名>/api/map-styles  # 200
curl -s -D - -o /dev/null -H 'Origin: https://not-listed.example' https://<MAP_TILE_DOMAIN>/<home-region>/ | grep -i x-origin-allowlist
```

> - **判定规则**：瓦片请求必须带已登记的 `Origin`（瓦片总是跨域加载，浏览器一定会带）。`/api/*` 请求带 `Origin` 时同样必须已登记；不带 `Origin` 时仅放行 `Sec-Fetch-Site: same-origin` 的请求，即同一分发上的自带演示页（浏览器同源 GET 不发 `Origin`），其他一律拒绝。KeyValueStore 读取失败时同样拒绝。
> - **服务端调用 `/api`**（如你自己的后端直接调用）也会被拒绝，除非它带上一个已登记的 `Origin` 头。
> - **关闭**：把两个栈的 `OriginAllowlistKvsArn` 重新部署为空值（`OriginAllowlistKvsArn=`），白名单数据仍保留在 KeyValueStore 里。
> - **费用**：CloudFront Functions 每百万次调用 $0.10（瓦片分发本来就在运行函数，`/api/*` 新增一次），KeyValueStore 每百万次读取 $0.03，见 [CloudFront 定价](https://aws.amazon.com/cloudfront/pricing/)。

## 更新国家→区域映射

编辑 `config/country-region-map.json`，然后重建并推送镜像。用 `aws ecs update-service --force-new-deployment` 触发滚动更新（或用不可变镜像 tag——见步骤 b 下的说明；tag 不变时单跑 `cloudformation deploy` 不会生效）。模板会维持至少两个健康 task 并执行滚动更新，但下游超时、容量不足或平台故障仍可能影响可用性。如果新增了**新区域**，需先创建其 key 并更新 secret（重跑步骤 1），并重新生成 + 部署 CloudFront 栈（步骤 2）。映射配错会导致启动校验失败，新任务无法通过健康检查，旧版本继续服务。

## 测试

```bash
npm test
```

## 安全

更多信息请参阅 [CONTRIBUTING](CONTRIBUTING.md#security-issue-notifications)。

## 许可

本项目基于 MIT-0 许可证授权。详见 LICENSE 文件。

`data/country-boundaries.json.gz` 由 [Natural Earth](https://www.naturalearthdata.com/) 数据生成（公有领域）。

---

⭐ 如果这个项目对你有帮助，欢迎[给仓库点个 star](https://github.com/aws-samples/sample-api-proxy-for-multi-region-location-service) —— 这能帮助更多人发现它。
