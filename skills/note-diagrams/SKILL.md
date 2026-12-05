---
name: note-diagrams
description: 在 Markdown 笔记里用内嵌 HTML 小组件画图，代替 Mermaid。用于画思维导图、流程图、状态机、时序、层级或对比，需要"画出来"比纯文字更清楚的时候。
---

# 笔记里的图：内嵌 HTML 小组件

读这份文件前先记住：**图不是图片，是一段能在 DSH Sidebar 和博客里真跑起来的小 HTML**。

## 用途

**用来做什么**：在 `.md` 学习笔记里画需要"看得见关系"或"能动手试"的东西——思维导图、流程图、
时序、状态机、对比/进度，以及任何需要点击、展开、播放的示意图。产物是一段内嵌在笔记里的 HTML，
同时能在 DSH Sidebar 预览和个人博客里运行。

**什么时候该用**：讲一个流程/链路、比较几个方案、说明层级或分类、需要读者点一下才明白的地方。

**什么时候不该用**：一句话能说清的、纯文字列表能表达的、或者你只是想让排版"好看一点"——那不加图。
一篇笔记里最多两三张，多了反而没人看。

**不做什么**：不渲染 Mermaid（故意放弃，见下）、不引外部资源、不做需要后端的东西。

## 为什么不用 Mermaid

三边都不支持：DSH Sidebar 的插件预览不渲染 Mermaid、博客也不渲染、而且一篇笔记里一旦出现
Mermaid，插件整篇交回内置预览，那一篇里的小组件就全不跑了。所以：**笔记里不写 ```mermaid**。

## 内嵌格式（硬规则，错了就整块坏掉）

````markdown
<!-- embed h=360 -->
<div class="nd-widget nd-tree">
  <style>/* 只放这块自己的样式，类名一律 nd- 前缀 */</style>
  <div class="nd-bar">…按钮…</div>
  <div class="nd-canvas"></div>
  <script>/* 数据 + 渲染 + 消息 */</script>
</div>
````

1. **标记行**：`<!-- embed -->` 或 `<!-- embed h=360 -->`（默认 360，范围 120–2000）。
2. **widget 内部一个空行都不能有**。Markdown 的 HTML 块到空行就结束，空行之后凡是 4 空格缩进的行
   都会被当成"缩进代码块"，JS 会变成代码片段 → 博客里点了没反应。缩进本身可以深（HTML 嵌套就是这样），
   **要保证的是全程没有空行**。
3. **widget 结束之后必须空一行**再写正文或下一个标记。少这一行，下一行的 `##` 会被当成 HTML 文本吞
   进 widget 里：博客上表现为"标题变成普通文字、几个图挤在一起"。Sidebar 的插件能容忍，博客不能。
   标记行前面也建议空一行。
4. 标记之后必须是 HTML 行；**遇到第一行正文就结束**。
5. 类名一律 `nd-` 前缀，**并且每条样式都要用自己的根类限定**：写 `.nd-widget.nd-tree .nd-node`，
   不要写 `.nd-widget .nd-node`。博客里样式是**全局**的——两个 widget 如果都定义了 `.nd-node`，
   后一个的 `position:absolute` 会把前一个的节点全叠成一坨。Sidebar 各自在 iframe 里，所以这个 bug
   只在博客出现，最容易被忽略。
6. 不引用任何外部资源：不写 CDN、不写远程图片、不写外部字体。图片用 data URI 或直接内联 SVG。

## 和 Sidebar 的消息约定

widget → 插件：

```js
window.parent.postMessage({ source: 'dsh-embed', type: 'height', value: 520 }, '*')  // 请求高度
window.parent.postMessage({ source: 'dsh-embed', type: 'expand' }, '*')             // 请求放大
window.parent.postMessage({ source: 'dsh-embed', type: 'collapse' }, '*')           // 请求缩小
```

插件 → widget（只发给对应的那一块）：

```js
{ source: 'dsh-embed', type: 'expanded', value: true }   // 你现在是全屏的
```

- `height`：请求框的高度（80–4000），内容变化后重新发，框会跟着变，不出现内部滚动条。
- `expand` / `collapse`：**必须由 widget 主动发**——插件看不见沙箱里的点击。
- `expanded`：靠它把按钮文案从「⤢ 放大」切到「⤡ 缩小」，否则按钮点完不知道自己是开是关。
- 博客里 widget 是内联的，没有父窗口接收：`window.parent === window` 时自己
  `position: fixed` 铺满，并挂一个 Esc 监听退出。

## 按钮：只有一颗

**⤢ 放大 / ⤡ 缩小**，同一个按钮切换两个状态：

- Sidebar 里点「放大」发 `expand`，插件回执 `expanded` 后文案变「缩小」，再点发 `collapse`；
- 博客里没有 iframe，点它自己 `position: fixed` 铺满，再点还原；
- 退出全屏除了点「缩小」，**Esc 也要能退**（监听 keydown）。

不要再加一个"关闭"按钮——两种环境下它和「缩小」完全等效，多一个只会让人犹豫。
Sidebar 的右上角那颗「关闭 · Esc」是**插件**画的，不是 widget 画的。

**博客里自己铺满之后，必须重算一次布局**：写 `requestAnimationFrame(layout)`。
绝对定位的节点和 SVG 都按旧宽度算过，改自己的尺寸**不会**触发窗口 `resize` 事件——
只有 iframe（Sidebar）才会。漏了这一步，博客上就是"线走了、块没动"。

## 先抄模板，再改数据

| 场景 | 模板 |
|---|---|
| 层级、分类、概念关系、思维导图 | `references/templates/tree.html` |
| 流程、判断分支、调用链 | `references/templates/flow.html`（带 ▶播放 / 〉单步 / ↺重置） |
| 多参与者按时间顺序的消息 | `references/templates/sequence.html` |
| 数值对比、进度、覆盖度 | `references/templates/compare.html` |

`references/showcase.html` 是一份纯 canvas 的演示（"知识的星空"），用来验证动效与环境，
**不是模板**，不要拿来放笔记内容。

**复制整块，只改数据区（`DATA` / `NODES`+`EDGES` / `PARTS`+`MSGS` / `ROWS`）和文案**，不要从零手写 HTML。

## 设计约束（两边都要好看）

| 约束 | 原因 |
|---|---|
| 宽度只用 `%` / `flex` / `auto`，禁止写死 px 宽度 | Sidebar 可拖宽、博客固定列 |
| 字号显式写（12–13px），不要依赖继承 | iframe 里继承不到博客的字体 |
| 颜色自己定义，需要站点色时写 `var(--accent, #e8b34b)` 带兜底 | iframe 里没有站点 CSS 变量 |
| 深色底 + 单色强调（琥珀 `#e8b34b`） | 与博客、Sidebar 一致 |
| 节点超过约 10 个就拆图或改用缩进树 | 坐标布局在窄容器里会失控 |

## 自检清单（提交前过一遍）

- [ ] widget 内部没有空行（缩进深度不限），且 widget 后有一行空行
- [ ] 类名 `nd-` 前缀，且**每条选择器都以 `.nd-widget.nd-xxx` 开头**
- [ ] 没有外部资源引用
- [ ] 只有一颗放大/缩小按钮，Esc 也能退出全屏
- [ ] 内容变化后调用了 `report()` 上报高度
- [ ] 窄宽度下（约 360px）不溢出、不出现横向滚动
- [ ] 图里的文字是**中文**，且每个节点一行说得完
