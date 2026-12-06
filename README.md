# Herdchestra Lite2

**版本 17.0.0 · 在 OMP 会话里由一个 Steward 协调工作。**

普通请求保持 OMP 原生行为。只有模型主动成功调用 `todo`，或用户启用原生 `/goal` 时，Lite2 才接管；普通请求不插入调度回执。

常驻提示词里有一份 constitution：anti-Goodhart、candor、Chesterton's fence、
DRY/KISS、验证经济学、记录与沟通。它不是开关；`/herd` 只剩 `chinese`。

Steward 先接收就绪报告，再派工。黄金工作流：Steward 同步调研，QA 异步写测试，
DevOps 同步写实现，最后由 DevOps 集成和验收。QA 的路径只是工单标签，不编码
角色或父子权限。10 个异步位是建议，不是上限；没活可派时等回执，不轮询。

## 两种 scope，一个派工工具

| 调用 | 行为 |
|---|---|
| `todo({mode:"async",role:"qa",path:"/parser/tests",task:"写边界测试",budget:{kind:"turns",turns:12}})` | QA 继承当前上下文，只交回报告，不合并会话 |
| `todo({mode:"sync",role:"steward",task:"查清公开契约",budget:{kind:"unlimited"}})` | 同一会话只读调研，QA 回执排队 |
| `todo({mode:"sync",role:"devops",task:"实现并集成",budget:{kind:"turns",turns:20}})` | 同一会话切到 DevOps，可按宿主规则编辑和测试 |
| `break({report:"完成情况与证据"})` | QA 交卷，或从同步 scope 回到 Steward 调度 |

原生工具和 `api.*` 调用的语义相同。`todo` 是派工入口，不是待办清单。
预算超出仍会执行并记为 `panhandle`，但不能在当前 scope 续额。调查结束或要切换工作时，先 `break` 交接，再由 Steward 开下一张 `todo`。宿主拒绝 Steward 的写入工具；外层
调用原本允许的 `read`、`grep` 或 `bash` 会照常返回结果并提示回到正确的 scope。
普通 Bash 仍按宿主审批规则工作，不把这里的调度纪律当文件系统沙箱。

## 启动

在本仓库使用 OMP 19.4.5、Bun 1.4.4 或以上版本：

```bash
bun install --frozen-lockfile
mkdir -p host-omp/node_modules
ln -s ../.. host-omp/node_modules/herdchestra-lite2
omp --extension "$PWD/host-omp/src/main.mjs"
```

在 OMP 中用宿主原有的 `/goal`（或 TUI 的 `--goal`）启动目标。
还有异步单在跑时，模型尝试完成 Goal 会先自然停下，结果回来再接着走；
真正的目标完成仍由 OMP 处理。不再需要 `/herd-goal`。
旧的 13.x 会话可用 `HERD_STEWARD_14=0` 收尾，不在途中切换协议。

### Web 控制台（可选）

Web 静态资源不在 Git 仓库中，需要本地构建一次。构建依赖 DeerFlow 前端子模块：

```bash
git submodule update --init --recursive
(cd host-omp-ui/web && bun run install:safe)
(cd host-omp-ui && bun run build:web)
(cd host-omp && bun install)
omp plugin link .
```

重启会话后输入 `/web`，会显示本地 URL。若之前已用 `omp plugin install` 装过同一插件，先用 `omp plugin uninstall herdchestra-lite2` 移除，避免同一插件出现两份。

## 验证

```bash
bun test tests
bun run lint
# Linux，无外网、无生产凭据、无付费模型调用
LITE2_FIXTURE_PRINT=1 LITE2_FIXTURE_CASE=native bash scripts/smoke-steward-offline.sh "$(command -v omp)"
LITE2_FIXTURE_PRINT=1 LITE2_FIXTURE_CASE=goal bash scripts/smoke-steward-offline.sh "$(command -v omp)"
LITE2_FIXTURE_PRINT=1 bash scripts/smoke-steward-offline.sh "$(command -v omp)"
LITE2_FIXTURE_PRINT=1 LITE2_FIXTURE_CASE=async bash scripts/smoke-steward-offline.sh "$(command -v omp)"
# 有交互式终端时可去掉 LITE2_FIXTURE_PRINT=1，额外验收原生 Goal
```

详见 [Steward 协议](docs/v14-steward.md) 和 [变更记录](CHANGELOG.md)。
宿主接线见 [host-omp/README.md](host-omp/README.md)，Web 桥接见
[host-omp-ui/web/README.md](host-omp-ui/web/README.md)。

## 许可与第三方声明

Herdchestra 采用[最终用户许可协议](LICENSE)：允许内部个人或商业使用；禁止再分发、转售、反向工程，或用于开发竞争产品。**源码可见，但不是开源软件。**

产品复用了 DeerFlow 的 MIT 许可 UI 组件与品牌素材，第三方声明见 [NOTICE](NOTICE) 与 [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES)。本项目是独立二次开发，与 DeerFlow 项目及其作者无隶属、赞助或背书关系。
