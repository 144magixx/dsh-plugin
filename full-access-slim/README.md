# 全权限瘦身 · Full Access Slim

纯 Host 插件，无依赖、无构建。当会话**同时**满足下面两个条件时，从 `bash`、`pwsh`、`write`、`edit` 面向模型的工具定义里去掉 `sandbox_permissions` 和 `justification`（含 `required` 里的对应项）：

- 有效沙箱模式为 `danger-full-access`（`ctx.sandboxPolicy.resolve({ session }).mode`，与这四个工具执行前所读的是同一个值）；
- 有效审批策略为 `never`（`ctx.approval.effectivePolicy(session)`，与审批服务自动拒绝时所读的是同一个值）。

此时升级申请永远不会获批，模型没必要看到这两个参数。其他任何组合、无法确定（缺服务、缺方法、抛错、值不认识）都保持原样。

## 作用范围

- **只改模型看到的 schema。** 不改审批、沙箱、执行器、工具注册、`restrict()`、`when` 条件，也不改任何共享的工具定义对象；被修改的 tools 是返回给本次请求的新对象。
- **按会话判断。** 每次 `systemPrompt.assemble()` 用 `context.agent.session` 实时读取，两个会话互不影响，会话中途切换模式或审批策略，下一步的工具列表随之变化（提示词缓存重新起一段一次）。
- **热启用、热停用。** 已存在的会话下一步即生效；停用后恢复原始 schema。

## 实现与依据

DSH 0.2.2 的 `system-prompt/assemble` 瀑布流只传递 sections、contexts、variables；工具声明在瀑布流**之后**由 `assemble()` 用各工具提供者的结果覆盖到返回值上，agent loop 再用这份返回值写 `request/header`。因此监听瀑布流改不了工具，插件只能在 `assemble()` 的返回值上装饰：

- 装饰挂在 `systemPrompt` 的真实实例上（经 cordis 的 `Symbol.for('cordis.original')` 取得，不碰 prototype），`await` 原实现并保留原 `this` 和参数，瀑布流和其他插件的监听照常运行；
- 停用时如果自己仍是最外层则恢复原状；若之后有别的 wrapper 叠加在外面，只解绑自己、不覆盖他人，重新启用会复用原装饰。

这是半内部接口，`package.json` 的 `engines.dsh` 限定在已核对的 `>=0.2.2-rc.5 <0.2.3`。换版本需要重新核对 `assemble()` 的返回语义再放宽范围。

## 测试

```sh
cd full-access-slim
node --test tests/*.test.js
```

单元测试覆盖规则矩阵、冻结的原始对象、其他工具、重复启停、外层 wrapper、同进程两会话。`tests/integration.test.js` 用已安装 DSH 自带的运行时（Electron 以 Node 模式启动）加载真实的 cordis、dsh-scope、dsh-system-prompt、dsh-tools 和原生执行器，找不到已安装的 DSH 时跳过。

## 安装

```sh
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" plugin --profile desktop add /Users/<你>/dsh-plugin/full-access-slim
```
