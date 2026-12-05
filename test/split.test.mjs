// Unit tests for the browser half. The bundle is a plain IIFE that talks to
// `window.__ModuleLoader__` and `require`-provided modules, so the harness
// below supplies both and then drives the real registration path:
// apply(ctx) -> registerFileViewer(descriptor) -> descriptor.component(props).

import { test } from 'node:test'
import assert from 'node:assert/strict'

let captured = null

globalThis.window = {
  __ModuleLoader__: {
    load(module) {
      captured = module
      return module
    },
  },
  addEventListener() {},
  removeEventListener() {},
}

// Only `baseURI` is read (the write route resolves against it); the listeners
// are no-ops because no test dispatches a real event. CodeMirror probes
// `document.documentElement.style` and `navigator` at import time, so the fake
// document has to carry those two shapes even though no editor is mounted.
// Node exposes `navigator` as a getter-only global, so define rather than assign.
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: { userAgent: 'node', vendor: '', platform: 'node', maxTouchPoints: 0 },
})
globalThis.document = {
  baseURI: 'http://127.0.0.1:3080/',
  documentElement: { style: {} },
  addEventListener() {},
  removeEventListener() {},
}

await import('../lib/client.js')

/** Minimal React stand-in: flattening children + immediate useMemo. */
const React = {
  createElement(type, props) {
    const children = []
    const push = (child) => {
      if (Array.isArray(child)) child.forEach(push)
      else if (child !== undefined && child !== null) children.push(child)
    }
    for (const arg of Array.prototype.slice.call(arguments, 2)) push(arg)
    return { type, props: props ?? {}, children }
  },
  useMemo(factory) {
    return factory()
  },
  useState(initial) {
    return [typeof initial === 'function' ? initial() : initial, () => {}]
  },
  useEffect(effect) {
    effect()
  },
  useRef(initial) {
    return { current: initial ?? null }
  },
}

const registry = {
  react: React,
  '@deepseek-ai/dsh-client-ui-primitives': { MarkdownText: 'MarkdownText' },
}

/** Build the plugin's exports and register it against a fake sidebar service. */
function mount() {
  let registered = null
  let builtin = null
  const service = {
    registerFileViewer(descriptor) {
      registered = descriptor
      return () => { registered = null }
    },
    getFileViewers() {
      return [
        builtin,
        registered,
      ].filter(Boolean)
    },
  }
  builtin = {
    id: 'markdown',
    exts: ['md', 'markdown'],
    priority: 0,
    component: function BuiltinMarkdown() { return null },
  }
  const scoped = {
    get: (name) => (name === 'betterSidebar' ? service : undefined),
    effect: (fn) => fn(),
  }
  const ctx = {
    get: scoped.get,
    inject: (_deps, callback) => callback(scoped),
  }
  const exports = captured.factory((name) => registry[name])
  exports.apply(ctx)
  assert.ok(registered, 'the viewer must register itself')
  return { descriptor: registered, ctx }
}

const render = (content) => {
  const { descriptor, ctx } = mount()
  return descriptor.component({ content, ctx })
}
/**
 * Walk the tree and resolve every EmbedFrame occurrence into the `<iframe>`
 * element it renders (our fake createElement keeps components as functions).
 */
const frames = (tree) => {
  const found = []
  const walk = (node) => {
    if (!node || typeof node !== 'object') return
    if (node.type === 'iframe') {
      found.push(node)
      return
    }
    if (typeof node.type === 'function' && node.type.name === 'EmbedFrame') {
      found.push(node.type(node.props))
      return
    }
    for (const child of node.children ?? []) walk(child)
  }
  walk(tree)
  return found
}

test('a marked block renders inside a sandboxed iframe', () => {
  const tree = render('## 标题\n\n<!-- embed h=300 -->\n<div id="demo">hi</div>\n\n后面还有正文。\n')
  const [frame] = frames(tree)
  assert.ok(frame, 'expected one iframe')
  assert.equal(frame.props.sandbox, 'allow-scripts')
  assert.equal(frame.props.style.height, '300px')
  assert.match(frame.props.srcDoc, /<div id="demo">hi<\/div>/)
  assert.match(frame.props.srcDoc, /^<!doctype html>/)
})

/** Every node of the fake tree, depth first. */
const allNodes = (tree) => {
  const out = []
  const walk = (node) => {
    if (!node || typeof node !== 'object') return
    out.push(node)
    for (const child of node.children ?? []) walk(child)
  }
  walk(tree)
  return out
}

test('markdown around the block is still markdown', () => {
  const tree = render('## 标题\n\n<!-- embed -->\n<div>hi</div>\n\n后面还有正文。\n')
  const nodes = allNodes(tree)
  assert.ok(nodes.some((node) => node.type === 'MarkdownText'), 'markdown runs render through MarkdownText')
  assert.ok(
    nodes.some((node) => typeof node.type === 'function' && node.type.name === 'EmbedFrame'),
    'the block renders as a frame',
  )
  assert.equal(frames(tree).length, 1)
  const text = nodes.filter((node) => node.type === 'MarkdownText').map((node) => node.props.text).join('\n')
  assert.match(text, /## 标题/)
  assert.match(text, /后面还有正文/, 'prose after the block is not swallowed')
})

test('a group survives blank lines and raw-text bodies', () => {
  const content = [
    '<!-- embed h=500 -->',
    '<style>',
    '.x {',
    '  color: red;',
    '}',
    '',
    '</style>',
    '<div class="x">',
    '  文字行不带尖括号',
    '</div>',
    '',
    '接下来的正文。',
    '',
  ].join('\n')
  const [frame] = frames(render(content))
  assert.ok(frame)
  assert.match(frame.props.srcDoc, /color: red/)
  assert.match(frame.props.srcDoc, /文字行不带尖括号/)
  assert.equal(frame.props.style.height, '500px')
  assert.ok(!/接下来的正文/.test(frame.props.srcDoc), 'prose after the block stays outside the frame')
})

test('a marked note reports the preview/edit toggle to the host', () => {
  const { descriptor, ctx } = mount()
  const states = []
  let controls = null
  descriptor.component({
    content: '<!-- embed -->\n<div>x</div>\n',
    ctx,
    onToolbarState: (state) => states.push(state),
    onToolbarControls: (next) => { controls = next },
  })
  assert.equal(states.length, 1)
  assert.equal(states[0].modes, true, 'the host draws 预览/编辑 from this flag')
  assert.equal(states[0].mode, 'preview')
  assert.equal(states[0].editable, false)
  assert.equal(typeof controls.setMode, 'function')
})

test('a delegated note reports no toolbar state at all', () => {
  const { descriptor, ctx } = mount()
  const states = []
  descriptor.component({
    content: '# 普通笔记\n',
    ctx,
    onToolbarState: (state) => states.push(state),
    onToolbarControls: () => { throw new Error('must not claim the toolbar') },
  })
  assert.equal(states.length, 0, 'the shipped viewer keeps owning the header')
})

test('the outline reads markdown headings only', () => {
  const content = [
    '# 一级不进目录',
    '## 二级 A',
    '### 三级 B',
    '#### 四级不进目录',
    '',
    '<!-- embed -->',
    '<h2>HTML 里的标题</h2>',
    '',
    '```sh',
    '# 注释不是标题',
    '```',
    '',
    '## [链接](x) 与 **加粗**',
    '',
  ].join('\n')
  const { descriptor } = mount()
  const headings = descriptor.__test.extractHeadings(descriptor.__test.splitDocument(content))
  assert.deepEqual(headings, [
    { level: 1, text: '一级不进目录' },
    { level: 2, text: '二级 A' },
    { level: 3, text: '三级 B' },
    { level: 4, text: '四级不进目录' },
    { level: 2, text: '链接 与 加粗' },
  ])
})

test('the save request carries the draft, the path and the mtime baseline', () => {
  const { descriptor } = mount()
  const request = descriptor.__test.writeRequest({
    scope: { sessionId: 's-1', cwd: 'D:/notes' },
    path: 'D:/notes/a b.md',
    baselineMtime: 1700000000000,
    text: '## 改过的内容\n',
  })
  assert.equal(request.init.method, 'POST')
  assert.equal(request.init.body, '## 改过的内容\n')
  assert.match(request.url.pathname, /\/sidebar\/write$/)
  assert.equal(request.url.searchParams.get('sessionId'), 's-1')
  assert.equal(request.url.searchParams.get('path'), 'D:/notes/a b.md')
  assert.equal(request.url.searchParams.get('cwd'), 'D:/notes')
  assert.equal(request.url.searchParams.get('expectedMtimeMs'), '1700000000000')

  const noBaseline = descriptor.__test.writeRequest({
    scope: { sessionId: 's-1' },
    path: 'a.md',
    baselineMtime: null,
    text: 'x',
  })
  assert.equal(noBaseline.url.searchParams.get('expectedMtimeMs'), null, 'no gate without a baseline')
  assert.equal(noBaseline.url.searchParams.get('cwd'), null)
})

test('a mermaid fence hands the note back instead of degrading the diagram', () => {
  const content = [
    '## 一节',
    '',
    '<!-- embed -->',
    '<div>x</div>',
    '',
    '```mermaid',
    'flowchart LR',
    '  A --> B',
    '```',
    '',
  ].join('\n')
  const { descriptor, ctx } = mount()
  const tree = descriptor.component({ content, ctx })
  const nodes = allNodes(tree)
  assert.ok(
    nodes.some((node) => typeof node.type === 'function' && node.type.name === 'BuiltinMarkdown'),
    'the shipped viewer renders the note',
  )
  assert.equal(frames(tree).length, 0, 'no widget frame: the whole note is delegated')
  assert.ok(
    nodes.some((node) => node.type === 'div' && String(node.children[0]).indexOf('Mermaid') >= 0),
    'the pane explains why it stepped aside',
  )
})

test('a mermaid fence inside another fence is just text', () => {
  const { descriptor } = mount()
  const content = ['````md', '```mermaid', 'A --> B', '```', '````', ''].join('\n')
  assert.equal(descriptor.__test.containsMermaidFence(content), false)
  assert.equal(descriptor.__test.containsMermaidFence('```mermaid\nA --> B\n```\n'), true)
})

test('widget messages are trusted only from this protocol and clamped', () => {
  const { descriptor } = mount()
  const parse = descriptor.__test.parseEmbedMessage
  assert.deepEqual(parse({ source: 'dsh-embed', type: 'expand' }), { type: 'expand' })
  assert.deepEqual(parse({ source: 'dsh-embed', type: 'height', value: '520' }), { type: 'height', value: 520 })
  assert.deepEqual(parse({ source: 'dsh-embed', type: 'height', value: 5 }), { type: 'height', value: 80 })
  assert.deepEqual(parse({ source: 'dsh-embed', type: 'height', value: 99999 }), { type: 'height', value: 4000 })
  assert.equal(parse({ source: 'someone-else', type: 'expand' }), null)
  assert.equal(parse({ type: 'expand' }), null)
  assert.equal(parse('expand'), null)
  assert.equal(parse({ source: 'dsh-embed', type: 'height', value: 'tall' }), null)
})

test('frontmatter turns into a panel and never reaches the markdown', () => {
  const content = [
    '---',
    'title: 标题',
    'date: 2026-12-01',
    'tags:',
    '  - a',
    '  - b',
    'flag: [x, y]',
    '---',
    '',
    '## 正文',
    '',
    '<!-- embed -->',
    '<div>x</div>',
    '',
  ].join('\n')
  const { descriptor, ctx } = mount()
  const split = descriptor.__test.splitFrontmatter(content)
  assert.equal(split.meta.length, 4, 'four keys parsed')
  assert.deepEqual(split.meta.find((e) => e.key === 'tags').values, ['a', 'b'])
  assert.deepEqual(split.meta.find((e) => e.key === 'flag').values, ['x', 'y'])
  assert.equal(split.meta.find((e) => e.key === 'date').values[0], '2026-12-01')
  assert.ok(!split.body.includes('title:'), 'the body starts after the block')

  const tree = descriptor.component({ content, ctx })
  const nodes = allNodes(tree)
  assert.ok(
    nodes.some((node) => typeof node.type === 'function' && node.type.name === 'MetaPanel'),
    'the panel renders in the preview',
  )
  const text = nodes.filter((node) => node.type === 'MarkdownText').map((node) => node.props.text).join('\n')
  assert.ok(!text.includes('tags:'), 'YAML never leaks into the rendered markdown')
  assert.match(text, /## 正文/)
})

test('heading slugs follow the GitHub shape and dedupe', () => {
  const { descriptor } = mount()
  const { slugify, assignSlugs } = descriptor.__test
  assert.equal(slugify('Agent Loop'), 'agent-loop')
  assert.equal(slugify('中文 标题'), '中文-标题')
  assert.equal(slugify('  Tool Use!  '), 'tool-use')
  assert.deepEqual(
    assignSlugs([{ text: 'A' }, { text: 'A' }, { text: 'a' }]),
    ['a', 'a-1', 'a-2'],
  )
})

test('an in-note fragment resolves regardless of case', () => {
  const { descriptor } = mount()
  const { findSlug } = descriptor.__test
  const slugs = ['验收三件新东西', 'agent-loop', '属性面板', '中文小节']
  assert.equal(findSlug(slugs, 'Agent-Loop'), 1, 'a capitalised link still lands')
  assert.equal(findSlug(slugs, 'agent-loop'), 1, 'the exact slug lands')
  assert.equal(findSlug(slugs, '中文小节'), 3)
  assert.equal(findSlug(slugs, '不存在'), -1)
})

test('in-note links survive a renderer that drops hash-only hrefs', () => {
  const { descriptor } = mount()
  const { markAnchorLinks } = descriptor.__test
  const slugs = ['agent-loop', '属性面板']
  const out = markAnchorLinks('[Agent Loop](#agent-loop) 和 [属性](#属性面板)', slugs)
  assert.match(out, /\]\(dshembed:agent-loop\)/, 'a known anchor is rewritten')
  assert.match(out, /\]\(dshembed:属性面板\)/)
  assert.equal(
    markAnchorLinks('[x](#nowhere)', slugs),
    '[x](#nowhere)',
    'an unknown fragment is left for the host to handle',
  )
  const fenced = ['```md', '[x](#agent-loop)', '```'].join('\n')
  assert.equal(markAnchorLinks(fenced, slugs), fenced, 'code samples are never rewritten')
})

test('source headings carry the offset the editor outline jumps to', () => {
  const { descriptor } = mount()
  const { headingOffsets } = descriptor.__test
  const text = [
    '---',
    'title: t',
    '---',
    '# 一',
    '',
    '```md',
    '# 不是标题',
    '```',
    '',
    '## 二',
    '### 三',
  ].join('\n')
  const found = headingOffsets(text)
  assert.deepEqual(found.map((heading) => heading.text), ['一', '二', '三'])
  assert.deepEqual(found.map((heading) => heading.level), [1, 2, 3])
  assert.equal(found[1].offset, text.indexOf('## 二'), 'offset points at the start of the heading line')
})

test('the outline button appears only when the note has headings', () => {
  const withHeadings = render('## 有一节\n\n<!-- embed -->\n<div>x</div>\n')
  const button = allNodes(withHeadings).find(
    (node) => node.type === 'button' && node.children[0] === '目录',
  )
  assert.ok(button, 'expected the 目录 button')
  assert.equal(button.props['aria-expanded'], 'false')

  const noHeadings = render('只是正文。\n\n<!-- embed -->\n<div>x</div>\n')
  assert.equal(
    allNodes(noHeadings).some((node) => node.type === 'button' && node.children[0] === '目录'),
    false,
  )
})

test('two markers in a row stay two frames', () => {
  const content = [
    '<!-- embed h=160 -->',
    '<div id="a">short</div>',
    '',
    '<!-- embed -->',
    '<div id="b">tall</div>',
    '',
    '结尾正文。',
    '',
  ].join('\n')
  const found = frames(render(content))
  assert.equal(found.length, 2, 'each marker opens its own frame')
  assert.equal(found[0].props.style.height, '160px')
  assert.match(found[0].props.srcDoc, /id="a"/)
  assert.ok(!/id="b"/.test(found[0].props.srcDoc), 'the second widget must not leak into the first')
  assert.equal(found[1].props.style.height, '360px')
  assert.match(found[1].props.srcDoc, /id="b"/)
  assert.ok(!/结尾正文/.test(found[1].props.srcDoc))
})

test('a script element closes the run so later prose is not swallowed', () => {
  // The regression this pins: a raw-text close used not to be counted, so the
  // depth stayed positive and the rest of the note ended up inside the frame.
  const content = [
    '<!-- embed h=300 -->',
    '<div class="probe">',
    '  <style>.p { color: red }</style>',
    '  <button id="b">go</button>',
    '  <script>',
    '    document.getElementById("b").onclick = () => 1',
    '  </script>',
    '</div>',
    '',
    '块之后的正文。',
    '',
    '## 下一个标题',
    '',
  ].join('\n')
  const framesFound = frames(render(content))
  assert.equal(framesFound.length, 1)
  const [frame] = framesFound
  assert.match(frame.props.srcDoc, /document\.getElementById/)
  assert.ok(!/块之后的正文/.test(frame.props.srcDoc), 'prose must not enter the frame')
  assert.ok(!/下一个标题/.test(frame.props.srcDoc), 'headings after the block must not enter the frame')
})

test('height defaults and clamps', () => {
  const plain = frames(render('<!-- embed -->\n<div>x</div>\n'))[0]
  assert.equal(plain.props.style.height, '360px')
  const small = frames(render('<!-- embed h=10 -->\n<div>x</div>\n'))[0]
  assert.equal(small.props.style.height, '120px')
  const big = frames(render('<!-- embed height=99999 -->\n<div>x</div>\n'))[0]
  assert.equal(big.props.style.height, '2000px')
})

test('a marker inside a fenced code block is content, not a widget', () => {
  const content = ['```md', '<!-- embed -->', '<div>x</div>', '```', ''].join('\n')
  const tree = render(content)
  assert.equal(frames(tree).length, 0, 'no iframe from a fenced marker')
  assert.equal(tree.type.name, 'BuiltinMarkdown', 'the whole note delegates untouched')
  assert.equal(tree.props.content, content, 'and keeps the fence as written')
})

test('a note without a marker is handed back to the built-in viewer', () => {
  const tree = render('# 普通笔记\n\n没有任何标记。\n')
  assert.equal(typeof tree.type, 'function', 'delegates to the shipped component')
  assert.equal(tree.type.name, 'BuiltinMarkdown')
  assert.equal(tree.props.viewerId, 'markdown')
  assert.equal(tree.props.content, '# 普通笔记\n\n没有任何标记。\n', 'props pass through untouched')
})

test('a marker with no HTML after it produces no widget', () => {
  const tree = render('<!-- embed -->\n\n只是正文。\n')
  assert.notEqual(tree.type, 'iframe')
  assert.equal(tree.type.name, 'BuiltinMarkdown', 'nothing was lifted, so the note delegates')
})
