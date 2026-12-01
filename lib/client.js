// Browser half of dsh-sidebar-html-in-md.
//
// Hand-written module descriptor: DSH's client loader only needs
// `{ id, factory }` and calls the factory with a `require` bound to the
// page's module table (React, the UI primitives, other plugin bundles).
// No build step, no dependencies — what you read is what runs.
//
// What it does: registers a `.md` file viewer that outranks the built-in
// Markdown viewer, and uses that rank for ONE thing — a block marked
// `<!-- embed ... -->` renders its HTML inside a sandboxed iframe instead of
// being sanitized into the page. Every other note (no marker anywhere) is
// handed straight back to the built-in viewer, so nothing else changes.

;(function (module) {
  const loader = window.__ModuleLoader__
  const wrap = loader[Symbol.for('@dsh-plugin/dsh-loader:load-wrap')]
  const load = (module.id === 'dsh-sidebar-html-in-md'
    && loader.load === wrap?.ours
    && typeof wrap.original === 'function')
    ? wrap.original
    : loader.load
  return load.call(loader, module)
})({
  id: 'dsh-sidebar-html-in-md',
  factory: function (req) {
    const React = req('react')
    const h = React.createElement
    const { useMemo, useEffect, useState } = React

    // The UI primitives are a baseline module: the shared MarkdownText keeps
    // shiki / KaTeX / GFM identical to the built-in viewer. If it is ever
    // missing, we degrade to <pre> rather than throwing on render.
    let MarkdownText = null
    try {
      MarkdownText = req('@deepseek-ai/dsh-client-ui-primitives')?.MarkdownText ?? null
    } catch {
      MarkdownText = null
    }

    const VIEWER_ID = 'dsh-sidebar-html-in-md'
    const BUILTIN_MARKDOWN_ID = 'markdown'

    /** `<!-- embed -->`, `<!-- embed h=420 -->`, `<!-- embed height=420 -->`. */
    const MARKER = /^ {0,3}<!--\s*embed(?![-\w])([^>]*?)-->\s*$/i
    /** A fenced code block's opener; markers inside a fence are content. */
    const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/
    const VOID_TAGS = new Set([
      'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link',
      'meta', 'param', 'source', 'track', 'wbr',
    ])
    /** Elements whose body is raw text: a `<` inside them is not a tag. */
    const RAW_TAGS = new Set(['style', 'script', 'pre', 'textarea'])
    const TAG = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g
    const BLANK = /^[ \t\r]*$/
    const DEFAULT_HEIGHT = 360

    const CODE_LABELS = {
      code: {
        copyLabel: 'copy',
        copiedLabel: 'copied',
        toolbarLabels: { codeLabel: 'Code', wrapLabel: 'Wrap', unwrapLabel: 'Unwrap' },
      },
      footnotes: 'Footnotes',
    }

    const IFRAME_BASE_CSS = [
      ':root{color-scheme:dark}',
      'html,body{margin:0;padding:0;background:#121212}',
      'body{color:#d6d6d6;font:13px/1.6 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;',
      'padding:14px;letter-spacing:.2px;overflow-wrap:break-word}',
      'img,video,svg{max-width:100%}',
      'a{color:#e8b34b}',
    ].join('')

    // ---------------------------------------------------------------- split

    /** Net tag depth of one source line, plus an opened raw-text tag if any. */
    function scanLine(line) {
      const text = line.replace(/<!--[\s\S]*?-->/g, '')
      let depth = 0
      let raw = null
      TAG.lastIndex = 0
      let match
      while ((match = TAG.exec(text)) !== null) {
        const closing = match[1] === '/'
        const name = match[2].toLowerCase()
        if (VOID_TAGS.has(name) || /\/\s*$/.test(match[3] || '')) continue
        depth += closing ? -1 : 1
        if (!closing && RAW_TAGS.has(name)) raw = name
      }
      if (raw !== null && line.toLowerCase().indexOf('</' + raw) >= 0) raw = null
      return { depth, raw }
    }

    /**
     * Collect the HTML run that follows a marker: consecutive lines that are
     * blank, start with `<`, or sit inside an unclosed element / raw-text
     * body. Stops at the first line that looks like prose at depth 0, so the
     * markdown after the widget is not swallowed.
     */
    function collectGroup(lines, start) {
      const out = []
      let depth = 0
      let raw = null
      let i = start
      while (i < lines.length) {
        const line = lines[i]
        if (raw !== null) {
          out.push(line)
          i += 1
          // Leaving a raw-text element closes it: the open tag was counted
          // when it started, so its close has to be counted here too. Without
          // this the depth never returns to 0 and the run swallows the prose
          // that follows the widget.
          if (line.toLowerCase().indexOf('</' + raw) >= 0) {
            raw = null
            depth = Math.max(0, depth - 1)
          }
          continue
        }
        if (BLANK.test(line)) {
          let j = i
          while (j < lines.length && BLANK.test(lines[j])) j += 1
          const next = j < lines.length ? lines[j] : ''
          if (j < lines.length && (depth > 0 || /^[ \t]*</.test(next))) {
            for (let k = i; k < j; k += 1) out.push(lines[k])
            i = j
            continue
          }
          break
        }
        if (depth <= 0 && !/^[ \t]*</.test(line)) break
        // A second marker ends this run rather than joining it: two widgets in
        // a row must stay two frames, not one frame holding both.
        if (depth <= 0 && MARKER.test(line)) break
        out.push(line)
        const scan = scanLine(line)
        depth = Math.max(0, depth + scan.depth)
        if (scan.raw !== null) raw = scan.raw
        i += 1
      }
      while (out.length > 0 && BLANK.test(out[out.length - 1])) out.pop()
      return { html: out.join('\n'), next: i }
    }

    function heightOf(args) {
      const match = /(?:^|\s)h(?:eight)?\s*=\s*(\d+)/i.exec(args || '')
      if (match === null) return DEFAULT_HEIGHT
      return Math.min(2000, Math.max(120, Number(match[1])))
    }

    /** Split a note into markdown runs and marked HTML blocks. */
    function splitDocument(text) {
      const lines = text.split('\n')
      const blocks = []
      let markdown = []
      let fence = null
      const flush = () => {
        while (markdown.length > 0 && BLANK.test(markdown[markdown.length - 1])) markdown.pop()
        if (markdown.length === 0) return
        blocks.push({ kind: 'markdown', text: markdown.join('\n') })
        markdown = []
      }
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i]
        if (fence !== null) {
          const closer = new RegExp('^[ \\t]*' + (fence.ch === '`' ? '`' : '~') + '{' + fence.len + ',}[ \\t]*$')
          if (closer.test(line)) fence = null
          markdown.push(line)
          continue
        }
        const open = FENCE_OPEN.exec(line)
        if (open !== null) {
          fence = { ch: open[1][0], len: open[1].length }
          markdown.push(line)
          continue
        }
        const marker = MARKER.exec(line)
        if (marker !== null) {
          const group = collectGroup(lines, i + 1)
          if (group.html.trim() !== '') {
            flush()
            blocks.push({ kind: 'embed', html: group.html, height: heightOf(marker[1]) })
            i = group.next - 1
            continue
          }
          // A marker with no HTML after it is dropped rather than shown as text.
          continue
        }
        markdown.push(line)
      }
      flush()
      return blocks
    }

    // --------------------------------------------------------------- render

    /** A complete document for the iframe: the fragment gets its own world. */
    function srcDocFor(html) {
      return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">'
        + '<meta name="viewport" content="width=device-width, initial-scale=1">'
        + '<style>' + IFRAME_BASE_CSS + '</style></head><body>'
        + html
        + '</body></html>'
    }

    const STYLES = '.dsh-md-embed{display:flex;flex-direction:column;gap:12px;box-sizing:border-box}'
      + '.dsh-md-embed__frame{display:block;width:100%;border:1px solid var(--dsw-alias-border-neutral,#333);'
      + 'border-radius:6px;background:#121212}'
      + '.dsh-md-embed__note{margin:0;font-size:11px;line-height:1.5;color:var(--dsw-alias-text-tertiary,#8a8a8a);'
      + 'letter-spacing:.2px}'
      + '.dsh-md-embed__raw{margin:0;white-space:pre-wrap;overflow-wrap:break-word;'
      + 'font:12px/1.65 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;'
      + 'color:var(--dsw-alias-text-secondary,#b8b8b8)}'

    // The host hands a viewer a flex COLUMN parent (`.editorMain`) with
    // `min-height: 0` and clips the overflow; a viewer that does not claim the
    // leftover space is simply cut off with no way to scroll. So this root is
    // the scrollport: fill the remaining height, then own the overflow.
    const SCROLL_STYLE = {
      flex: '1 1 auto',
      minHeight: 0,
      overflowY: 'auto',
      overflowX: 'hidden',
      padding: '16px 18px 32px',
    }

    function EmbedFrame(props) {
      return h('iframe', {
        className: 'dsh-md-embed__frame',
        title: '内嵌 HTML 片段',
        sandbox: 'allow-scripts',
        srcDoc: srcDocFor(props.html),
        loading: 'lazy',
        // `0 0 auto` keeps the authored height: as a flex child of the scroll
        // column it would otherwise be shrunk to fit instead of scrolling.
        style: { height: props.height + 'px', flex: '0 0 auto' },
      })
    }

    /** Find the built-in Markdown viewer so unmarked notes render unchanged. */
    function findBuiltin(ctx) {
      try {
        const service = ctx.get('betterSidebar')
        const viewers = typeof service?.getFileViewers === 'function' ? service.getFileViewers() : []
        for (const viewer of viewers) {
          if (viewer.id === BUILTIN_MARKDOWN_ID && viewer.id !== VIEWER_ID) return viewer
        }
      } catch {
        /* the service may not be up yet; the notice below covers it */
      }
      return null
    }

    function Notice(props) {
      return h('p', { className: 'dsh-md-embed__note', style: { padding: '8px 2px' } }, props.text)
    }

    function Viewer(props) {
      const content = typeof props.content === 'string' ? props.content : ''
      const blocks = useMemo(
        () => (content.indexOf('<!--') === -1 ? null : splitDocument(content)),
        [content],
      )
      const embeds = blocks === null ? [] : blocks.filter((block) => block.kind === 'embed')
      const hasEmbeds = embeds.length > 0

      // The host's merged header shows 预览 / 编辑 only when the viewer reports
      // `modes: true`. Reporting it puts the source view back within reach —
      // "编辑" here means read-only source, since this viewer never saves.
      // The delegation path reports nothing: the shipped viewer owns its own
      // toolbar state and must keep doing so.
      const [mode, setMode] = useState('preview')
      useEffect(() => {
        if (!hasEmbeds || typeof props.onToolbarState !== 'function') return
        props.onToolbarState({
          modes: true,
          mode: mode === 'edit' ? 'edit' : 'preview',
          dirty: false,
          editable: false,
          saveState: 'idle',
        })
      })
      useEffect(() => {
        if (!hasEmbeds || typeof props.onToolbarControls !== 'function') return
        props.onToolbarControls({
          setMode: (next) => { setMode(next === 'edit' ? 'edit' : 'preview') },
          save: () => {},
        })
      })

      // No marker anywhere: this viewer has nothing to add, so hand the file
      // back to the shipped viewer and keep every existing behaviour.
      if (!hasEmbeds) {
        const builtin = findBuiltin(props.ctx)
        if (builtin !== null && typeof builtin.component === 'function') {
          return h(builtin.component, Object.assign({}, props, { viewerId: builtin.id }))
        }
        return h(Notice, { text: 'dsh-sidebar-html-in-md：没有找到内置 Markdown 预览器。' })
      }

      if (mode === 'edit') {
        return h('div', { className: 'dsh-md-embed', style: SCROLL_STYLE }, [
          h('style', { key: 'style' }, STYLES),
          h('pre', { key: 'raw', className: 'dsh-md-embed__raw' }, content),
        ])
      }

      return h('div', { className: 'dsh-md-embed', style: SCROLL_STYLE }, [
        h('style', { key: 'style' }, STYLES),
        ...blocks.map((block, index) => (block.kind === 'embed'
          ? h(EmbedFrame, { key: 'embed-' + index, html: block.html, height: block.height })
          : (MarkdownText !== null
            ? h(MarkdownText, { key: 'md-' + index, text: block.text, labels: CODE_LABELS })
            : h('pre', { key: 'md-' + index }, block.text)))),
      ])
    }

    // ------------------------------------------------------------ register

    const DESCRIPTOR = {
      id: VIEWER_ID,
      title: () => 'Markdown + HTML 片段',
      exts: ['md', 'markdown'],
      // Above the built-in viewer (0) so the marker path is live; the shipped
      // viewer still renders every file without a marker, through us.
      priority: 1,
      fetchStrategy: 'fsRead',
      component: Viewer,
    }

    const exports = {}

    exports.apply = function apply(ctx) {
      const register = (scoped) => {
        scoped.effect(() => {
          const service = scoped.get('betterSidebar')
          if (typeof service?.registerFileViewer !== 'function') return () => {}
          return service.registerFileViewer(DESCRIPTOR)
        }, 'html-in-md: file viewer')
      }
      if (typeof ctx.inject === 'function') ctx.inject(['betterSidebar'], register)
      else register(ctx)
    }

    return exports
  },
})
