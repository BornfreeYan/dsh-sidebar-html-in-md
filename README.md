# dsh-sidebar-html-in-md

在 **DSH Better Sidebar** 的 Markdown 预览里，把一小块 HTML 片段放进沙箱 iframe 真实运行。

写笔记还是 `.md`，frontmatter 不用加任何字段；只在要跑的那一块前面加一行注释标记。

## 用法

````markdown
## 双指针的移动逻辑

```html
<!-- 这段是普通代码块，永远只是代码 -->
```

<!-- embed h=420 -->
<div class="demo">
  <style>.demo { padding: 12px; border-left: 3px solid #e8b34b }</style>
  <button id="go">下一步</button>
  <script>document.getElementById('go').onclick = () => alert('script 在跑')</script>
</div>

标记之后、回到正文之前，都是普通 Markdown。
````

- 标记行：`<!-- embed -->`，或带高度 `<!-- embed h=420 -->`（省略 = 360px，范围 120–2000）。
- **一块 = 标记后面连续的 HTML 行**（空行随意；`<style>`／`<script>` 里的内容原样算进去）。
  遇到第一行"正文"（深度为 0 且不以 `<` 开头）就结束；**遇到下一个标记也结束**，所以相邻的两个块是两个 iframe。
- 块内的 HTML 进入 `sandbox="allow-scripts"` 的 iframe：**样式、脚本、动画都能跑，但拿不到宿主页面**。
- 标记写在代码块（```）里是内容，不会被当成标记。
- 含标记的文件会顶栏出现「预览 / 编辑」：
  - **预览**：Markdown 段走共享的 `MarkdownText`，标记块是沙箱 iframe；
  - **编辑**：真能改的源码文本框。改过之后顶栏出现黄点，右侧出现 ✓（保存）；
    `Ctrl/Cmd+S` 或点 ✓ 保存，成功后短暂显示「已保存」。
- 含标记的文件，内容区右上会出现「目录」按钮，点开列出 **H1–H6**（按层级缩进），点击即跳转并高亮当前小节。
  目录只读 Markdown 的标题：**HTML 块里的 `<h2>` 不算**（那一块被当成一个整体），**代码块里的 `#` 也不算**。

## 放大与自动高度：widget 侧协议

沙箱里的 widget 长不出自己的框，所以它「申请」，插件「照办」。两条消息：

```js
// 铺满界面 / 收回
window.parent.postMessage({ source: 'dsh-embed', type: 'expand' }, '*')
window.parent.postMessage({ source: 'dsh-embed', type: 'collapse' }, '*')

// 请求高度（80–4000px），避免框内出现滚动条
window.parent.postMessage({ source: 'dsh-embed', type: 'height', value: 520 }, '*')
```

插件只认 `event.source` 是**自己那几个 iframe** 的消息，页面上别的东西驱动不了它。
反向还有一条：插件在全屏切换时会给对应 iframe 发 `{ type: 'expanded', value }`，
widget 靠它把按钮文案从「放大」切到「缩小」——否则按钮点完不知道自己是开是关。

博客里 widget 是**内联**的（没有 iframe），这两条消息没有接收方——所以模板要自己兜底：
`window.parent === window` 时改成 `position: fixed` 自铺满，高度则天然由页面撑开。

## 附带的技能

`skills/note-diagrams/` 是配套的写作技能（4 个模板 + 彩蛋 + 格式铁律），通过
`~/.agents/skills/note-diagrams` 这个 junction 对外暴露，所以改这里就等于改技能。

## 安装

```powershell
dsh plugin --profile web add "D:\KnowledgeBase\2 Fullstack Dev\26 Projects\dsh-sidebar-html-in-md"
```

装完在 **设置 → 侧边卡片 → 文件预览** 里会多一张卡（`Markdown + HTML 片段`），可以随时关掉。
关掉后 `.md` 立即回到内置的 Markdown 预览，行为不变。

卸载：

```powershell
dsh plugin --profile web remove dsh-sidebar-html-in-md
```

## 它怎么做到"不影响别的笔记"

- 注册一个 `.md` 文件预览器，`priority: 1`（内置的是 `0`），所以在匹配时排前面。
- **文件里没有任何 `<!-- embed` 标记 → 直接交回内置的 Markdown 预览器**，props 原样透传。
  也就是说：常规笔记的渲染路径一个字节都没变，mermaid、KaTeX、frontmatter、图片解析全都还在。
- 只有真的写了标记的文件，才走本插件的渲染：Markdown 段仍然交给共享的 `MarkdownText`
  （shiki 高亮、表格、KaTeX 一致），HTML 块换成 iframe。

## 已知限制

- **不渲染 Mermaid。** 带标记的笔记里一旦出现 ```mermaid，整个文件会交回内置预览（并在顶部说明），
  所以图不会退化成代码块，但那篇笔记里的 widget 也不跑了。
- **预览读的是草稿**：编辑模式下改完，直接切「预览」就能看到新内容，不需要先保存。
- **保存借用 Better Sidebar 的私有路由** `sidebar/write`（`POST text/plain`，带 `expectedMtimeMs` 冲突检测）。
  DSH 客户端插件没有公开的文件写入 API，所以这是唯一可行路径；它随 Better Sidebar 升级可能变化，
  失败会在预览区里直接显示，不会静默丢稿。
- 编辑框是纯 `textarea`：没有语法高亮（内置编辑器用的是 CodeMirror 主题），也还没有自动补全。
- **同一个文件里**，没被标记的裸 HTML 会按 MarkdownText 的老规矩显示成字面文本（不净化、也不渲染）。
  想让它活，就在前面加标记。
- iframe 高度固定（`h=` 或默认 360），内容超出的部分在 iframe 内部滚动。
- `sandbox="allow-scripts"` 不含 `allow-same-origin`：片段里不能读写宿主页面的 DOM、localStorage 和登录态。
- 不做 `.mdx`。

## 开发

无构建步骤：`lib/client.js` 是手写的模块描述对象，DSH 的 client loader 只需要 `{ id, factory }`。

```powershell
node --check lib/client.js
node --test test/
```

测试用假的 React 与假的 `betterSidebar` 服务，驱动真实的注册路径
（`apply(ctx)` → `registerFileViewer` → `component(props)`），覆盖：标记渲染成沙箱 iframe、
块内样式与脚本正文、高度默认与钳制、代码块里的标记不算、无标记文件交回内置。
