# dsh-sidebar-html-in-md

在 DSH 的 Markdown 预览里，把**一小块 HTML** 放进沙箱 iframe 真跑起来——样式、脚本、动画、点击都活。
文件仍然是 `.md`，frontmatter 不用加字段，只在要跑的那一块前面加一行注释标记。

> 配套技能 [`skills/note-diagrams`](skills/note-diagrams/SKILL.md)：4 个现成模板（树 / 流程 / 时序 / 对比），
> 让 agent 按统一格式画图，而不是每次从零手写 HTML。

## 目录

- [它解决什么问题](#它解决什么问题)
- [快速开始](#快速开始)
- [用法](#用法)
- [widget 与插件的消息协议](#widget-与插件的消息协议)
- [配套技能](#配套技能)
- [安装与卸载](#安装与卸载)
- [为什么它不影响其他笔记](#为什么它不影响其他笔记)
- [已知限制](#已知限制)
- [开发与测试](#开发与测试)
- [目录结构](#目录结构)

## 它解决什么问题

Markdown 只能放**静态**图，而静态图有三个麻烦：

1. **DSH 的内置 Markdown 预览不执行裸 HTML**（安全立场），所以 `.md` 里的 `<div>` 在侧边栏里是一段文字；
2. **Mermaid 两边都用不了**——博客没装渲染器，插件的预览也不渲染它；
3. **截图是死图**：图一改就要重截，也没法点开看细节。

这个插件让"一块 HTML"在侧边栏里活过来，同时**不换文件格式**（还是 `.md`）、**不引入 MDX**、
**不影响没有标记的笔记**。

## 快速开始

```powershell
# 1. 安装（本地路径或 npm 包都行）
dsh plugin --profile web add "D:\KnowledgeBase\2 Fullstack Dev\26 Projects\dsh-sidebar-html-in-md"

# 2. 在任意 .md 里加一块（注意标记前面和后面都要有空行）
```

```markdown
## 双指针的移动逻辑

<!-- embed h=320 -->
<div class="nd-demo">
  <style>.nd-demo { padding: 12px; border-left: 3px solid #e8b34b }</style>
  <button id="go" type="button">点我</button>
  <script>
  document.getElementById('go').onclick = () => { document.body.style.background = '#1b1a17' };
  </script>
</div>

标记之后、回到正文之前，都是普通 Markdown。
```

在侧边栏打开这个文件：那块 HTML 会变成一个能点的界面。

## 用法

### 标记

```markdown
<!-- embed -->          <!-- 默认高度 360px -->
<!-- embed h=420 -->    <!-- 指定高度，范围 120–2000 -->
```

### 一块的边界

- 一块 = **标记后面连续的 HTML 行**；空行随意，`<style>` / `<script>` 里的内容原样算进去；
- 遇到第一行"正文"（深度为 0 且不以 `<` 开头）就结束；
- **遇到下一个标记也结束**，所以相邻的两个块是两个独立 iframe；
- 标记写在代码块（```）里是内容，不会被当成标记。

### frontmatter：折叠成属性行

笔记开头的 YAML 不再当成正文渲染，而是折成一行「▸ 属性 · 值 · 值」。点开是两列表格，收起只占一行。
它**只影响预览**：编辑模式仍然显示完整原文，保存写回的也是原文，一个字节都不改。

### 笔记内锚点

`[Agent Loop](#agent-loop)` 这类链接会跳到对应标题。slug 规则与 GitHub 一致（小写、空格转 -、
去标点、中文保留），重名自动加 -1。点击是在**预览区内部**滚动，不会把整个应用外壳滚走。

### 顶栏：预览 / 编辑 / 保存

含标记的文件会在顶栏多出「预览 / 编辑」：

| 模式 | 行为 |
|---|---|
| 预览 | Markdown 段走共享的 `MarkdownText`（高亮、表格、KaTeX 一致），标记块是沙箱 iframe |
| 编辑 | 真能改的源码文本框；改过之后顶栏出现黄点 |
| 保存 | `Ctrl/Cmd+S` 或点 ✓；成功后短暂显示「已保存」，黄点消失 |

**预览读的是草稿**：改完直接切「预览」就能看到新内容，不必先保存。

### 目录

含标记的文件，内容区右上会出现「目录」按钮，点开列出 **H1–H6**（按层级缩进），点击即跳转并高亮当前小节。

目录只读 Markdown 的标题：**HTML 块里的 `<h2>` 不算**（那一块整体不透明），**代码块里的 `#` 也不算**。
编辑模式下目录同样可用，点击会把光标落到那一行——用的是源码偏移，不是估算。

### 编辑器（CodeMirror 6）

点开「编辑」是一台真的 Markdown 编辑器，不是 textarea：

| | |
|---|---|
| 语法高亮 | 标题分级放大、粗体真粗、链接变蓝、行内代码带底色、代码围栏按语言着色 |
| 标记淡化 | 光标不在的行会藏起 `#`、`> `、`**`、反引号（Typora 那种"看着像渲染结果"，但底下仍是原文） |
| 编辑手感 | 撤销/重做、多光标、`Ctrl+F` 查找、自动缩进、`Tab` 缩进、行号、自动换行 |
| 保存 | `Ctrl/Cmd+S` |
| 目录 | 右上角「目录」，跳到对应标题 |

## widget 与插件的消息协议

沙箱里的 widget 长不出自己的框，所以它「申请」，插件「照办」。

**widget → 插件**

```js
window.parent.postMessage({ source: 'dsh-embed', type: 'height', value: 520 }, '*')  // 请求高度 80–4000
window.parent.postMessage({ source: 'dsh-embed', type: 'expand' }, '*')             // 请求放大
window.parent.postMessage({ source: 'dsh-embed', type: 'collapse' }, '*')           // 请求收回
```

**插件 → widget**（只发给对应的那一块）

```js
{ source: 'dsh-embed', type: 'expanded', value: true }   // 你现在是全屏的
```

插件只认 `event.source` 是**自己那几个 iframe** 的消息，页面上别的东西驱动不了它。
`expanded` 回执是给按钮用的：靠它把文案从「⤢ 放大」切到「⤡ 缩小」，否则按钮点完不知道自己是开是关。

**博客里没有 iframe**，这两条消息没有接收方，所以模板要自己兜底：`window.parent === window` 时改成
`position: fixed` 自己铺满，高度则由页面自然撑开。

## 配套技能

[`skills/note-diagrams/`](skills/note-diagrams/SKILL.md) 是一份 DSH 技能，用途是**让 agent 会写这类图**：

| 场景 | 模板 |
|---|---|
| 层级、分类、概念关系、思维导图 | `references/templates/tree.html` |
| 流程、判断分支、调用链 | `references/templates/flow.html` |
| 多参与者按时间顺序的消息 | `references/templates/sequence.html` |
| 数值对比、进度、覆盖度 | `references/templates/compare.html` |

外加 `references/showcase.html`：纯 canvas 的演示（"知识的星空"），用来验证动效与环境，**不是模板**。

技能里写死了几条格式铁律，都是踩出来的：

1. widget 内部**不能有空行**（空行会把 HTML 块切开，之后 4 空格缩进的 JS 会变成代码块）；
2. widget **结束之后必须空一行**，否则下一行的 `##` 会被当成 HTML 文本吞掉；
3. 每条 CSS 选择器都要带自己的根类（`.nd-widget.nd-tree .nd-node`）——博客里样式是全局的，
   两个 widget 用同一个类名会互相覆盖。

技能通过 `~/.agents/skills/note-diagrams` 这个 **junction** 暴露（指向本仓库的 `skills/note-diagrams`），
所以改这里就等于改技能。配合 `~/.agents/AGENTS.md` 里的一句声明，agent 在写笔记时会自动读它。

## 安装与卸载

```powershell
# 安装
dsh plugin --profile web add "<仓库路径>"

# 卸载
dsh plugin --profile web remove dsh-sidebar-html-in-md
```

装完在 **设置 → 侧边卡片 → 文件预览** 里会多一张卡（`Markdown + HTML 片段`），可以随时关掉。
关掉后 `.md` 立即回到内置的 Markdown 预览，行为不变。

## 为什么它不影响其他笔记

- 注册一个 `.md` 文件预览器，`priority: 1`（内置的是 `0`），匹配时排前面；
- **文件里没有任何 `<!-- embed` 标记 → 直接交回内置的 Markdown 预览器**，props 原样透传。
  常规笔记的渲染路径一个字节都没变：mermaid、KaTeX、frontmatter、图片解析全都还在；
- 只有真的写了标记的文件才走本插件的渲染；而且转交时会跳过**被禁用**的 viewer，
  所以你在设置里关掉内置 Markdown，`.md` 会落到兜底的代码视图，而不是"关了还照样渲染"。

## 已知限制

- **不渲染 Mermaid。** 带标记的笔记里一旦出现 ` ```mermaid `，整个文件交回内置预览（顶部有说明），
  图不会退化成代码块，但那篇笔记里的 widget 也不跑了。**一篇笔记里不要混用两者。**
- **保存借用 Better Sidebar 的私有路由** `sidebar/write`（`POST text/plain`，带 `expectedMtimeMs` 冲突检测）。
  DSH 客户端插件没有公开的写入 API，这是唯一可行路径；它随 Better Sidebar 升级可能变化，
  失败会在预览区里直接显示，不会静默丢稿。
- 编辑框是纯 `textarea`：没有语法高亮（内置编辑器用的是 CodeMirror 主题）。
- 同一个文件里，**没被标记**的裸 HTML 会按 `MarkdownText` 的老规矩显示成字面文本（不净化、也不渲染）。
- `sandbox="allow-scripts"` 不含 `allow-same-origin`：片段里读不到宿主 DOM、localStorage 和登录态。
- 不做 `.mdx`。

## 开发与测试

源码在 `src/client.js`，`lib/client.js` 是 esbuild 打出来的**唯一产物**（DSH 的 client loader 直接加载它）。
CodeMirror 是打包进来的，所以运行时不依赖 `node_modules`。

```powershell
npm install          # 只在第一次、或依赖变动后需要
npm run build        # src/client.js -> lib/client.js（约 550 KB）
npm test             # 22 项单测
```

改完必须 `npm run build` 一次再刷新页面，否则改的是源码、跑的是旧产物。

测试用假的 React 与假的 `betterSidebar` 服务驱动真实注册路径
（`apply(ctx)` → `registerFileViewer` → `component(props)`），覆盖：

- 标记块渲染成沙箱 iframe、块内 `<style>` / `<script>` 正文完整；
- 相邻两个标记是两个独立 frame；
- 高度默认值与钳制（80–4000）；
- 代码块里的标记不算、无标记文件原样交回；
- 编辑态的顶栏上报、委托时不上报；
- Mermaid 让位；
- 写文件请求的参数（session / path / cwd / mtime 基线）；
- frontmatter 折成属性面板且不进正文、锚点改写、slug 归一化、编辑器大纲的源码偏移。

## 目录结构

```
dsh-sidebar-html-in-md/
├── package.json              dsh.bundle.patch + dsh.client{platform:web} + ./client 导出
├── cordis.patch.yml          一行 host row
├── index.js                  host 半：空的 apply（没有 Node 侧逻辑）
├── src/client.js             源码：切分、渲染、iframe、目录、编辑器、保存、协议
├── lib/client.js             构建产物（esbuild 打包，含 CodeMirror）
├── skills/note-diagrams/     配套技能（4 模板 + 彩蛋 + 格式铁律）
├── test/split.test.mjs       22 项单测
└── examples/embed-demo.md    一个可以直接打开的示例
```

## License

MIT
