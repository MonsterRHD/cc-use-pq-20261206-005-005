# 冷链证据网关

设备经过多个接力站时，记录可能在断线后成批补发。网关核验设备签名与区段授权，收齐封签承诺的采样，记录站点见证，并按温湿度和监测间隔判断一张运单能否交接。始发站签发单次放行凭据，目的站核销。区段争议、凭据和核销结果可按运单查询。

同一趟跨境运输可能由两套监管规程分别管辖：始发站与目的站信任同一批签名采样，但对持续超限时长、允许缺测窗口和适用种类/区段各有规定。网关在同一证据上按各站实际启用的规程版本分别核实，原样保留历史见证及其明确覆盖的要求，把上游已合规的可核实结果与下游入库核销结论分开；任何一站都不能把局部合规当作整趟放行。

## 运行

使用 Node.js 22.23.4 和 npm 10.9.9。运行时依赖 Node 自带的 HTTP、密码学和 SQLite 模块。

```sh
npm test
npm run build
npm run acceptance
npm run acceptance:regimes
npm start -- --config ./registry.json --database ./ledger.sqlite --port 8080
```

`npm run acceptance` 在环回地址启动服务，临时生成合成运单、站点登录凭据和设备签名密钥，结束后清理数据库，覆盖单规程基线流程。`npm run acceptance:regimes` 用两套规程演示同一批证据下始发站合规、目的站按更严时限拒绝核销并列出缺项，以及双规程都满足时的完整交接。日常部署应为服务配置受控的本地 SQLite 目录及限权的文件访问。服务监听 `127.0.0.1`，对外接入时由部署方提供 TLS 终止、连接限额和来源网络控制。服务依赖各站为设备与网关维持可靠时钟，凭据签发和到期使用网关时钟。

## 登记配置

注册表是 UTF-8 JSON，顶层字段为 `version`（当前为 1）、`futureSkewMs`、`maxPermitTtlMs`、`sites`、`devices`、`operators`、`shipments`，以及可选的 `regimes`（规程目录；缺省或为空时网关只运行下表的单策略基线）。所有时间都是 UTC Unix 毫秒。标识符由 1 到 64 个 ASCII 字母、数字、短横线或下划线组成，首字符须是字母或数字。可运行的配置生成示例见 `samples/route.js`（基线）与 `samples/regime-route.js`（双规程）。

| 项目 | 字段和含义 |
| --- | --- |
| 站点 | `sites` 每项是一个站点标识符 |
| 设备 | `id` 和 `publicKey`，公钥是无填充 base64url 的 Ed25519 DER SPKI |
| 操作员 | `id`、`site`、`tokenHash`、`capabilities`。`tokenHash` 是 Bearer 凭据原文的十六进制 SHA-256，使用私下分发的高熵凭据。能力为 `witness`、`issue`、`redeem`、`inspect`、`regime` 之一或多个；`regime` 允许该站操作员为本运单启用/确认规程版本 |
| 运单 | `id`、`policy`、`legs`，以及可选的 `category`（货物种类标识符，缺省为 `general`）。每段包含 `id`、`deviceId`、`from`、`to`、`startsAt`、`endsAt`，依运输顺序首尾相接 |
| 温控策略 | `minTemperatureMilliC`、`maxTemperatureMilliC`、`minHumidityMilliPct`、`maxHumidityMilliPct`、`maxGapMs`。温度用千分之一摄氏度，湿度用千分之一百分点 |
| 规程 | `regimes` 每项是一个版本化规程：`id`、`standard`（标准编号，可含 `/ : . - _` 与空格）、`version`、`name`，与温控策略同形的五个限值，外加 `maxExcursionMs`（连续超限允许时长，0 表示任一样点越限即异常）、`categories`（适用货物种类，空数组表示不限）、`segments`（适用区段标识符，空数组表示全部区段）、`witnessRequirements`（该规程要求现场见证明确覆盖的事项代码，空数组表示不额外要求） |

规程要求代码取自 `seal_integrity`（封签与现场封检）、`sampling_completeness`（采样连续完整）、`capture_order`（时刻非递减）、`temperature_band`、`humidity_band`、`gap_window`（缺测窗口）、`excursion_duration`（持续超限时长）、`regime_version`（确认规程版本）。

设备身份绑定公钥。每段到达站须配置 `witness`，始发站须配置 `issue`，最终到达站须配置 `redeem`。运输站点中具有 `inspect` 的操作员可读运单证据与各站规程核实报告；具有 `regime` 的操作员只能在其所属且在运单路线上的站点办理规程启用。运行账本绑定注册表的内容，重开时允许字段和无序清单重排；增加 `regimes` 或运单 `category` 会改变注册表指纹，旧账本需使用同一份配置。SQLite 数据库及设备私钥应由各自的服务账户保管。

## 设备消息

设备提交包含 `statement` 和 `signature` 的对象。签名文本以 `coldchain-gateway:signed-envelope:v1` 加一个换行开头，后续为以下字段顺序的紧凑 JSON：

```
protocol, shipmentId, legId, deviceId, kind, capturedAt, payload
```

`protocol` 为 `coldchain.evidence.v1`。采样的 `kind` 为 `sample`，`payload` 字段顺序为 `seq`、`temperatureMilliC`、`humidityMilliPct`。序号从零开始，最大为 4095，采样时刻允许落在区段端点。封签的 `kind` 为 `seal`，`payload` 字段顺序为 `sampleCount`、`manifest`。封签时刻不得早于区段结束，所声明的 1 到 4096 条采样覆盖从序号零开始的连续区间。

签名在完整 UTF-8 文本上使用 Ed25519，`signature` 是无填充 base64url。消息摘要是同一文本的十六进制 SHA-256。清单摘要取以下文本的 SHA-256：`coldchain-gateway:leg-manifest:v1`、换行、按序号排好的各条采样消息摘要，每条摘要后有一个换行。请求外层 JSON 的空白和对象字段顺序可不同。重复字段、超出范围的值和未知字段会被拒绝。

封签可先于采样抵达。相同消息补发沿用首次接收时间。带有效签名的同槽矛盾、封签遗漏已收采样、封签之后送来声明范围外的采样会形成首个可核验的区段争议，并关闭该区段的后续新收件。无效签名或设备越权无法修改区段状态。只有清单匹配后才评估温湿度和时间完整性，采样时刻须按序号非递减，起讫两端也计算在监测间隔内。

## HTTP 接口

所有写入接口接收最多 8 KiB 的 UTF-8 `application/json`。操作员请求使用 `Authorization: Bearer …`。下表中的 `S`、`L`、`P`、`D` 分别为运单、区段、凭据标识符和消息摘要。

| 操作 | 路径 | 内容或权限 |
| --- | --- | --- |
| POST | `/v1/messages` | 签名消息。首次保存返回 201，确认已有消息返回 200，首次保存矛盾并暂扣返回 202，关闭后收到其他新消息返回 409 |
| POST | `/v1/shipments/S/legs/L/review` | 到达站见证，提供 `requestId`、`sealDigest`、`decision`（`approve` 或 `hold`）、`note` 和可选 `coverage`。暂扣见证须说明理由。`coverage` 为 `{ "regimeId": …, "requirements": […] }`，逐项声明本次现场见证明确覆盖的规程要求；登记后与原见证一起固定，重放须逐字段一致 |
| POST | `/v1/shipments/S/regime-activations` | 站点规程启用，提供 `requestId`、`regimeId`、`effectiveAt`（该版本对本运单生效的 UTC 毫秒）；需本站 `regime` 能力。首次成功 201，同一操作员用相同请求重试返回 200；同一 `requestId` 绑定不同内容返回 409。同一站点可先后启用多个版本，核实时刻按不晚于该时刻的最近 `effectiveAt` 选择；两站启用时间互不影响 |
| GET | `/v1/shipments/S/regime-checks` | 按运单返回路线上每个站点的规程核实报告（需 `inspect`），各站结论相互独立 |
| GET | `/v1/shipments/S/regime-checks/R` | 只返回站点 `R` 的规程核实报告；`R` 必须是路线站点 |
| POST | `/v1/shipments/S/permits` | 始发站申请签发，提供 `requestId` 和 `ttlMs`，最短 1000 毫秒。规程目录非空时，始发站必须已有生效启用且其规程报告为 `compliant`（或规程对本运单无适用区段），否则分别返回 409 `regime_not_activated`、`regime_not_effective` 或 `origin_regime_unmet`（带分站报告） |
| POST | `/v1/shipments/S/permits/P/redeem` | 目的站核销，提供 `requestId`。基线证据与凭据摘要复核通过后，规程目录非空时还须目的站已有生效启用且其规程报告为 `compliant` 或 `out_of_scope`；不满足返回 409 `regime_not_activated`、`regime_not_effective` 或 `destination_regime_unmet`，后者的 `report` 给出每区段的精确缺项。核销成功后该运单交接结束 |
| GET | `/v1/shipments/S` | 运单状态、当前区段缺口和阻塞原因，以及 `regime.stations` 各站规程结论摘要 |
| GET | `/v1/shipments/S/permits/P` | 凭据现状、签发时的固定依据（`proof`、`regimeBasis` 与 `permit.standards` 标准清单）、实际核销回执，以及 `usability`：当前能否核销和逐项条件（有效期、签发证据摘要是否仍成立、目的站规程条件） |
| GET | `/v1/shipments/S/legs/L/evidence` | 按槽位读取区段原始签名证据。封签占槽位 -1 |
| GET | `/v1/shipments/S/legs/L/evidence/D` | 按消息摘要查询原始证据，包括导致暂扣的首个矛盾消息 |
| GET | `/v1/shipments/S/audit` | 按事件 ID 读取操作审计 |

见证必须绑定区段已核验的封签，且一旦登记便固定。正向见证只证明现场核验，温控或缺测违规仍会阻止整车签发。每个运单限一张可使用的凭据，凭据到期可重新申请，同一张凭据从到期时刻起无法核销。成功核销后该运单交接结束。见证、签发和核销的首次成功返回 201，同一操作员用相同请求重试返回 200。签发的重试读出原凭据的当前状态，核销的重试读出原回执。

签发时的依据包含各段封签摘要、序号清单承诺、温控结论、见证及适用策略。之后出现可核验的争议会撤销尚未核销的凭据。若交接已完成，运单保留原来核销并另记争议。分页接口接受开区间起点 `after` 和页大小 `limit`，分别返回区段槽位或审计事件 ID 类型的 `nextCursor`。在收件尚未关闭的区段，较低槽位可能在翻页后补到，需要从头重新读取或等封签核验后读取完整清单。

## 双规程核实

规程目录只描述“有哪些版本及其规则”，站点是否采用、从何时生效由该站操作员对具体运单办理启用（`regime-activations`）。启用记录是只追加事件，保存站点、规程、操作员、站点声明的 `effectiveAt` 和网关登记时刻 `activatedAt`；规程交替时两站各自启用，时间可以不同，同一站也可先后启用多个版本。任一核实时刻选用该站 `effectiveAt <= 时刻` 的最近一次启用。

`regime-checks` 对每个路线站点给出一份相互独立的报告。报告对整趟运输的同一批已签名采样按该站当前规程重算（不重新采集、不改变原始证据）：

- 清单、签名、封签、序号与时刻顺序仍按基线规则核验；证据不全或清单不符时相关区段结论为 `incomplete`，并给出 `awaiting_seal`、`awaiting_samples`（含缺槽区间）、`manifest_mismatch` 等代码。
- 温湿度按规程限值判定；连续越限样点构成一个越限片段，片段时长为首尾越限采样的时刻差，超过 `maxExcursionMs` 才记 `temperature_excursion_too_long` / `humidity_excursion_too_long`（含起止槽、时长、限值、极值）；`maxExcursionMs` 为 0 时任一样点越限即 `temperature_outside_regime`。在宽限内的片段保留在 `conditions.excursions` 并标 `accepted: true`，说明同一现象在旧规程下为何合规。
- 监测间隔（含区段首尾端点）中超过规程 `maxGapMs` 的区间记 `observation_gap`，给出 `afterSlot`、区间端点、实际间隔与限值。
- 规程的 `categories` 与 `segments` 不匹配的区段标 `applicable: false`、结论 `not_applicable`，不计入该站结论；没有任何适用区段时结论为 `out_of_scope`。
- 逐站见证记录原样保留，其 `coverage.requirements` 是当时明确覆盖的事项。规程 `witnessRequirements` 中的代码若未出现在见证覆盖清单里，该区段记 `witness_coverage_not_explicit`（列出 `required`、`covered` 与原覆盖的 `regimeId`）；见证为 `hold` 或缺失时分别记 `review_hold`、`awaiting_review`。

区段结论为 `compliant`、`non_compliant`（存在越限/间隔/争议等硬性违规）或 `incomplete`（证据或见证覆盖欠缺）；站点报告汇总为同名结论，并给出 `satisfiedSegments`、`blockers` 与扁平的 `issues`（每项都带 `legId`、`code` 和可核对的数值）。目的站核销被规程闸门拒绝时，错误属性 `report` 就是这份报告，目的站据此看到究竟是哪个区段、哪条窗口或时长、差多少，或哪项见证覆盖缺失。

上游办理的边界保持不变：始发站在基线策略与本站规程都满足时签发凭据，凭据的 `permit.standards` 固定签发时使用的策略与规程编号/版本，`regimeBasis` 保存签发时刻始发站完整报告；此后目的站规程启用或更严核算不会改写原凭据与原见证。目的站条件未齐时，该凭据仍是始发范围内可查询、可离线复核的有效上游结果，但核销不会成功，运单状态不会变成 `released`，接货方不能把局部合规当作整趟放行。凭据复核（`GET .../permits/P` 的 `usability`）逐项说明当前是否仍可核销：凭据状态与到期窗口、签发证据摘要是否仍成立（之后的争议会使它失效并撤销活动凭据）、目的站当前规程结论；已核销凭据保留原回执与原依据，之后到达的争议另记审计。

## 模块

`src/wire` 负责消息格式和设备、站点身份范围。 `src/chain` 负责区段拼接、争议、温控判断和见证。 `src/regime` 负责规程目录求值、持续超限/缺测窗口核算、站点启用与分站核实报告。 `src/release` 负责签发、证明和核销。 `src/local` 管理 HTTP 与 SQLite 持久化。一项造成凭据撤销的来件和相关审计在同一 SQLite 事务中保存，重启后可以凭原请求重新确认操作结果。账本 schema 版本为 2，包含 `regime_activations` 表以及见证覆盖、凭据标准与规程依据列；版本 1 账本启动时自动迁移。

## 离线复核

按凭据查询结果摘取 `permit` 和 `proof`，将各区段的原始证据页中的 `evidence` 数组按区段标识符归集到同一对象的 `evidence` 字段。使用签发时的可信注册表运行以下命令。

```sh
npm start -- --config ./registry.json --verify ./audit-bundle.json
```

复核程序验证原始设备签名、采样序号、清单、温控结论和已登记的见证身份，校验凭据中固定的签发标准清单与见证 `coverage` 所引用的规程版本，并按注册表中的策略/规程参数重算签发依据摘要。签发和见证记录来自可信网关导出，摘要用于交叉复核内容。凭据当前是否可使用、是否已核销、目的站规程现在是否满足及是否存在之后到达的争议，由在线网关确认（`GET /v1/shipments/S/permits/P` 的 `usability` 与 `regime-checks`）。
