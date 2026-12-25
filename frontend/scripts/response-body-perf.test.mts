import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

import { formatXmlSimple } from '../src/utils/httpDebugHelpers.ts'
import { prettyJsonLossless } from '../src/utils/jsonPretty.ts'
import {
  MAX_PREVIEW_HTML_CHARS,
  WORKER_FORMAT_THRESHOLD,
  firstNonWhitespaceChar,
  formatResponseBodyAsync,
  formatResponseBodySync,
  inferResponseLanguage,
  looksLikeJsonText,
  utf8ByteLength,
} from '../src/utils/responseBodyFormat.ts'

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function buildSyntheticGithubHtml(targetBytes = 300_000): string {
  const parts: string[] = [
    '<!DOCTYPE html>',
    '<html lang="en" data-color-mode="auto" data-dark-theme="dark">',
    '<head>',
    '<meta charset="utf-8">',
  ]
  for (let i = 0; i < 60; i += 1) {
    parts.push(`<meta name="meta-${i}" content="value-${i}-github-assets-preload-token">`)
    parts.push(`<link rel="preload" as="style" href="https://github.githubassets.com/assets/chunk-${i}.css" crossorigin="anonymous">`)
  }
  parts.push('<style>.a > .b { color: red; } .c > .d { margin: 0; } ' + '.repo-card { display: flex; flex-direction: column; padding: 16px; border: 1px solid #30363d; } '.repeat(60) + '</style>')
  const payload =
    'const data = ' +
    JSON.stringify({
      repos: Array.from({ length: 40 }, (_, k) => ({
        id: k,
        owner: 'simmock-org',
        name: `repo-${k}`,
        desc: 'SimMock fast preview benchmark payload with realistic JSON bootstrap state '.repeat(3),
      })),
    }) +
    ';'
  for (let s = 0; s < 12; s += 1) {
    parts.push(`<script type="application/javascript">if (a < b && c > d) { const s = "<div>not-a-tag</div>"; ${payload} console.log(s, ${s}); }</script>`)
  }
  parts.push('</head><body><div class="wrapper"><header><img src="/logo.png" alt="logo"><input type="search" name="q"><br><hr></header><main>')
  let size = parts.reduce((acc, chunk) => acc + chunk.length, 0)
  let idx = 0
  while (size < targetBytes && idx < 280) {
    const desc = 'Fast preview card description with realistic prose content for repository listing and documentation snippet '.repeat(5)
    const chunk = `<section class="repo-card" data-id="${idx}"><!-- card ${idx} --><h3><a href="/owner/repo-${idx}">owner/repo-${idx}</a></h3><p>${desc}#${idx}</p><img src="/avatar-${idx}.png" alt="avatar-${idx}"></section>`
    parts.push(chunk)
    size += chunk.length
    idx += 1
  }
  parts.push('</main></div></body></html>')
  return parts.join('')
}

function buildMinifiedCardHtml(cardCount = 1000): string {
  const parts: string[] = [
    '<!DOCTYPE html><html><head><meta charset="utf-8">',
  ]
  for (let i = 0; i < 40; i += 1) {
    parts.push(`<meta name="m-${i}" content="v-${i}">`)
    parts.push(`<link rel="preload" href="/a-${i}.css">`)
  }
  parts.push('</head><body><div class="wrapper"><header><img src="/logo.png"><input type="search"><br><hr></header><main>')
  for (let idx = 0; idx < cardCount; idx += 1) {
    parts.push(`<section class="repo-card"><h3><a href="/r/${idx}">r-${idx}</a></h3><p>Card ${idx} <span>TS</span></p><img src="/a/${idx}.png"></section>`)
  }
  parts.push('</main></div></body></html>')
  return parts.join('')
}

function measureMaxLeadingSpaces(text: string): number {
  let maxLeadingSpaces = 0
  let lineStart = 0
  while (lineStart < text.length) {
    let sp = 0
    while (lineStart + sp < text.length && text.charCodeAt(lineStart + sp) === 32) {
      sp += 1
    }
    if (sp > maxLeadingSpaces) maxLeadingSpaces = sp
    const nl = text.indexOf('\n', lineStart)
    if (nl < 0) break
    lineStart = nl + 1
  }
  return maxLeadingSpaces
}

function buildSyntheticJson(targetBytes = 500_000): string {
  const items: string[] = []
  let size = 12
  let idx = 0
  while (size < targetBytes) {
    const item = `{"id":9007199254740993123${idx},"name":"item-${idx}-escaped-\\"quote\\"","active":true,"nested":{"score":${idx}.5,"empty":{},"arr":[]}}`
    items.push(item)
    size += item.length + 1
    idx += 1
  }
  return `{"items":[${items.join(',')}]}`
}

test('formatXmlSimple handles HTML void elements, comments, doctype, and script/style raw text without indent explosion', () => {
  const html =
    '<!DOCTYPE html><html><head><meta charset="utf-8"><link rel="stylesheet" href="a.css"><style>.a > .b { color: blue; }</style><script>if (x < 10 && y > 2) { emit("<div>"); }</script></head><body><!-- hero --><img src="x.png"><input type="text"><br><hr><div class="box" data-gt="a>b"><span>hi</span></div></body></html>'
  const out = formatXmlSimple(html)
  assert.ok(out.includes('<!DOCTYPE html>\n<html>'))
  assert.ok(out.includes('  <head>\n    <meta charset="utf-8">\n    <link rel="stylesheet" href="a.css">'))
  assert.ok(out.includes('if (x < 10 && y > 2) { emit("<div>"); }'))
  assert.ok(out.includes('    <!-- hero -->'))
  assert.ok(out.includes('    <img src="x.png">\n    <input type="text">\n    <br>\n    <hr>\n    <div class="box" data-gt="a>b">'))
  // Closing body/html return to indent 2 and 0 respectively
  assert.ok(out.endsWith('  </body>\n</html>'))
})

test('formatXmlSimple formats ~300 KB synthetic GitHub HTML quickly without size or indent blowup', () => {
  const html = buildSyntheticGithubHtml(300_000)
  assert.ok(html.length >= 300_000)

  const start = performance.now()
  const formatted = formatXmlSimple(html)
  const elapsedMs = performance.now() - start

  const maxLeadingSpaces = measureMaxLeadingSpaces(formatted)

  assert.ok(formatted.length <= html.length * 1.35, `Formatted HTML bloated: ${formatted.length} vs ${html.length}`)
  assert.ok(maxLeadingSpaces <= 64, `Indent exploded: maxLeadingSpaces=${maxLeadingSpaces}`)
  assert.ok(formatted.endsWith('  </body>\n</html>'), 'Closing html/body should return cleanly to base indent')
  assert.ok(elapsedMs < 100, `HTML formatting too slow: ${elapsedMs.toFixed(2)}ms`)

  // High-density minified HTML stress check: ensure zero void-tag indent drift
  const denseHtml = buildMinifiedCardHtml(1000)
  const denseStart = performance.now()
  const denseFormatted = formatXmlSimple(denseHtml)
  const denseElapsedMs = performance.now() - denseStart
  const denseMaxSpaces = measureMaxLeadingSpaces(denseFormatted)
  assert.ok(denseMaxSpaces <= 16, `Minified HTML indent drifted: maxLeadingSpaces=${denseMaxSpaces}`)
  assert.ok(denseFormatted.endsWith('  </body>\n</html>'), 'Dense closing html/body should return cleanly to base indent')
  assert.ok(denseElapsedMs < 100, `Minified HTML formatting too slow: ${denseElapsedMs.toFixed(2)}ms`)
})

test('prettyJsonLossless fast-rejects non-JSON, supports skipValidate, preserves bigints, and formats 500 KB JSON quickly', () => {
  const nonJson = '<!DOCTYPE html><html>' + 'x'.repeat(200_000) + '</html>'
  assert.equal(prettyJsonLossless(nonJson), nonJson)
  assert.equal(prettyJsonLossless('   '), '   ')
  assert.equal(prettyJsonLossless('{"unclosed": 1'), '{"unclosed": 1')
  assert.equal(prettyJsonLossless('{"id":1234567890123456789012,"s":"a\\"b\\\\c"}', { skipValidate: true }), '{\n  "id": 1234567890123456789012,\n  "s": "a\\"b\\\\c"\n}')

  const largeJson = buildSyntheticJson(500_000)
  assert.ok(largeJson.length >= 500_000)
  const start = performance.now()
  const formatted = prettyJsonLossless(largeJson, { skipValidate: true })
  const elapsedMs = performance.now() - start

  assert.ok(formatted.includes('90071992547409931230'))
  assert.ok(formatted.includes('item-0-escaped-\\"quote\\"'))
  assert.ok(elapsedMs < 100, `JSON formatting too slow: ${elapsedMs.toFixed(2)}ms`)
})

test('responseBodyFormat helpers infer language cleanly, count UTF-8 bytes, and handle async fallback/abort', async () => {
  assert.equal(firstNonWhitespaceChar('  \n\t{"a":1}'), '{')
  assert.equal(looksLikeJsonText('  \t [1,2]'), true)
  assert.equal(looksLikeJsonText('  <html>'), false)
  assert.equal(inferResponseLanguage('<html></html>', 'text/html; charset=utf-8', false), 'html')
  assert.equal(inferResponseLanguage('{"a":1}', 'text/plain', false), 'json')
  assert.equal(inferResponseLanguage('hello', 'text/plain', false), 'plaintext')
  assert.equal(inferResponseLanguage('plain', 'text/plain', true), 'json')
  assert.equal(utf8ByteLength('abc你好🚀'), new TextEncoder().encode('abc你好🚀').length)
  assert.equal(MAX_PREVIEW_HTML_CHARS, 2 * 1024 * 1024)
  assert.equal(WORKER_FORMAT_THRESHOLD, 128 * 1024)

  const syncOut = formatResponseBodySync('{"k":1}', 'application/json', true)
  assert.equal(syncOut, '{\n  "k": 1\n}')

  const asyncOut = await formatResponseBodyAsync('<root><a>1</a></root>', 'application/xml', false)
  assert.equal(asyncOut, '<root>\n  <a>\n    1\n  </a>\n</root>')

  const ac = new AbortController()
  ac.abort()
  assert.equal(await formatResponseBodyAsync('{"a":1}', 'application/json', true, ac.signal), '')
})

test('static guards enforce Monaco model disposal, ResizeObserver, persistent response editor, lazy preview, and markRaw', () => {
  const monacoSrc = fs.readFileSync(
    path.join(frontendRoot, 'src/components/MonacoTemplateEditor.vue'),
    'utf8',
  )
  assert.ok(monacoSrc.includes('model?.dispose()'))
  assert.ok(monacoSrc.includes('ResizeObserver'))
  assert.ok(monacoSrc.includes('MonacoEnvironment'))
  assert.ok(monacoSrc.includes('automaticLayout: false'))
  assert.ok(monacoSrc.includes('links: false'))
  assert.ok(monacoSrc.includes('colorDecorators: false'))
  assert.ok(monacoSrc.includes('unicodeHighlight:'))
  assert.ok(monacoSrc.includes('if (isEditorReadOnly() || !editor || !monacoMod) return'))

  const respSrc = fs.readFileSync(
    path.join(frontendRoot, 'src/components/api/ResponseInspectorPane.vue'),
    'utf8',
  )
  assert.equal((respSrc.match(/<MonacoTemplateEditor/g) ?? []).length, 1)
  assert.ok(respSrc.includes('v-show="bodyViewMode !== \'preview\'"'))
  assert.ok(respSrc.includes('v-show="bodyViewMode === \'preview\'"'))
  assert.ok(respSrc.includes('previewMounted.value = false'))
  assert.ok(respSrc.includes('revokePreviewUrl()'))
  assert.ok(respSrc.includes('formatResponseBodyAsync'))
  assert.ok(respSrc.includes('inferResponseLanguage'))
  assert.ok(respSrc.includes('looksLikeJsonText'))

  const debugSrc = fs.readFileSync(
    path.join(frontendRoot, 'src/stores/debug.ts'),
    'utf8',
  )
  assert.ok(debugSrc.includes('state.httpResult = markRaw(result)'))
  assert.ok(debugSrc.includes('state.graphqlResult = markRaw(result)'))
  assert.ok(debugSrc.includes('state.grpcResult = markRaw(result)'))
})

test('formatXmlSimple formats embedded JSON scripts, preserves JS blocks, aligns multiline tag closers, and clamps indent', () => {
  const html = [
    '<!DOCTYPE html><html><body>',
    '<react-app',
    '  data-ssr="false"',
    '  data-multi="line1',
    'line2"',
    '>',
    '<script type="application/json" data-target="react-app.embeddedData">{"payload":{"items":[1,2],"big":9007199254740993123}}</script>',
    '<script type="application/ld+json">{"@context":"https://schema.org","name":"SimMock"}</script>',
    '<script type="application/javascript">{ const a = 1; console.log(a); }</script>',
    '</react-app></body></html>',
  ].join('\n')
  const out = formatXmlSimple(html)
  const outLines = out.split('\n')

  // Closing > aligns with <react-app (4 spaces under body), never orphaned at col 0
  const openIdx = outLines.findIndex((l) => l.trim() === '<react-app')
  assert.ok(openIdx >= 0)
  assert.equal(outLines[openIdx], '    <react-app')
  assert.equal(outLines[openIdx + 1], '      data-ssr="false"')
  assert.equal(outLines[openIdx + 2], '      data-multi="line1')
  assert.equal(outLines[openIdx + 3], 'line2"')
  assert.equal(outLines[openIdx + 4], '    >')

  // Embedded JSON scripts are formatted into multi-line JSON with lossless bigints
  assert.ok(out.includes('      "payload": {\n'))
  assert.ok(out.includes('"big": 9007199254740993123'))
  assert.ok(out.includes('"@context": "https://schema.org"'))

  // Invalid-JSON JS block statement stays untouched on a single line
  assert.ok(out.includes('{ const a = 1; console.log(a); }'))

  // Deep nesting clamps max leading spaces to 32 (XML_MAX_INDENT = 16)
  const deep = '<div>'.repeat(25) + 'leaf' + '</div>'.repeat(25)
  const deepOut = formatXmlSimple(deep)
  const maxLead = Math.max(...deepOut.split('\n').map((l) => l.length - l.trimStart().length))
  assert.equal(maxLead, 32)
})

test('static guards enforce wordWrapOverride1, wrappingIndent none, dynamic stopRenderingLineAfter, and wrap scroll anchoring', () => {
  const monacoSrc = fs.readFileSync(
    path.join(frontendRoot, 'src/components/MonacoTemplateEditor.vue'),
    'utf8',
  )
  assert.ok(monacoSrc.includes('wordWrapOverride1: props.wordWrap'))
  assert.ok(monacoSrc.includes('wordWrapOverride1: wrap'))
  assert.ok(monacoSrc.includes("wrappingIndent: 'none'"))
  assert.ok(monacoSrc.includes("stopRenderingLineAfter: wordWrap === 'on' ? -1 : 100_000"))
  assert.ok(monacoSrc.includes("stopRenderingLineAfter: wrap === 'on' ? -1 : 100_000"))
  assert.ok(monacoSrc.includes('editor.getVisibleRanges()[0]?.startLineNumber'))
  assert.ok(monacoSrc.includes('editor.setScrollLeft(0)'))
  assert.ok(monacoSrc.includes('editor.setScrollTop(editor.getTopForLineNumber(anchorLine))'))
  assert.ok(monacoSrc.includes('guides: { indentation: folding, bracketPairs: false }'))
  assert.ok(monacoSrc.includes("renderWhitespace: 'selection'"))
})
