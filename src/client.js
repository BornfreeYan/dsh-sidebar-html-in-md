import { EditorState } from '@codemirror/state'
import {
  Decoration,
  EditorView,
  ViewPlugin,
  drawSelection,
  highlightActiveLine,
  keymap,
  lineNumbers,
} from '@codemirror/view'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { HighlightStyle, syntaxHighlighting, syntaxTree } from '@codemirror/language'
import { markdown, markdownLanguage } from '@codemirror/lang-markdown'
import { tags as hlTags } from '@lezer/highlight'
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
    const { useMemo, useEffect, useRef, useState } = React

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

    // -------------------------------------------------------------- headings

    /** `## text` / `### text`, up to three spaces of indent. */
    const HEADING = /^ {0,3}(#{1,6})[ \t]+(.*?)[ \t]*#*[ \t]*$/

    /** Heading text as a reader should see it: links and emphasis stripped. */
    function plainHeadingText(source) {
      return source
        .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
        .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/[`*_~]/g, '')
        .trim()
    }

    /**
     * The outline, built from MARKDOWN runs only.
     *
     * Heading tags inside a marked HTML block belong to the widget, not to the
     * note — the note treats that block as one opaque object, so it contributes
     * no entries and cannot be jumped to. Fenced code is skipped too, so a
     * `# comment` inside a shell snippet is not a heading.
     *
     * @param blocks - the split document.
     * @returns `{ level, text }` in document order, H1 through H6.
     */
    function extractHeadings(blocks) {
      const out = []
      for (const block of blocks) {
        if (block.kind !== 'markdown') continue
        let fence = null
        for (const line of block.text.split('\n')) {
          if (fence !== null) {
            const closer = new RegExp('^[ \\t]*' + (fence.ch === '`' ? '`' : '~') + '{' + fence.len + ',}[ \\t]*$')
            if (closer.test(line)) fence = null
            continue
          }
          const open = FENCE_OPEN.exec(line)
          if (open !== null) {
            fence = { ch: open[1][0], len: open[1].length }
            continue
          }
          const match = HEADING.exec(line)
          if (match === null) continue
          const level = match[1].length
          const text = plainHeadingText(match[2])
          if (text !== '') out.push({ level, text })
        }
      }
      return out
    }

    /**
     * Whether the note opens a ```mermaid fence.
     *
     * This viewer renders markdown through the shared `MarkdownText`, which has
     * no Mermaid — so a note that needs both a widget and a diagram is handed
     * back to the shipped viewer instead of degrading the diagram to a code
     * block.
     * @param text - the note source.
     * @returns true when a mermaid fence opens outside another fence.
     */
    function containsMermaidFence(text) {
      let fence = null
      for (const line of text.split('\n')) {
        if (fence !== null) {
          const closer = new RegExp('^[ \\t]*' + (fence.ch === '`' ? '`' : '~') + '{' + fence.len + ',}[ \\t]*$')
          if (closer.test(line)) fence = null
          continue
        }
        const open = FENCE_OPEN.exec(line)
        if (open === null) continue
        fence = { ch: open[1][0], len: open[1].length }
        const info = line.slice(open[0].length).trim().split(/\s+/)[0].toLowerCase()
        if (info === 'mermaid') return true
      }
      return false
    }

    // ----------------------------------------------------------- frontmatter

    /**
     * Split a leading YAML frontmatter block off the note.
     *
     * The preview shows the metadata as a compact panel and renders only the
     * body; the editor and the save path still use the whole text, so nothing
     * about the file changes.
     *
     * @param text - the note source.
     * @returns `{ meta, body }`, with `meta` null when there is no block.
     */
    function splitFrontmatter(text) {
      const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text)
      if (match === null) return { meta: null, body: text }
      const entries = []
      for (const line of match[1].split('\n')) {
        const item = /^\s*-\s+(.*)$/.exec(line)
        if (item !== null && entries.length > 0) {
          const last = entries[entries.length - 1]
          last.values.push(unquote(item[1]))
          last.kind = 'list'
          continue
        }
        const pair = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line)
        if (pair === null) continue
        const raw = pair[2].trim()
        if (raw === '') {
          entries.push({ key: pair[1], values: [], kind: 'list' })
          continue
        }
        if (raw.startsWith('[') && raw.endsWith(']')) {
          entries.push({
            key: pair[1],
            values: raw.slice(1, -1).split(',').map((part) => unquote(part.trim())).filter((part) => part !== ''),
            kind: 'list',
          })
          continue
        }
        entries.push({ key: pair[1], values: [unquote(raw)], kind: 'scalar' })
      }
      const kept = entries.filter((entry) => entry.kind === 'scalar' ? entry.values.length > 0 : entry.values.length > 0)
      return {
        meta: kept.length === 0 ? null : kept,
        body: text.slice(match[0].length),
      }
    }

    /** Strip one layer of matching quotes from a YAML scalar. */
    function unquote(value) {
      const text = String(value).trim()
      if (text.length >= 2 && ((text.startsWith('"') && text.endsWith('"'))
        || (text.startsWith("'") && text.endsWith("'")))) {
        return text.slice(1, -1)
      }
      return text
    }

    // ---------------------------------------------------------------- slugs

    /**
     * GitHub-style heading slug: lowercase, punctuation dropped, spaces to
     * hyphens. CJK survives, which is what an author writing `#中文标题` expects.
     * @param text - heading text without markdown markers.
     * @returns the slug.
     */
    function slugify(text) {
      return String(text)
        .toLowerCase()
        .trim()
        .replace(/[`*_~[\]()]/g, '')
        .replace(/[^\p{L}\p{N}\s-]/gu, '')
        .replace(/\s+/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-+|-+$/g, '')
    }

    /**
     * One unique slug per heading, in document order. Duplicates get `-1`, `-2`
     * the way GitHub does, so an in-note link still lands where it is written.
     * @param headings - `{ level, text }` list.
     * @returns the slugs, index-aligned with `headings`.
     */
    function assignSlugs(headings) {
      const seen = Object.create(null)
      return headings.map((heading) => {
        const base = slugify(heading.text)
        const count = seen[base] === undefined ? 0 : seen[base] + 1
        seen[base] = count
        return count === 0 ? base : base + '-' + count
      })
    }


    /**
     * Which heading a fragment points at, forgiving case.
     *
     * Ids are the GitHub slug (`agent-loop`), but a hand-written link is often
     * `#Agent-Loop`, and fragment matching is case-sensitive. Try the raw
     * fragment first, then the slugified form.
     *
     * @param slugs - heading slugs, document order.
     * @param fragment - the part after `#`.
     * @returns the index into `slugs`, or -1.
     */
    function findSlug(slugs, fragment) {
      const raw = String(fragment)
      const direct = slugs.indexOf(raw)
      if (direct !== -1) return direct
      const wanted = slugify(raw)
      return wanted === '' ? -1 : slugs.indexOf(wanted)
    }

    /** Private scheme that survives the host markdown renderer (see below). */
    const ANCHOR_SCHEME = 'dshembed:'

    /**
     * The host's markdown renderer only emits an `<a>` for a real URL: a
     * hash-only destination (`#agent-loop`) fails its URL parse and the link
     * degrades to plain text, so nothing can style it or catch the click.
     *
     * Rewrite those destinations to a private scheme the renderer keeps, so the
     * link survives as an anchor; the click handler turns it back into a
     * fragment. Nothing is written to the file.
     *
     * @param text - one markdown block.
     * @param slugs - the heading slugs this note actually has.
     * @returns the block with in-note links rewritten.
     */
    function markAnchorLinks(text, slugs) {
      if (slugs.length === 0 || text.indexOf('](#') === -1) return text
      const known = new Set(slugs)
      const lines = text.split('\n')
      let fence = null
      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i]
        const marker = /^\s*(`{3,}|~{3,})/.exec(line)
        if (fence !== null) {
          if (marker !== null && marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = null
          continue
        }
        if (marker !== null) {
          fence = marker[1]
          continue
        }
        if (line.indexOf('](#') === -1) continue
        lines[i] = line.replace(/\]\(#([^)\s]+)\)/g, (whole, fragment) => {
          let decoded = fragment
          try {
            decoded = decodeURIComponent(fragment)
          } catch {
            /* keep the raw fragment when it is not valid percent encoding */
          }
          const hit = known.has(decoded) || known.has(slugify(decoded))
          return hit ? '](' + ANCHOR_SCHEME + fragment + ')' : whole
        })
      }
      return lines.join('\n')
    }
    // ---------------------------------------------------------------- editor

    /**
     * Heading positions in the SOURCE text, so the editor outline can put the
     * caret on the right line. Fenced code is skipped, exactly like the
     * preview outline skips it.
     *
     * @param text - the whole note, frontmatter included.
     * @returns `{ level, text, offset }[]`, in document order.
     */
    function headingOffsets(text) {
      const out = []
      let fence = null
      let offset = 0
      for (const line of text.split('\n')) {
        const marker = /^\s*(`{3,}|~{3,})/.exec(line)
        if (fence !== null) {
          if (marker !== null && marker[1][0] === fence[0] && marker[1].length >= fence.length) fence = null
        } else if (marker !== null) {
          fence = marker[1]
        } else {
          const match = /^(#{1,6})\s+(.*)$/.exec(line)
          if (match !== null && match[2].trim() !== '') {
            out.push({ level: match[1].length, text: match[2].trim(), offset })
          }
        }
        offset += line.length + 1
      }
      return out
    }

    const EDITOR_THEME = EditorView.theme({
      '&': { backgroundColor: 'transparent', color: '#d6d6d6', fontSize: '13px', height: '100%' },
      '.cm-scroller': {
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
        lineHeight: '1.7',
        overflow: 'auto',
      },
      '.cm-content': { padding: '10px 4px 40px', caretColor: '#e8b34b' },
      '.cm-line': { padding: '0 2px' },
      '.cm-gutters': { backgroundColor: 'transparent', color: '#4a4a4a', border: 'none' },
      '.cm-activeLine': { backgroundColor: 'rgba(255, 255, 255, .035)' },
      '.cm-activeLineGutter': { backgroundColor: 'transparent', color: '#8a8a8a' },
      '.cm-cursor': { borderLeftColor: '#e8b34b', borderLeftWidth: '2px' },
      '&.cm-focused': { outline: 'none' },
      // Selection needs three rules, not one selector list: CodeMirror draws it
      // with divs (`drawSelection`) and also falls back to the native selection,
      // and its base theme paints those divs light lavender.
      '.cm-selectionBackground': { backgroundColor: 'rgba(232, 179, 75, .32)' },
      '&.cm-focused .cm-selectionBackground': { backgroundColor: 'rgba(232, 179, 75, .40)' },
      '.cm-content ::selection, .cm-line ::selection': {
        backgroundColor: 'rgba(232, 179, 75, .38)',
        color: '#fff7e6',
      },
    })

    const EDITOR_HIGHLIGHT = HighlightStyle.define([
      { tag: hlTags.heading1, color: '#f0c878', fontWeight: '700', fontSize: '1.45em' },
      { tag: hlTags.heading2, color: '#f0c878', fontWeight: '700', fontSize: '1.25em' },
      { tag: hlTags.heading3, color: '#e6c98a', fontWeight: '600', fontSize: '1.1em' },
      { tag: [hlTags.heading4, hlTags.heading5, hlTags.heading6], color: '#d9c08a', fontWeight: '600' },
      { tag: hlTags.strong, color: '#ffffff', fontWeight: '700' },
      { tag: hlTags.emphasis, color: '#dcdcdc', fontStyle: 'italic' },
      { tag: hlTags.strikethrough, color: '#8a8a8a', textDecoration: 'line-through' },
      { tag: hlTags.link, color: '#6cb6ff', textDecoration: 'underline' },
      { tag: hlTags.url, color: '#6a8fbf' },
      { tag: hlTags.monospace, color: '#f0c878', backgroundColor: 'rgba(232, 179, 75, .09)' },
      { tag: hlTags.quote, color: '#9a9a9a', fontStyle: 'italic' },
      { tag: [hlTags.meta, hlTags.processingInstruction], color: '#6a6a6a' },
      { tag: hlTags.keyword, color: '#e8b34b' },
      { tag: hlTags.string, color: '#9ecb8a' },
      { tag: hlTags.comment, color: '#6a6a6a', fontStyle: 'italic' },
    ])

    /**
     * Hide the markdown punctuation on lines the caret is not on, so a note
     * reads like the rendered page while staying plain source underneath.
     *
     * Only the unambiguous markers are hidden (heading hashes, blockquote
     * arrow, `**`/`__`, inline-code backticks): hiding single `*`/`_` would
     * misread arithmetic and snake_case.
     *
     * @param view - the editor view whose visible lines to decorate.
     * @returns the decoration set.
     */
    function markDecorations(view) {
      const out = []
      const { state } = view
      const selection = state.selection
      const tree = syntaxTree(state)
      for (const range of view.visibleRanges) {
        let pos = range.from
        while (pos <= range.to) {
          const line = state.doc.lineAt(pos)
          const node = tree.resolveInner(line.from + 1, 1)
          let inCode = false
          for (let current = node; current !== null; current = current.parent) {
            if (/Fenced|CodeBlock|CodeText|InlineCode/u.test(current.name)) {
              inCode = true
              break
            }
          }
          const touched = selection.ranges.some((entry) => entry.from <= line.to && entry.to >= line.from)
          if (!inCode && !touched) {
            const hide = (index, length) => {
              if (length > 0) out.push(Decoration.replace({}).range(line.from + index, line.from + index + length))
            }
            const text = line.text
            const heading = /^(#{1,6})\s+/u.exec(text)
            if (heading !== null) {
              hide(0, heading[0].length)
            } else {
              const quote = /^>\s+/u.exec(text)
              if (quote !== null) hide(0, quote[0].length)
            }
            for (const match of text.matchAll(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/gu)) {
              hide(match.index, 2)
              hide(match.index + match[0].length - 2, 2)
            }
            for (const match of text.matchAll(/`([^`\n]+)`/gu)) {
              hide(match.index, 1)
              hide(match.index + match[0].length - 1, 1)
            }
          }
          pos = line.to + 1
        }
      }
      return Decoration.set(out, true)
    }

    const FADE_MARKS = ViewPlugin.fromClass(class {
      constructor(view) {
        this.decorations = markDecorations(view)
      }

      update(update) {
        if (update.docChanged || update.selectionSet || update.viewportChanged) {
          this.decorations = markDecorations(update.view)
        }
      }
    }, { decorations: (plugin) => plugin.decorations })

    /**
     * The markdown source editor: CodeMirror 6 with a markdown grammar, a theme
     * matched to the sidebar, and markers that fade on lines the caret left.
     *
     * @param props - `{ value, onChange, onSave, jump }`, where `jump` is
     * `{ offset, nonce }` (a new nonce means "scroll there").
     */
    function MarkdownEditor(props) {
      const hostRef = useRef(null)
      const viewRef = useRef(null)
      const quiet = useRef(false)
      const changeRef = useRef(props.onChange)
      const saveRef = useRef(props.onSave)
      changeRef.current = props.onChange
      saveRef.current = props.onSave

      useEffect(() => {
        const parent = hostRef.current
        if (parent === null || parent === undefined) return undefined
        const view = new EditorView({
          parent,
          state: EditorState.create({
            doc: typeof props.value === 'string' ? props.value : '',
            extensions: [
              lineNumbers(),
              history(),
              drawSelection(),
              highlightActiveLine(),
              EditorView.lineWrapping,
              keymap.of([
                { key: 'Mod-s', run: () => { saveRef.current(); return true } },
                ...defaultKeymap,
                ...historyKeymap,
                indentWithTab,
              ]),
              markdown({ base: markdownLanguage }),
              syntaxHighlighting(EDITOR_HIGHLIGHT),
              FADE_MARKS,
              EDITOR_THEME,
              EditorView.updateListener.of((update) => {
                if (!update.docChanged || quiet.current) return
                changeRef.current(update.state.doc.toString())
              }),
            ],
          }),
        })
        viewRef.current = view
        return () => {
          view.destroy()
          viewRef.current = null
        }
      }, [])

      // The draft can change from outside (switching files, saving); mirror it
      // in without echoing it straight back through onChange.
      useEffect(() => {
        const view = viewRef.current
        if (view === null) return
        const current = view.state.doc.toString()
        if (current === props.value) return
        quiet.current = true
        view.dispatch({ changes: { from: 0, to: current.length, insert: props.value } })
        quiet.current = false
      }, [props.value])

      // Outline click: put the caret on the heading and scroll it to the top.
      useEffect(() => {
        const view = viewRef.current
        const jump = props.jump
        if (view === null || jump === null || jump === undefined) return
        const offset = Math.max(0, Math.min(jump.offset, view.state.doc.length))
        view.dispatch({
          selection: { anchor: offset },
          effects: EditorView.scrollIntoView(offset, { y: 'start' }),
        })
        view.focus()
      }, [props.jump])

      return h('div', { ref: hostRef, className: 'dsh-md-embed__cm' })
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

    const STYLES = [
      '.dsh-md-embed__host{display:flex;flex-direction:column;flex:1 1 auto;min-height:0;position:relative}',
      '.dsh-md-embed__bar{display:flex;justify-content:flex-end;gap:6px;padding:6px 10px 0;flex:0 0 auto}',
      '.dsh-md-embed__tocbtn{font:inherit;font-size:11px;line-height:1;padding:4px 9px;cursor:pointer;',
      'color:var(--dsw-alias-text-secondary,#b8b8b8);background:transparent;',
      'border:1px solid var(--dsw-alias-border-neutral,#3a3a3a);border-radius:4px}',
      '.dsh-md-embed__tocbtn:hover{color:var(--dsw-alias-text-primary,#eee);border-color:#555}',
      '.dsh-md-embed__tocbtn[aria-expanded="true"]{color:#e8b34b;border-color:#7a6226}',
      '.dsh-md-embed__pop{position:absolute;top:34px;right:10px;z-index:30;min-width:170px;max-width:min(260px,80%);',
      'max-height:min(60%,320px);overflow-y:auto;padding:4px;border-radius:6px;',
      'background:var(--dsw-alias-bg-elevated,#1c1c1c);border:1px solid var(--dsw-alias-border-neutral,#3a3a3a);',
      'box-shadow:0 8px 24px rgba(0,0,0,.45)}',
      '.dsh-md-embed__toc{margin:0;padding:0;list-style:none}',
      '.dsh-md-embed__tocitem{display:block;width:100%;text-align:left;font:inherit;font-size:12px;line-height:1.45;',
      'padding:4px 8px;border:0;border-radius:4px;background:transparent;cursor:pointer;',
      'color:var(--dsw-alias-text-secondary,#b8b8b8);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.dsh-md-embed__tocitem:hover{background:rgba(255,255,255,.06);color:#eee}',
      '.dsh-md-embed__tocitem--active{color:#e8b34b}',
      '.dsh-md-embed__scrim{backdrop-filter:blur(2px)}',
      '.dsh-md-embed__close{font:inherit;font-size:12px;line-height:1;padding:6px 12px;cursor:pointer;',
      'color:#eee;background:#232323;border:1px solid #4a4a4a;border-radius:4px}',
      '.dsh-md-embed__editor{flex:1 1 auto;min-height:0;width:100%;box-sizing:border-box;resize:none;border:0;',
      'outline:none;background:transparent;padding:8px 16px 24px;tab-size:2;white-space:pre-wrap;',
      'overflow-wrap:break-word;overflow-y:auto;font:12.5px/1.7 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;',
      'color:var(--dsw-alias-text-secondary,#c9c9c9)}',
      '.dsh-md-embed__scroll{flex:1 1 auto;min-height:0;overflow-y:auto;overflow-x:hidden;box-sizing:border-box;',
      'padding:6px 18px 32px;display:flex;flex-direction:column;gap:12px}',
      '.dsh-md-embed__frame{display:block;width:100%;border:1px solid var(--dsw-alias-border-neutral,#333);',
      'border-radius:6px;background:#121212}',
      '.dsh-md-embed__note{margin:0;font-size:11px;line-height:1.5;color:var(--dsw-alias-text-tertiary,#8a8a8a);',
      'letter-spacing:.2px}',
      '.dsh-md-embed__cm{flex:1 1 auto;min-height:0;display:flex;overflow:hidden}',
      '.dsh-md-embed__cm > .cm-editor{flex:1 1 auto;min-width:0}',
      '.dsh-md-embed__cm .cm-selectionBackground{background-color:rgba(232,179,75,.32)!important}',
      '.dsh-md-embed__cm .cm-editor.cm-focused .cm-selectionBackground{background-color:rgba(232,179,75,.42)!important}',
      '.dsh-md-embed__cm .cm-editor ::selection{background-color:rgba(232,179,75,.40)!important;color:#fff7e6!important}',
      '.dsh-md-embed__cm .cm-editor .cm-content{color:#d6d6d6}',      '.dsh-md-embed__cm .cm-editor.cm-focused{outline:none}',
      '.dsh-md-embed__meta{margin:0 0 2px}',
      '.dsh-md-embed__metabtn{display:block;width:100%;text-align:left;font:inherit;font-size:11.5px;padding:5px 8px;cursor:pointer;color:var(--dsw-alias-text-tertiary,#8a8a8a);background:#191919;border:1px solid #2a2a2a;border-radius:4px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.dsh-md-embed__metabtn:hover{color:#b8b8b8;border-color:#3a3a3a}',
      '.dsh-md-embed__metals{display:grid;grid-template-columns:auto 1fr;gap:3px 12px;margin:6px 0 0;padding:8px 10px;background:#171717;border:1px solid #262626;border-radius:4px}',
      '.dsh-md-embed__metals dt{color:#6f6f6f;font-size:11px;white-space:nowrap}',
      '.dsh-md-embed__metals dd{margin:0;color:#c9c9c9;font-size:11.5px;overflow-wrap:anywhere}',
      '.dsh-md-embed__scroll a[href]{color:#6cb6ff;text-decoration:none;cursor:pointer}',
      '.dsh-md-embed__scroll a[href]:hover{text-decoration:underline}',
      '.dsh-md-embed__raw{margin:0;white-space:pre-wrap;overflow-wrap:break-word;',
      'font:12px/1.65 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;',
      'color:var(--dsw-alias-text-secondary,#b8b8b8)}',
    ].join('')

    // The host hands a viewer a flex COLUMN parent (`.editorMain`) with
    // `min-height: 0` and clips the overflow; a viewer that does not claim the
    // leftover space is simply cut off with no way to scroll. So the viewer's
    // own frame is a full-height column, and the content row inside it owns the
    // overflow (the row above it is the outline button).
    const HOST_STYLE = {
      display: 'flex',
      flexDirection: 'column',
      flex: '1 1 auto',
      minHeight: 0,
      position: 'relative',
    }
    const SCROLL_STYLE = {
      flex: '1 1 auto',
      minHeight: 0,
      overflowY: 'auto',
      overflowX: 'hidden',
      padding: '6px 18px 32px',
    }

    /**
     * Message protocol between a widget and this viewer.
     *
     * A widget runs in a sandboxed iframe, so it cannot escape its own box or
     * learn how tall it really is. It asks; the viewer is the only one that can
     * do something about it.
     *
     * - `{ source: 'dsh-embed', type: 'expand' }` — open the widget full-size.
     * - `{ source: 'dsh-embed', type: 'height', value: 520 }` — request a height
     *   (80–4000 px), which is how a widget stops scrolling inside its own box.
     *
     * Only a message whose `event.source` is one of OUR frames is honoured, so
     * nothing else on the page can drive this viewer.
     */
    const MESSAGE_SOURCE = 'dsh-embed'
    /** Above the app shell chrome; the overlay is a deliberate takeover. */
    const EXPANDED_Z = 2147483000

    function parseEmbedMessage(data) {
      if (data === null || typeof data !== 'object') return null
      if (data.source !== MESSAGE_SOURCE) return null
      if (data.type === 'expand') return { type: 'expand' }
      if (data.type === 'collapse') return { type: 'collapse' }
      if (data.type === 'height') {
        const value = Number(data.value)
        if (!Number.isFinite(value)) return null
        return { type: 'height', value: Math.min(4000, Math.max(80, Math.round(value))) }
      }
      return null
    }

    const EXPANDED_FRAME_STYLE = {
      position: 'fixed',
      left: '50%',
      top: '50%',
      transform: 'translate(-50%, -50%)',
      width: 'min(1200px, calc(100vw - 56px))',
      height: 'calc(100vh - 80px)',
      zIndex: EXPANDED_Z + 1,
      display: 'block',
      border: '1px solid var(--dsw-alias-border-neutral,#3a3a3a)',
      borderRadius: '8px',
      background: '#121212',
      boxShadow: '0 24px 64px rgba(0,0,0,.6)',
    }

    /**
     * Expanded geometry: as tall as the widget asked for, capped by the
     * viewport. A small diagram then sits in a modest panel instead of a
     * stretched full-screen box, and a big one still scrolls at the cap.
     * @param reported - the widget's last height message, if any.
     * @returns the fixed-position style.
     */
    function expandedFrameStyle(reported) {
      if (!Number.isFinite(reported)) return EXPANDED_FRAME_STYLE
      return Object.assign({}, EXPANDED_FRAME_STYLE, {
        height: 'min(' + Math.ceil(reported) + 'px, calc(100vh - 80px))',
      })
    }

    function EmbedFrame(props) {
      const style = props.expanded === true
        ? expandedFrameStyle(props.reported)
        : {
          display: 'block',
          width: '100%',
          height: props.height + 'px',
          flex: '0 0 auto',
          border: '1px solid var(--dsw-alias-border-neutral,#333)',
          borderRadius: '6px',
          background: '#121212',
        }
      return h('iframe', {
        className: 'dsh-md-embed__frame',
        title: '内嵌 HTML 片段',
        sandbox: 'allow-scripts',
        srcDoc: srcDocFor(props.html),
        loading: 'lazy',
        ref: props.frameRef,
        style,
      })
    }

    /**
     * The viewer that should render a note we do not take over.
     *
     * This repeats the host's own `matchFileViewer` rules — priority desc,
     * extension match (a catch-all matches everything), and **disabled viewers
     * skipped** — because `getFileViewers()` returns disabled ones too. Calling
     * a disabled viewer directly would make "turn the Markdown preview off"
     * do nothing at all.
     *
     * @param ctx - the client plugin context.
     * @param exts - the file's lowercase extensions, dotless.
     * @returns the highest-priority enabled match, or null.
     */
    function findEnabledViewer(ctx, exts) {
      try {
        const service = ctx.get('betterSidebar')
        if (service === null || service === undefined) return null
        const enabled = typeof service.isViewerEnabled === 'function'
          ? (id) => service.isViewerEnabled(id) !== false
          : () => true
        const viewers = typeof service.getFileViewers === 'function' ? service.getFileViewers() : []
        const candidates = viewers
          .filter((viewer) => viewer.id !== VIEWER_ID && enabled(viewer.id))
          .filter((viewer) => viewer.exts.length === 0 || exts.some((ext) => viewer.exts.includes(ext)))
          .sort((left, right) => (right.priority ?? 0) - (left.priority ?? 0))
        return candidates[0] ?? null
      } catch {
        /* the service may not be up yet; the notice below covers it */
      }
      return null
    }

    function Notice(props) {
      return h('p', { className: 'dsh-md-embed__note', style: { padding: '8px 2px' } }, props.text)
    }

    /**
     * The frontmatter panel: one collapsed line by default, a field list when
     * opened. It never edits the file — the editor shows the real YAML.
     */
    function MetaPanel(props) {
      const [open, setOpen] = useState(false)
      const entries = props.entries
      const summary = entries
        .slice(0, 3)
        .map((entry) => entry.values.join(' · '))
        .join('   ')
      const rows = []
      for (const entry of entries) {
        rows.push(h('dt', { key: 'k-' + entry.key }, entry.key))
        rows.push(h('dd', { key: 'v-' + entry.key }, entry.values.join(' · ')))
      }
      return h('div', { className: 'dsh-md-embed__meta' }, [
        h('button', {
          key: 'head',
          type: 'button',
          className: 'dsh-md-embed__metabtn',
          'aria-expanded': open ? 'true' : 'false',
          title: summary,
          onClick: () => setOpen(!open),
        }, (open ? '▾ 属性 ' : '▸ 属性 ') + (summary === '' ? '' : '· ' + summary)),
        open ? h('dl', { key: 'list', className: 'dsh-md-embed__metals' }, rows) : null,
      ])
    }

    /**
     * Build the sidebar write request for one draft.
     *
     * Pure so the encoding is testable: the session, the note's path, the
     * session cwd when known, and the mtime baseline the draft was based on
     * (the host refuses with `fs-conflict` when the file moved on).
     *
     * @param args - write inputs.
     * @returns the URL and fetch init.
     */
    function writeRequest(args) {
      const params = new URLSearchParams({
        sessionId: String(args.scope?.sessionId ?? ''),
        path: String(args.path ?? ''),
      })
      if (args.scope?.cwd) params.set('cwd', args.scope.cwd)
      if (args.baselineMtime !== null && args.baselineMtime !== undefined) {
        params.set('expectedMtimeMs', String(args.baselineMtime))
      }
      return {
        url: routeUrl('sidebar/write?' + params.toString()),
        init: {
          method: 'POST',
          headers: { 'content-type': 'text/plain; charset=utf-8' },
          body: args.text,
        },
      }
    }
    /**
     * Resolve one host route under the page's own directory. A leading slash
     * would pin the request to the origin root and break a GUI served behind a
     * reverse-proxy prefix, so it is stripped before resolution.
     * @param path - route path, with or without a leading slash.
     * @returns the absolute URL.
     */
    function routeUrl(path) {
      const base = new URL(document.baseURI)
      base.search = ''
      base.hash = ''
      if (!base.pathname.endsWith('/')) base.pathname += '/'
      return new URL(path.replace(/^\/+/, ''), base.href)
    }

    function Viewer(props) {
      const content = typeof props.content === 'string' ? props.content : ''
      // Preview and outline both read the DRAFT, not the file on disk: typing
      // and then switching to 预览 shows the new content without saving first.
      const [draft, setDraft] = useState(content)
      const doc = useMemo(() => splitFrontmatter(draft), [draft])
      const blocks = useMemo(
        () => (doc.body.indexOf('<!--') === -1 ? null : splitDocument(doc.body)),
        [doc],
      )
      const embeds = blocks === null ? [] : blocks.filter((block) => block.kind === 'embed')
      // Whether this FILE carries a widget. Read from both the disk text and the
      // draft, and then kept true for the rest of the file's visit: a half-typed
      // ``` fence swallows every marker for a keystroke, and flipping the view
      // mid-edit would unmount the editor and throw the unsaved draft away.
      const diskEmbeds = useMemo(
        () => content.indexOf('<!--') !== -1
          && splitDocument(content).some((block) => block.kind === 'embed'),
        [content],
      )
      const takeoverRef = useRef(null)
      if (takeoverRef.current === null || takeoverRef.current.path !== props.path) {
        takeoverRef.current = { path: props.path, on: false }
      }
      if (diskEmbeds || embeds.length > 0) takeoverRef.current.on = true
      const hasEmbeds = takeoverRef.current.on
      // A note that carries both a widget and a Mermaid fence is handed back to
      // the shipped renderer: this plugin has no Mermaid, and silently turning
      // the diagram into a code block would corrupt the note. Read from the disk
      // text for the same reason: the decision must not move while typing.
      const mermaid = useMemo(
        () => (diskEmbeds || embeds.length > 0 ? containsMermaidFence(content) : false),
        [content, diskEmbeds],
      )
      const takeOver = hasEmbeds && !mermaid
      const headings = useMemo(() => (blocks === null ? [] : extractHeadings(blocks)), [blocks])
      const slugs = useMemo(() => assignSlugs(headings), [headings])

      // The host's merged header owns the chrome: it shows 预览 / 编辑 from
      // `modes`, a dirty dot from `dirty`, the save (✓) button from
      // `editable`, and its 已保存 text from `saveState`. Reporting them
      // truthfully is all it takes to get the shipped viewer's affordances.
      const [mode, setMode] = useState('preview')
      const [tocOpen, setTocOpen] = useState(false)
      const [jump, setJump] = useState(null)
      const [activeIndex, setActiveIndex] = useState(0)
      const [savedText, setSavedText] = useState(content)
      const [saveState, setSaveState] = useState('idle')
      const [saveError, setSaveError] = useState(null)
      const [baselineMtime, setBaselineMtime] = useState(
        typeof props.mtimeMs === 'number' ? props.mtimeMs : null,
      )
      const hostRef = useRef(null)
      const scrollRef = useRef(null)
      const frameRefs = useRef(new Map())
      const [expandedIndex, setExpandedIndex] = useState(null)
      const [heights, setHeights] = useState({})
      const dirty = draft !== savedText

      // Another file can land in this same component instance: reset the draft.
      useEffect(() => {
        setMode('preview')
        setDraft(content)
        setSavedText(content)
        setSaveState('idle')
        setSaveError(null)
        setBaselineMtime(typeof props.mtimeMs === 'number' ? props.mtimeMs : null)
      }, [props.path])

      // The file moved on disk (a reload, or an edit made elsewhere): adopt it
      // as the new baseline, unless the reader has unsaved typing of their own.
      useEffect(() => {
        if (content === savedText) return
        setSavedText(content)
        if (!dirty) setDraft(content)
      }, [content])

      /**
       * Write the draft through the sidebar's own `sidebar/write` route.
       *
       * That route is the plugin's, not a public DSH API — it is the only file
       * write this client can reach, so it is used deliberately and any failure
       * stays visible in the pane instead of looking like a silent save.
       */
      const save = async () => {
        if (draft === savedText || saveState === 'saving') return
        setSaveState('saving')
        setSaveError(null)
        try {
          const request = writeRequest({
            scope: props.scope,
            path: props.path,
            baselineMtime,
            text: draft,
          })
          const response = await fetch(request.url, request.init)
          const payload = await response.json().catch(() => null)
          if (!response.ok || payload === null || payload.ok !== true) {
            throw new Error(payload?.error?.message ?? ('HTTP ' + response.status))
          }
          const value = payload.value ?? {}
          if (typeof value.mtimeMs === 'number') setBaselineMtime(value.mtimeMs)
          setSavedText(draft)
          setSaveState('saved')
          setTimeout(() => setSaveState((current) => (current === 'saved' ? 'idle' : current)), 1600)
        } catch (error) {
          setSaveState('failed')
          setSaveError(error instanceof Error ? error.message : String(error))
        }
      }

      useEffect(() => {
        if (!takeOver || typeof props.onToolbarState !== 'function') return
        props.onToolbarState({
          modes: true,
          mode: mode === 'edit' ? 'edit' : 'preview',
          dirty,
          // The ✓ button only makes sense while the source is open.
          editable: mode === 'edit',
          saveState,
        })
      })
      useEffect(() => {
        if (!takeOver || typeof props.onToolbarControls !== 'function') return
        props.onToolbarControls({
          setMode: (next) => { setMode(next === 'edit' ? 'edit' : 'preview') },
          save: () => { void save() },
        })
      })

      // Widget → viewer messages. A sandboxed frame cannot grow itself or leave
      // its box, so it asks; this is the only listener that may act on it, and
      // it acts only for frames it owns.
      useEffect(() => {
        if (!takeOver) return undefined
        const onMessage = (event) => {
          const message = parseEmbedMessage(event.data)
          if (message === null) return
          let hit = null
          for (const [index, node] of frameRefs.current) {
            if (node !== null && node !== undefined && node.contentWindow === event.source) {
              hit = index
              break
            }
          }
          if (hit === null) return
          if (message.type === 'collapse') setExpandedIndex(null)
          else if (message.type === 'expand') setExpandedIndex(hit)
          else setHeights((current) => Object.assign({}, current, { [hit]: message.value }))
        }
        window.addEventListener('message', onMessage)
        return () => window.removeEventListener('message', onMessage)
      }, [takeOver])

      // Tell every frame whether IT is the expanded one, so a widget can flip
      // its own "放大 / 缩小" label without guessing.
      useEffect(() => {
        for (const [index, node] of frameRefs.current) {
          const target = node === null || node === undefined ? undefined : node.contentWindow
          if (target === null || target === undefined || typeof target.postMessage !== 'function') continue
          try {
            target.postMessage({ source: MESSAGE_SOURCE, type: 'expanded', value: index === expandedIndex }, '*')
          } catch {
            /* a frame that navigated away cannot be reached; nothing to do */
          }
        }
      }, [expandedIndex])

      // Escape closes the takeover. Capture phase so a widget that also listens
      // for Escape still gets its own key.
      useEffect(() => {
        if (expandedIndex === null) return undefined
        const onKey = (event) => { if (event.key === 'Escape') setExpandedIndex(null) }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [expandedIndex])

      // Editing can delete the expanded block; drop the takeover then.
      useEffect(() => {
        if (expandedIndex === null) return
        const block = blocks === null ? undefined : blocks[expandedIndex]
        if (block === undefined || block.kind !== 'embed') setExpandedIndex(null)
      }, [blocks, expandedIndex])

      // Give the rendered headings the ids an in-note link expects.
      // `MarkdownText` emits plain <hN> elements without ids, so `[x](#slug)`
      // would otherwise scroll nothing at all.
      useEffect(() => {
        const scroller = scrollRef.current
        if (scroller === null || mode === 'edit') return
        const nodes = scroller.querySelectorAll('h1, h2, h3, h4, h5, h6')
        for (let i = 0; i < nodes.length && i < slugs.length; i += 1) {
          if (slugs[i] !== '') nodes[i].id = slugs[i]
        }
      }, [slugs, mode, content])

      /**
       * Resolve an in-page fragment to the element it names.
       *
       * The id we assign is the GitHub slug (`agent-loop`), but authors write
       * links by hand and capitalise them (`#Agent-Loop`); ids are matched
       * case-sensitively, so fall back to slugifying the fragment and matching
       * that. Nothing found means the click was not an in-page link at all.
       */
      const resolveFragment = (fragment) => {
        const scroller = scrollRef.current
        if (scroller === null) return null
        const direct = scroller.querySelector('[id="' + fragment.replace(/"/g, '\\"') + '"]')
        if (direct !== null) return direct
        const index = findSlug(slugs, fragment)
        if (index === -1) return null
        const nodes = scroller.querySelectorAll('h1, h2, h3, h4, h5, h6')
        return index < nodes.length ? nodes[index] : null
      }

      // A native capture listener rather than a React prop: the rendered body
      // comes from the host's markdown component, and a host handler must not
      // race ours.
      useEffect(() => {
        const scroller = scrollRef.current
        if (scroller === null || mode === 'edit') return undefined
        const onClick = (event) => {
          const node = event.target
          const anchor = node !== null && typeof node.closest === 'function'
            ? node.closest('a')
            : null
          if (anchor === null) return
          const href = String(anchor.getAttribute('href') || '')
          let fragment = ''
          if (href.startsWith(ANCHOR_SCHEME)) {
            fragment = href.slice(ANCHOR_SCHEME.length)
          } else if (href.startsWith('#')) {
            fragment = href.slice(1)
          } else if (/^https?:|^file:/.test(href) && typeof window !== 'undefined') {
            const url = new URL(href, window.location.href)
            if (url.pathname === window.location.pathname && url.hash.length > 1) {
              fragment = url.hash.slice(1)
            }
          }
          if (fragment === '') return
          let decoded = fragment
          try {
            decoded = decodeURIComponent(fragment)
          } catch {
            /* a malformed escape is not a link to here; keep it raw */
          }
          const match = resolveFragment(decoded)
          if (match === null) return
          event.preventDefault()
          event.stopPropagation()
          const top = match.getBoundingClientRect().top
            - scroller.getBoundingClientRect().top
            + scroller.scrollTop
            - 6
          if (typeof scroller.scrollTo === 'function') scroller.scrollTo({ top, behavior: 'smooth' })
          else scroller.scrollTop = top
        }
        scroller.addEventListener('click', onClick, true)
        return () => scroller.removeEventListener('click', onClick, true)
      }, [slugs, mode])
      /** Scroll one outline entry into view inside our own scrollport. */
      const jumpTo = (index) => {
        if (mode === 'edit') {
          const heading = editHeadings[index]
          if (heading !== undefined) setJump({ offset: heading.offset, nonce: Date.now() })
          setTocOpen(false)
          return
        }
        const scroller = scrollRef.current
        if (scroller === null) return
        const nodes = scroller.querySelectorAll('h1, h2, h3, h4, h5, h6')
        const node = nodes[index]
        if (node === undefined) return
        const top = node.getBoundingClientRect().top
          - scroller.getBoundingClientRect().top
          + scroller.scrollTop
          - 6
        if (typeof scroller.scrollTo === 'function') scroller.scrollTo({ top, behavior: 'smooth' })
        else scroller.scrollTop = top
        setTocOpen(false)
      }

      // Track which section the reader is in, so the outline shows a current
      // entry the way the shipped preview does. The listener lives on our own
      // scrollport, not the window.
      useEffect(() => {
        if (!hasEmbeds || mode === 'edit') return
        const scroller = scrollRef.current
        if (scroller === null) return
        let frame = 0
        const sync = () => {
          frame = 0
          const nodes = scroller.querySelectorAll('h1, h2, h3, h4, h5, h6')
          const base = scroller.getBoundingClientRect().top
          let next = 0
          for (let i = 0; i < nodes.length; i += 1) {
            if (nodes[i].getBoundingClientRect().top - base <= 28) next = i
          }
          setActiveIndex(next)
        }
        const onScroll = () => { if (frame === 0) frame = requestAnimationFrame(sync) }
        scroller.addEventListener('scroll', onScroll, { passive: true })
        sync()
        return () => {
          scroller.removeEventListener('scroll', onScroll)
          if (frame !== 0) cancelAnimationFrame(frame)
        }
      }, [content, hasEmbeds, mode])

      // Escape or a click outside closes the outline.
      useEffect(() => {
        if (!tocOpen) return undefined
        const onKey = (event) => { if (event.key === 'Escape') setTocOpen(false) }
        const onPointer = (event) => {
          const host = hostRef.current
          if (host !== null && !host.contains(event.target)) setTocOpen(false)
        }
        document.addEventListener('keydown', onKey)
        document.addEventListener('pointerdown', onPointer, true)
        return () => {
          document.removeEventListener('keydown', onKey)
          document.removeEventListener('pointerdown', onPointer, true)
        }
      }, [tocOpen])

      // Nothing to take over — no marker anywhere, or the note needs Mermaid —
      // so hand the file back to the shipped viewer and keep its behaviour.
      //
      // BUILT, not returned, here: every hook below must still run on every
      // render. Returning early skipped the outline hook whenever the decision
      // flipped, which is exactly what React reports as error #300 ("rendered
      // more hooks than during the previous render").
      const delegated = takeOver ? null : (() => {
        const builtin = findEnabledViewer(props.ctx, ['md', 'markdown'])
        if (builtin !== null && typeof builtin.component === 'function') {
          const inner = h(builtin.component, Object.assign({}, props, { viewerId: builtin.id }))
          if (!mermaid) return inner
          return h('div', { className: 'dsh-md-embed__host', style: HOST_STYLE }, [
            h('style', { key: 'style' }, STYLES),
            h('div', {
              key: 'mermaid-note',
              className: 'dsh-md-embed__note',
              style: { padding: '6px 12px 4px' },
            }, '这篇含 Mermaid 图，已切回内置预览（本插件不渲染 Mermaid）。'),
            h('div', { key: 'inner', style: { flex: '1 1 auto', minHeight: 0, display: 'flex' } }, inner),
          ])
        }
        return h(Notice, { text: 'dsh-sidebar-html-in-md：没有找到内置 Markdown 预览器。' })
      })()

      // The editor outline needs source offsets, the preview one needs the
      // rendered elements; same shape, different address space.
      const editHeadings = useMemo(() => (mode === 'edit' ? headingOffsets(draft) : []), [draft, mode])

      // Every hook has run; only now is it safe to hand the file back.
      if (delegated !== null) return delegated

      const outline = mode === 'edit' ? editHeadings : headings
      const showToc = outline.length > 0

      const body = mode === 'edit'
        ? h(MarkdownEditor, {
          key: 'editor',
          value: draft,
          onChange: setDraft,
          onSave: () => { void save() },
          jump,
        })
        : h('div', {
          key: 'scroll',
          ref: scrollRef,
          className: 'dsh-md-embed__scroll',
          style: SCROLL_STYLE,
        },
        [doc.meta === null ? null : h(MetaPanel, { key: 'meta', entries: doc.meta })].concat(
          blocks.map((block, index) => (block.kind === 'embed'
            ? h(EmbedFrame, {
              key: 'embed-' + index,
              html: block.html,
              height: heights[index] === undefined ? block.height : heights[index],
              reported: heights[index],
              expanded: expandedIndex === index,
              frameRef: (node) => {
                if (node === null || node === undefined) frameRefs.current.delete(index)
                else frameRefs.current.set(index, node)
              },
            })
            : (MarkdownText !== null
              ? h(MarkdownText, { key: 'md-' + index, text: markAnchorLinks(block.text, slugs), labels: CODE_LABELS })
              : h('pre', { key: 'md-' + index }, block.text)))),
        ))

      const bar = showToc
        ? h('div', { key: 'bar', className: 'dsh-md-embed__bar' }, [
          h('button', {
            key: 'toc',
            type: 'button',
            className: 'dsh-md-embed__tocbtn',
            'aria-expanded': tocOpen ? 'true' : 'false',
            onClick: () => setTocOpen(!tocOpen),
          }, '目录'),
        ])
        : null

      const pop = showToc && tocOpen
        ? h('div', { key: 'pop', className: 'dsh-md-embed__pop', role: 'menu' }, [
          h('ul', { key: 'list', className: 'dsh-md-embed__toc' }, outline.map((heading, index) => h(
            'li',
            { key: 'toc-' + index },
            h('button', {
              type: 'button',
              role: 'menuitem',
              title: heading.text,
              // One indent step per level, so H1 … H6 read as a tree.
              style: { paddingLeft: (6 + (heading.level - 1) * 12) + 'px' },
              className: 'dsh-md-embed__tocitem'
                + (mode !== 'edit' && index === activeIndex ? ' dsh-md-embed__tocitem--active' : ''),
              onClick: () => jumpTo(index),
            }, heading.text),
          ))),
        ])
        : null

      const saveFailure = saveError === null
        ? null
        : h('div', { key: 'save-error', className: 'dsh-md-embed__note', style: { padding: '0 16px 6px' } },
          '保存失败：' + saveError)

      // The takeover's own chrome: a scrim behind the fixed frame, and a close
      // control above it (the frame itself belongs to the widget).
      const takeover = expandedIndex === null
        ? null
        : h('div', { key: 'takeover' }, [
          h('div', {
            key: 'scrim',
            className: 'dsh-md-embed__scrim',
            style: { position: 'fixed', inset: 0, zIndex: EXPANDED_Z, background: 'rgba(0,0,0,.72)' },
            onClick: () => setExpandedIndex(null),
          }),
          h('button', {
            key: 'close',
            type: 'button',
            className: 'dsh-md-embed__close',
            style: { position: 'fixed', top: '10px', right: '14px', zIndex: EXPANDED_Z + 2 },
            onClick: () => setExpandedIndex(null),
          }, '关闭 · Esc'),
        ])

      return h('div', { className: 'dsh-md-embed__host', ref: hostRef, style: HOST_STYLE }, [
        h('style', { key: 'style' }, STYLES),
        bar,
        saveFailure,
        body,
        pop,
        takeover,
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
      // Test seam only: the host reads the fields above and ignores this one.
      __test: { splitDocument, extractHeadings, writeRequest, containsMermaidFence, parseEmbedMessage, splitFrontmatter, slugify, assignSlugs, findSlug, markAnchorLinks, headingOffsets },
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
