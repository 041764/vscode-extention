<img src="https://raw.githubusercontent.com/041764/vscode-extention/main/assets/icon.png" width="64" height="64" alt="">

# Comment Translator (CPA)

[English](README.md) | 简体中文

用**你自己的 CPA / LLM 网关**（Anthropic Messages 或 OpenAI Chat Completions 协议）翻译代码注释，并把译文直接插在原注释下面。

只要网关实现了这两种协议之一就能用：自建代理、LiteLLM、one-api、公司内部的 Claude/OpenAI 中转等等。

## 功能

- **翻译整个文件**，或**只翻译选中的几行**（`Ctrl+Alt+T` / `Cmd+Alt+T`、右键菜单、命令面板）。
- 三种模式：**在下方插入**（默认）、**原地替换**、**仅预览**。
- 连着的多行注释会被当作**一个段落**：整段只在最后一行下面给一条译文。
- 默认不插入任何标记文字，文件保持干净。
- 内置扫描器支持约 40 种语言，不会把字符串、正则表达式或模板字符串里的 `"//"` 误判成注释。
- 自动跳过 shebang、license 头，以及 `eslint-disable`、`@ts-ignore`、`noqa` 这类指令注释。
- 能翻译 Python docstring，同时不会去动作为*数据*的三引号字符串。
- 分批 + 并发的请求，带重试/退避，进度通知可取消。
- API Key 存放在 VS Code **SecretStorage** 里（不写 settings.json，不进仓库）。
- 输出面板记录完整的请求/响应耗时，方便排查网关问题。

## 配置

1. 安装插件并重新加载窗口。
2. 选择你的网关使用的协议：

   | 网关提供 | `commentTranslator.protocol` |
   | --- | --- |
   | `POST /v1/messages`（Anthropic） | `anthropic` |
   | `POST /v1/chat/completions`（OpenAI） | `openai` |

3. 设置 `commentTranslator.baseUrl`（不要带 `/v1`，插件会自动补上），例如 `http://127.0.0.1:18317`。
4. 把 `commentTranslator.model` 设成你网关认识的模型 id。
5. 执行 **Comment Translator: Set API Key** 填入 Key。
6. 执行 **Comment Translator: Test Gateway Connection** 验证连通性。

最小 `settings.json`：

```jsonc
{
  "commentTranslator.protocol": "anthropic",
  "commentTranslator.baseUrl": "http://127.0.0.1:18317",
  "commentTranslator.model": "go/deepseek-v4.1-flash",
  "commentTranslator.targetLanguage": "Chinese (Simplified)",
  "commentTranslator.mode": "insertBelow",
  "commentTranslator.authStyle": "both"
}
```

### `authStyle`

有的网关只认 `x-api-key`，有的只认 `Authorization: Bearer`。

- `both`（默认）两个头都发，适用于大多数中转。
- `x-api-key` —— Anthropic 原生风格。
- `bearer` —— OpenAI 兼容风格。

## 使用

| 命令 | 快捷键 | 作用 |
| --- | --- | --- |
| Comment Translator: Translate Comments Here | `Ctrl+Alt+T` | 翻译与选区相交的注释 |
| Comment Translator: Translate All Comments in File | — | 翻译当前文件里的所有注释 |
| Comment Translator: Remove Inserted Translations | — | 删除以标记结尾的插入行（需要开启 `insertMarker`） |
| Comment Translator: Test Gateway Connection | — | 对网关做一次最小请求 |
| Comment Translator: Set API Key | — | 把 Key 存进 SecretStorage |
| Comment Translator: Clear Stored API Key | — | 清除已保存的 Key |
| Comment Translator: Show Logs | — | 打开输出面板 |

效果示例：

```ts
// Load configuration from disk
// 从磁盘加载配置
const cfg = load();
```

## 设置项

| 设置 | 默认值 | 说明 |
| --- | --- | --- |
| `protocol` | `anthropic` | `anthropic` 或 `openai` |
| `baseUrl` | `http://127.0.0.1:18317` | 会自动补 `/v1` |
| `apiKey` | `""` | 建议用 Set API Key 命令 |
| `authStyle` | `both` | `both`、`x-api-key`、`bearer` |
| `model` | `go/deepseek-v4.1-flash` | 网关接受的任意模型 id |
| `targetLanguage` | `Chinese (Simplified)` | 自由文本 |
| `mode` | `insertBelow` | `insertBelow`、`replace`、`previewOnly` |
| `chunkSize` | `40` | 每个请求包含的注释条数 |
| `concurrency` | `3` | 并发请求数 |
| `maxTokens` | `4096` | 单次响应上限 |
| `temperature` | `0.2` | |
| `requestTimeoutMs` | `60000` | 单个请求超时 |
| `maxCommentLength` | `4000` | 超长注释会被跳过 |
| `skipExistingTranslations` | `true` | 跳过下方已有译文标记的注释 |
| `skipLicenseHeaders` | `true` | 跳过文件顶部的版权/许可注释 |
| `mergeAdjacentComments` | `true` | 把连续的多行注释合并成一个段落 |
| `insertMarker` | `false` | 给插入行加标记，方便以后批量删除 |
| `markerText` | `[translated]` | |
| `extraInstructions` | `""` | 领域术语表 / 语气要求 |

## 支持的语言

C、C++、C#、Java、Kotlin、Scala、Swift、Objective-C、Dart、Groovy、Solidity、Protobuf、GLSL/WGSL/HLSL、Zig、Rust、Go、JavaScript/TypeScript/JSX/TSX、PHP、CSS/SCSS/Sass/Less/Stylus、Python、Ruby、Perl、R、Julia、Elixir、Crystal、Nim、CoffeeScript、PowerShell、Shell/Bash/Zsh/Fish、Makefile、Dockerfile、YAML、TOML、INI、Nix、HCL/Terraform、CMake、GraphQL、SQL、HTML/XML/SVG、Markdown、Vue、Svelte、Lua、Haskell、F#、OCaml、Erlang、LaTeX、Clojure、Lisp/Scheme/Racket、Elm。

无法识别的语言 id 会退回到按文件扩展名判断。

## 本地开发

```bash
npm install
npm run compile
npm test          # 53 个测试：扫描器、渲染器、重试、两种协议对着 mock 网关
```

在 VS Code 里按 `F5` 启动扩展开发宿主。

```bash
npm run package   # 生成 comment-translator-llw-<version>.vsix
```

## 说明与限制

- 扫描器是启发式的，不是完整的语法解析器。它偏保守：注释内部不会再去解析嵌套语法。
- `replace` 模式是破坏性的——除了 VS Code 自己的撤销栈没有别的回退方式。默认的 `insertBelow` 更安全。
- 大文件会分批处理；某一批失败时只会在日志里报错并中止本次运行，不会写入部分结果。
- 插件只会把你配置的注释文本（以及少量附近的代码行作上下文）发给你设置的那个网关，不会发往其他地方。

## 发布

发布使用 **Trusted Publishing (OIDC)**——仓库里不保存任何 PAT。
改版本号、推 tag，剩下的交给 workflow：

```bash
npm version patch        # 或 minor / major
git push --follow-tags
```

之后 `.github/workflows/release.yml` 会跑测试、打包、用 `vsce publish --oidc`
发布，并把 `.vsix` 挂到 GitHub Release 上。

### 一次性配置：Trusted Publishing 策略

1. 打开 <https://marketplace.visualstudio.com/manage/publishers/llwllw/trustedpublishing>
2. 选择 **Trusted Publishing** → **Create**，填写：

   | 字段 | 值 |
   | --- | --- |
   | Policy name | `Release workflow` |
   | Repository owner | `041764` |
   | Repository | `vscode-extention` |
   | Workflow | `release.yml` |
   | Environment | *(留空)* |

3. 确认 `package.json` 里的 `publisher` 与 Marketplace 上的发布者一致（`llwllw`）。

workflow 的 job 必须有 `id-token: write` 权限——已经配好了。

> 需要 **vsce 4.x**（`npx @vscode/vsce@4`），vsce 3.x 没有 `--oidc` 参数。
> Marketplace 的凭证 15 分钟后过期，且每个 OIDC token 只能兑换一次，所以每次重跑都会重新申请。

在本地手动发布仍然需要 PAT：

```bash
npx @vscode/vsce@4 login llwllw
npx @vscode/vsce@4 publish patch
```

## 许可证

MIT
