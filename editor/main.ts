// MR-style unified/split diff editor for .reviewdiff files written by the worker.
// The file is a plain-text document: `#reviewdiff-v2` header lines, `#---source---`,
// then the source code of the reviewed file, so Orca's built-in Source view shows
// readable source code. The diff itself is requested from the worker on open.

type Meta = {
  repo: string
  repoRel: string
  workspaceRoot: string
  file: string
  group: string
  code: string
  commit: string
  untracked: boolean
  staged: boolean
  unstaged: boolean
  scope: 'all' | 'staged' | 'unstaged'
}

type Neighbor = {
  repoPath: string
  repoRel: string
  file: string
  group?: string
  untracked?: boolean
  code?: string
  staged?: boolean
  unstaged?: boolean
  commit?: string
  short?: string
}

type Neighbors = { index: number; total: number; prev: Neighbor | null; next: Neighbor | null }

type DiffLine = { kind: 'ctx' | 'add' | 'del'; oldNo: number | null; newNo: number | null; text: string }
type Hunk = { header: string; lines: DiffLine[] }
type ViewPrefs = { mode: 'unified' | 'split'; ignoreWs: boolean; context: number }
const CONTEXTS = [3, 10, 30]

const CSS = `
:root{
  --font:var(--orca-font-sans,-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif);
  --mono:var(--orca-font-mono,ui-monospace,SFMono-Regular,Menlo,monospace);
  --fg:var(--orca-foreground,#1f2328);
  --muted-fg:var(--orca-muted-foreground,#656d76);
  --bg:var(--orca-background,#ffffff);
  --card:var(--orca-card,#ffffff);
  --border:var(--orca-border,#d0d7de);
  --hover:color-mix(in srgb,var(--orca-foreground,#1f2328) 8%,transparent);
  --chip-bg:color-mix(in srgb,var(--orca-foreground,#1f2328) 8%,transparent);
  --add-bg:rgba(63,185,80,.14);
  --del-bg:rgba(248,81,73,.14);
  --blank-bg:color-mix(in srgb,var(--orca-foreground,#1f2328) 3%,transparent);
  --add-fg:#1a7f37; --del-fg:#cf222e; --amber:#9a6700; --blue:#0969da;
}
html.dark{
  --add-bg:rgba(63,185,80,.15);
  --del-bg:rgba(248,81,73,.15);
  --add-fg:#3fb950; --del-fg:#f85149; --amber:#d29922; --blue:#58a6ff;
}
html.light{
  --add-bg:#e6ffec;
  --del-bg:#ffebe9;
}
html,body{height:100%;margin:0}
body{background:var(--bg);color:var(--fg);font-family:var(--font);font-size:13px}
#app{display:flex;flex-direction:column;height:100vh}
.topbar{flex:0 0 auto;padding:10px 16px;border-bottom:1px solid var(--border);display:flex;flex-direction:column;align-items:stretch;gap:8px;background:var(--card);position:sticky;top:0;z-index:2}
.topline{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.repo-tag{font-size:10px;color:var(--muted-fg);background:var(--chip-bg);border-radius:4px;padding:1px 6px;white-space:nowrap}
.badge{font-size:10px;font-weight:600;border-radius:10px;padding:0 6px;line-height:17px;flex:0 0 auto}
.badge.M{background:color-mix(in srgb,var(--amber) 18%,transparent);color:var(--amber)}
.badge.U,.badge.A{background:color-mix(in srgb,var(--add-fg) 16%,transparent);color:var(--add-fg)}
.badge.D{background:color-mix(in srgb,var(--del-fg) 16%,transparent);color:var(--del-fg)}
.path{font-family:var(--mono);font-size:12px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;flex:1 1 auto}
.path .dir{color:var(--muted-fg)}
.stat{font-size:12px;white-space:nowrap;flex:0 0 auto}
.stat .add{color:var(--add-fg)}
.stat .del{color:var(--del-fg)}
.toolbar{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.seg{display:inline-flex;border:1px solid var(--border);border-radius:6px;overflow:hidden}
.seg button{border:0;background:transparent;color:var(--muted-fg);font:inherit;font-size:11px;padding:3px 9px;cursor:pointer;line-height:18px}
.seg button+button{border-left:1px solid var(--border)}
.seg button:hover{background:var(--hover);color:var(--fg)}
.seg button.on{background:color-mix(in srgb,var(--orca-primary,#0969da) 18%,transparent);color:var(--fg);font-weight:600}
.tbtn{border:1px solid var(--border);border-radius:6px;background:transparent;color:var(--muted-fg);font:inherit;font-size:11px;padding:3px 8px;cursor:pointer;line-height:18px;white-space:nowrap}
.tbtn:hover{background:var(--hover);color:var(--fg)}
.tbtn:disabled{opacity:.4;cursor:default}
.tbtn.on{background:color-mix(in srgb,var(--orca-primary,#0969da) 18%,transparent);color:var(--fg);font-weight:600}
.search-box{display:inline-flex;align-items:center;gap:3px;border:1px solid var(--border);border-radius:6px;padding:0 3px;background:var(--bg)}
.search-box:focus-within{border-color:color-mix(in srgb,var(--orca-primary,#0969da) 60%,var(--border))}
.search-input{border:0;background:transparent;color:var(--fg);font:inherit;font-size:11px;padding:3px 4px;outline:none;width:120px}
.search-input::placeholder{color:var(--muted-fg)}
.search-count{font-size:10px;color:var(--muted-fg);min-width:26px;text-align:center}
.nav-pos{font-size:10.5px;color:var(--muted-fg);min-width:30px;text-align:center}
.diff-wrap{flex:1;overflow:auto;padding:14px 16px 50px}
.diff-wrap.reloading{opacity:.55}
.warn{border:1px solid color-mix(in srgb,var(--amber) 45%,transparent);background:color-mix(in srgb,var(--amber) 12%,transparent);color:var(--fg);border-radius:6px;padding:8px 10px;margin-bottom:12px;font-size:11.5px}
.hunk{margin-bottom:14px;border:1px solid var(--border);border-radius:8px;overflow:hidden;background:var(--card)}
.hunk.current{border-color:color-mix(in srgb,var(--orca-primary,#0969da) 60%,var(--border));box-shadow:0 0 0 1px color-mix(in srgb,var(--orca-primary,#0969da) 30%,transparent)}
.hunk-head{background:var(--chip-bg);color:var(--blue);padding:5px 12px;font-family:var(--mono);font-size:11px;border-bottom:1px solid var(--border);white-space:pre-wrap;overflow-wrap:anywhere}
.code{font-family:var(--mono);font-size:11.5px;line-height:1.55;tab-size:4;padding:4px 0;overflow-x:auto}
.row{display:flex}
.row.add,.row.add .txt{background:var(--add-bg)}
.row.del,.row.del .txt{background:var(--del-bg)}
.row.context:hover{background:var(--hover)}
.ln{width:44px;flex:0 0 44px;text-align:right;padding-right:8px;color:var(--muted-fg);user-select:none;font-size:10.5px;line-height:19px}
.sign{width:16px;flex:0 0 16px;text-align:center;user-select:none;color:var(--muted-fg);line-height:19px}
.row.add .sign{color:var(--add-fg)}
.row.del .sign{color:var(--del-fg)}
.txt{flex:1;min-width:0;white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word;padding-right:16px}
.row.add .txt{color:var(--add-fg)}
.row.del .txt{color:var(--del-fg)}
.srow{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr)}
.cell{display:flex;min-width:0}
.cell:first-child{border-right:1px solid var(--border)}
.cell.ctx{background:transparent}
.cell.add{background:var(--add-bg)}
.cell.del{background:var(--del-bg)}
.cell.blank{background:var(--blank-bg)}
.cell .txt{padding-right:12px}
.cell.add .txt,.cell.add .sign{color:var(--add-fg)}
.cell.del .txt,.cell.del .sign{color:var(--del-fg)}
.search-hit{outline:1px solid color-mix(in srgb,var(--amber) 55%,transparent);outline-offset:-1px}
.search-current{outline:2px solid var(--amber)!important;outline-offset:-2px}
.empty{padding:44px 20px;text-align:center;color:var(--muted-fg);font-size:12px;line-height:1.7}
.error-box{margin:10px 0;padding:10px 12px;border:1px solid color-mix(in srgb,var(--del-fg) 45%,transparent);background:color-mix(in srgb,var(--del-fg) 10%,transparent);border-radius:6px;font-size:12px;white-space:pre-wrap;overflow-wrap:anywhere}
`

function escapeHtml(s: string): string {
  return s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
}

function parseDocument(text: string): Meta | null {
  const lines = text.split('\n')
  if (lines[0] !== '#reviewdiff-v2') return null
  const kv: Record<string, string> = {}
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]
    if (line === '#---source---') break
    if (!line.startsWith('#')) break
    const body = line.slice(1)
    const idx = body.indexOf(':')
    if (idx < 0) continue
    kv[body.slice(0, idx)] = body.slice(idx + 1).replace(/^ /, '')
  }
  if (!kv.file) return null
  return {
    repo: kv.repo || '',
    repoRel: kv.repoRel || '',
    workspaceRoot: kv.workspaceRoot || '',
    file: kv.file,
    group: kv.group || 'tracked',
    code: kv.code || 'M',
    commit: kv.commit || '',
    untracked: kv.untracked === '1',
    staged: kv.staged === '1',
    unstaged: kv.unstaged === '1',
    scope: kv.scope === 'staged' || kv.scope === 'unstaged' ? kv.scope : 'all'
  }
}

function parseDiff(diff: string): Hunk[] {
  const hunks: Hunk[] = []
  let cur: Hunk | null = null
  let oldNo = 0
  let newNo = 0
  for (const line of diff.split('\n')) {
    const hm = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(line)
    if (hm) {
      cur = { header: line, lines: [] }
      hunks.push(cur)
      oldNo = Number(hm[1])
      newNo = Number(hm[2])
      continue
    }
    if (!cur) continue
    if (line.startsWith('\\ No newline at end of file')) continue
    if (line.startsWith('+')) {
      cur.lines.push({ kind: 'add', oldNo: null, newNo: newNo++, text: line.slice(1) })
    } else if (line.startsWith('-')) {
      cur.lines.push({ kind: 'del', oldNo: oldNo++, newNo: null, text: line.slice(1) })
    } else if (line.startsWith(' ')) {
      cur.lines.push({ kind: 'ctx', oldNo: oldNo++, newNo: newNo++, text: line.slice(1) })
    }
  }
  return hunks
}

const style = document.createElement('style')
style.textContent = CSS
document.head.append(style)
const root = document.createElement('div')
root.id = 'app'
document.body.append(root)

let prefs: ViewPrefs = { mode: 'unified', ignoreWs: false, context: 3 }
let meta: Meta | null = null
let scope: 'all' | 'staged' | 'unstaged' = 'all'
let diffText = ''
let truncated = false
let diffLoaded = false
let loading = false
let loadError = ''
let actionError = ''
let requestSeq = 0
let nav: Neighbors = { index: -1, total: 0, prev: null, next: null }
let navSeq = 0
let searchQuery = ''
let searchMatches: HTMLElement[] = []
let searchIndex = -1
let hunkIndex = 0

function savePrefs(): void {
  orca.storage.set('viewPrefs', { mode: prefs.mode, ignoreWs: prefs.ignoreWs, context: prefs.context }).catch(() => {})
}

function lineText(l: DiffLine): string {
  return `<span class="txt">${escapeHtml(l.text)}</span>`
}

function buildUnifiedRow(l: DiffLine): HTMLDivElement {
  const row = document.createElement('div')
  row.className = 'row ' + (l.kind === 'add' ? 'add' : l.kind === 'del' ? 'del' : 'context')
  row.innerHTML = `<span class="ln">${l.oldNo ?? ''}</span><span class="ln">${l.newNo ?? ''}</span><span class="sign">${l.kind === 'add' ? '+' : l.kind === 'del' ? '-' : ''}</span>${lineText(l)}`
  return row
}

function splitRows(lines: DiffLine[]): Array<{ left: DiffLine | null; right: DiffLine | null }> {
  const rows: Array<{ left: DiffLine | null; right: DiffLine | null }> = []
  let i = 0
  while (i < lines.length) {
    const l = lines[i]
    if (l.kind === 'ctx') {
      rows.push({ left: l, right: l })
      i++
      continue
    }
    const dels: DiffLine[] = []
    const adds: DiffLine[] = []
    while (i < lines.length && lines[i].kind !== 'ctx') {
      const x = lines[i]
      if (x.kind === 'del') dels.push(x)
      else adds.push(x)
      i++
    }
    const n = Math.max(dels.length, adds.length)
    for (let k = 0; k < n; k++) rows.push({ left: dels[k] ?? null, right: adds[k] ?? null })
  }
  return rows
}

function buildSplitRow(left: DiffLine | null, right: DiffLine | null): HTMLDivElement {
  const row = document.createElement('div')
  row.className = 'srow'
  const cell = (l: DiffLine | null, side: 'left' | 'right'): string => {
    if (!l) return `<span class="cell blank"></span>`
    const cls = l.kind === 'add' ? 'add' : l.kind === 'del' ? 'del' : 'ctx'
    const no = side === 'left' ? l.oldNo : l.newNo
    const sign = l.kind === 'add' ? '+' : l.kind === 'del' ? '-' : ''
    return `<span class="cell ${cls} ${side}"><span class="ln">${no ?? ''}</span><span class="sign">${sign}</span>${lineText(l)}</span>`
  }
  row.innerHTML = cell(left, 'left') + cell(right, 'right')
  return row
}

function tbtn(label: string, title: string, onclick: () => void, id?: string, active = false): HTMLButtonElement {
  const b = document.createElement('button')
  b.className = 'tbtn' + (active ? ' on' : '')
  b.textContent = label
  b.title = title
  if (id) b.id = id
  b.onclick = onclick
  return b
}

function updateNavUI(): void {
  const prev = document.getElementById('nav-prev') as HTMLButtonElement | null
  const next = document.getElementById('nav-next') as HTMLButtonElement | null
  const pos = document.getElementById('nav-pos')
  if (!prev || !next || !pos) return
  prev.disabled = !nav.prev
  next.disabled = !nav.next
  pos.textContent = nav.total > 0 && nav.index >= 0 ? `${nav.index + 1}/${nav.total}` : ''
}

function clearSearchMarks(): void {
  for (const el of root.querySelectorAll('.search-hit,.search-current')) el.classList.remove('search-hit', 'search-current')
}

function applySearch(scroll = false): void {
  clearSearchMarks()
  searchMatches = []
  const count = document.getElementById('search-count')
  const q = searchQuery.trim().toLowerCase()
  if (!q) {
    if (count) count.textContent = ''
    return
  }
  const rows = Array.from(root.querySelectorAll('.row,.srow')) as HTMLElement[]
  for (const row of rows) {
    const texts = Array.from(row.querySelectorAll('.txt')).map((x) => x.textContent || '').join('\n').toLowerCase()
    if (texts.includes(q)) {
      row.classList.add('search-hit')
      searchMatches.push(row)
    }
  }
  if (!searchMatches.length) {
    searchIndex = -1
    if (count) count.textContent = '0/0'
    return
  }
  if (searchIndex < 0 || searchIndex >= searchMatches.length) searchIndex = 0
  const cur = searchMatches[searchIndex]
  cur.classList.add('search-current')
  if (count) count.textContent = `${searchIndex + 1}/${searchMatches.length}`
  if (scroll) cur.scrollIntoView({ block: 'center' })
}

function stepSearch(delta: number): void {
  if (!searchMatches.length) return
  searchIndex = (searchIndex + delta + searchMatches.length) % searchMatches.length
  applySearch(true)
}

function hunkElements(): HTMLElement[] {
  return Array.from(root.querySelectorAll('.hunk')) as HTMLElement[]
}

function applyHunkHighlight(scroll = false): void {
  const hs = hunkElements()
  if (!hs.length) hunkIndex = 0
  else if (hunkIndex >= hs.length) hunkIndex = hs.length - 1
  else if (hunkIndex < 0) hunkIndex = 0
  hs.forEach((h, i) => h.classList.toggle('current', i === hunkIndex))
  if (scroll && hs[hunkIndex]) hs[hunkIndex].scrollIntoView({ block: 'start' })
  const bp = document.getElementById('hunk-prev') as HTMLButtonElement | null
  const bn = document.getElementById('hunk-next') as HTMLButtonElement | null
  if (bp) bp.disabled = !hs.length
  if (bn) bn.disabled = !hs.length
}

function stepHunk(delta: number): void {
  const hs = hunkElements()
  if (!hs.length) return
  hunkIndex = Math.max(0, Math.min(hs.length - 1, hunkIndex + delta))
  applyHunkHighlight(true)
}

function goTo(target: Neighbor | null): void {
  if (!target) return
  const onError = (e: unknown): void => {
    actionError = '打开文件失败: ' + ((e as { message?: string }).message || String(e))
    render()
  }
  if (target.commit) {
    void orca.plugin.request('review.openCommitDiff', {
      repoPath: target.repoPath,
      hash: target.commit,
      file: target.file,
      code: target.code || 'M',
      workspaceRoot: meta?.workspaceRoot || ''
    }, { timeoutMs: 60000 }).catch(onError)
    return
  }
  const sc: 'all' | 'staged' | 'unstaged' = scope === 'staged' && target.staged
    ? 'staged'
    : scope === 'unstaged' && target.unstaged ? 'unstaged' : 'all'
  void orca.plugin.request('review.openDiff', {
    repoPath: target.repoPath,
    file: target.file,
    group: target.group || 'tracked',
    untracked: !!target.untracked,
    code: target.code || 'M',
    staged: !!target.staged,
    unstaged: !!target.unstaged,
    scope: sc,
    workspaceRoot: meta?.workspaceRoot || ''
  }, { timeoutMs: 60000 }).catch(onError)
}

async function loadNeighbors(): Promise<void> {
  if (!meta) {
    nav = { index: -1, total: 0, prev: null, next: null }
    updateNavUI()
    return
  }
  const seq = ++navSeq
  const m = meta
  try {
    const res = await orca.plugin.request('review.neighbors', {
      repoRel: m.repoRel,
      file: m.file,
      commit: m.commit,
      workspaceRoot: m.workspaceRoot
    }, { timeoutMs: 60000 })
    if (seq !== navSeq) return
    const r = res as unknown as Neighbors
    nav = {
      index: typeof r?.index === 'number' ? r.index : -1,
      total: typeof r?.total === 'number' ? r.total : 0,
      prev: r?.prev || null,
      next: r?.next || null
    }
  } catch {
    if (seq !== navSeq) return
    nav = { index: -1, total: 0, prev: null, next: null }
  }
  updateNavUI()
}

function finishRender(): void {
  applySearch(false)
  applyHunkHighlight(false)
  updateNavUI()
}

function render(): void {
  const prevWrap = root.querySelector('.diff-wrap') as HTMLElement | null
  const savedScrollTop = prevWrap ? prevWrap.scrollTop : 0
  const activeEl = document.activeElement as HTMLElement | null
  const focusId = activeEl && root.contains(activeEl) && activeEl.id ? activeEl.id : ''
  let selStart: number | null = null
  let selEnd: number | null = null
  if (focusId && activeEl && typeof (activeEl as HTMLInputElement).selectionStart === 'number') {
    selStart = (activeEl as HTMLInputElement).selectionStart
    selEnd = (activeEl as HTMLInputElement).selectionEnd
  }
  const done = (): void => {
    finishRender()
    if (!focusId) return
    const el = document.getElementById(focusId) as HTMLElement | null
    if (!el || el === document.activeElement) return
    el.focus({ preventScroll: true })
    if (selStart != null && selEnd != null && typeof (el as HTMLInputElement).setSelectionRange === 'function') {
      try { (el as HTMLInputElement).setSelectionRange(selStart, selEnd) } catch { /* ignore */ }
    }
  }
  root.replaceChildren()
  const m = meta
  const hunks = parseDiff(diffText)
  let added = 0
  let deleted = 0
  for (const h of hunks) for (const l of h.lines) { if (l.kind === 'add') added++; else if (l.kind === 'del') deleted++ }
  const badge = m?.code || 'M'
  const file = m?.file || ''
  const parts = file.split('/')
  const filename = parts.pop() || file
  const dir = parts.length ? parts.join('/') + '/' : ''

  const top = document.createElement('div')
  top.className = 'topbar'
  const line1 = document.createElement('div')
  line1.className = 'topline'
  line1.innerHTML = `<span class="badge ${escapeHtml(badge)}">${escapeHtml(badge)}</span>`
    + (m?.repo ? `<span class="repo-tag">${escapeHtml(m.repo)}</span>` : '')
    + (m?.commit ? `<span class="repo-tag">commit ${escapeHtml(m.commit)}</span>` : '')
    + `<span class="path" title="${escapeHtml(file)}"><span class="dir">${escapeHtml(dir)}</span>${escapeHtml(filename)}</span>`
    + `<span class="stat"><span class="add">+${added}</span> <span class="del">-${deleted}</span></span>`
  const toolbar = document.createElement('div')
  toolbar.className = 'toolbar'

  if (m && m.staged) {
    const scopeSeg = document.createElement('div')
    scopeSeg.className = 'seg'
    const options: Array<['all' | 'staged' | 'unstaged', string]> = [['all', '全部']]
    if (m.staged) options.push(['staged', '已暂存'])
    if (m.unstaged) options.push(['unstaged', '未暂存'])
    for (const [val, label] of options) {
      const b = document.createElement('button')
      b.id = 'scope-' + val
      b.textContent = label
      b.title = val === 'all' ? '全部改动（HEAD 到工作区）' : val === 'staged' ? '已暂存改动（暂存区 vs HEAD）' : '未暂存改动（工作区 vs 暂存区）'
      if (scope === val) b.className = 'on'
      b.onclick = () => { if (scope !== val) { scope = val; void loadDiff(true) } }
      scopeSeg.append(b)
    }
    toolbar.append(scopeSeg)
  }

  const seg = document.createElement('div')
  seg.className = 'seg'
  for (const mode of ['unified', 'split'] as const) {
    const b = document.createElement('button')
    b.id = 'mode-' + mode
    b.textContent = mode === 'unified' ? '统一' : '分栏'
    b.title = mode === 'unified' ? '统一视图' : '左右分栏视图'
    if (prefs.mode === mode) b.className = 'on'
    b.onclick = () => { if (prefs.mode !== mode) { prefs.mode = mode; savePrefs(); render() } }
    seg.append(b)
  }
  toolbar.append(seg)

  toolbar.append(tbtn('忽略空白', '忽略空白改动（git diff -w）', () => {
    prefs.ignoreWs = !prefs.ignoreWs
    savePrefs()
    void loadDiff(true)
  }, 'toggle-ignore-ws', prefs.ignoreWs))

  toolbar.append(tbtn(`上下文 ${prefs.context}`, '切换 diff 上下文行数（3 → 10 → 30）', () => {
    const idx = CONTEXTS.indexOf(prefs.context)
    prefs.context = CONTEXTS[(idx + 1) % CONTEXTS.length]
    savePrefs()
    void loadDiff(true)
  }, 'toggle-context'))

  const searchBox = document.createElement('span')
  searchBox.className = 'search-box'
  const searchInput = document.createElement('input')
  searchInput.className = 'search-input'
  searchInput.id = 'diff-search'
  searchInput.placeholder = '搜索 diff'
  searchInput.value = searchQuery
  searchInput.oninput = () => {
    searchQuery = searchInput.value
    searchIndex = -1
    applySearch(true)
  }
  searchInput.onkeydown = (e) => {
    if (e.key === 'Enter') {
      e.preventDefault()
      stepSearch(e.shiftKey ? -1 : 1)
    } else if (e.key === 'Escape') {
      searchInput.value = ''
      searchQuery = ''
      searchIndex = -1
      applySearch(false)
    }
  }
  const searchCount = document.createElement('span')
  searchCount.className = 'search-count'
  searchCount.id = 'search-count'
  const searchPrev = tbtn('↑', '上一个匹配', () => stepSearch(-1), 'search-prev')
  searchPrev.style.border = '0'
  const searchNext = tbtn('↓', '下一个匹配', () => stepSearch(1), 'search-next')
  searchNext.style.border = '0'
  searchBox.append(searchInput, searchCount, searchPrev, searchNext)
  toolbar.append(searchBox)

  toolbar.append(tbtn('‹ 文件', '上一个文件', () => goTo(nav.prev), 'nav-prev'))
  const navPos = document.createElement('span')
  navPos.className = 'nav-pos'
  navPos.id = 'nav-pos'
  toolbar.append(navPos)
  toolbar.append(tbtn('文件 ›', '下一个文件', () => goTo(nav.next), 'nav-next'))
  toolbar.append(tbtn('改动 ↑', '跳到上一个改动块', () => stepHunk(-1), 'hunk-prev'))
  toolbar.append(tbtn('改动 ↓', '跳到下一个改动块', () => stepHunk(1), 'hunk-next'))

  if (m && !m.commit) {
    const openBtn = tbtn('编辑源文件', '在 Orca 原生编辑器中打开并编辑真实源文件', () => {
      void orca.plugin.request('review.openSource', { repoRel: m.repoRel, file: m.file, workspaceRoot: m.workspaceRoot }, { timeoutMs: 60000 }).catch((e: unknown) => {
        const msg = (e as { message?: string }).message || String(e)
        openBtn.textContent = '打开失败'
        openBtn.title = msg
        setTimeout(() => { openBtn.textContent = '编辑源文件'; openBtn.title = '在 Orca 原生编辑器中打开并编辑真实源文件' }, 2500)
      })
    }, 'open-source')
    toolbar.append(openBtn)
  }

  top.append(line1, toolbar)
  root.append(top)

  const wrap = document.createElement('div')
  wrap.className = 'diff-wrap' + (loading && diffLoaded ? ' reloading' : '')
  const mount = (): void => {
    root.append(wrap)
    wrap.scrollTop = savedScrollTop
    done()
  }
  if (!m) {
    const e = document.createElement('div')
    e.className = 'empty'
    e.textContent = '无法解析 diff 文件。'
    wrap.append(e)
    mount()
    return
  }
  if (loading && !diffLoaded) {
    const e = document.createElement('div')
    e.className = 'empty'
    e.textContent = '加载 diff 中…'
    wrap.append(e)
    mount()
    return
  }
  if (loadError) {
    const e = document.createElement('div')
    e.className = 'error-box'
    e.textContent = '加载 diff 失败: ' + loadError
    wrap.append(e)
    mount()
    return
  }
  if (actionError) {
    const e = document.createElement('div')
    e.className = 'error-box'
    e.textContent = actionError
    wrap.append(e)
  }
  if (truncated) {
    const w = document.createElement('div')
    w.className = 'warn'
    w.textContent = 'Diff 过大，已截断显示。'
    wrap.append(w)
  }
  if (!hunks.length) {
    const e = document.createElement('div')
    e.className = 'empty'
    e.textContent = /^Binary files|^GIT binary patch/m.test(diffText) ? '二进制文件，无文本 diff。' : '没有可显示的文本改动。'
    wrap.append(e)
    mount()
    return
  }
  for (const h of hunks) {
    const box = document.createElement('div')
    box.className = 'hunk'
    const head = document.createElement('div')
    head.className = 'hunk-head'
    head.textContent = h.header
    box.append(head)
    const code = document.createElement('div')
    code.className = 'code' + (prefs.mode === 'split' ? ' split' : '')
    if (prefs.mode === 'split') {
      for (const r of splitRows(h.lines)) code.append(buildSplitRow(r.left, r.right))
    } else {
      for (const l of h.lines) code.append(buildUnifiedRow(l))
    }
    box.append(code)
    wrap.append(box)
  }
  mount()
}

async function loadDiff(keepView = false): Promise<void> {
  if (!meta) return
  const current = meta
  const seq = ++requestSeq
  const preserveView = keepView && diffLoaded
  loading = true
  loadError = ''
  actionError = ''
  if (preserveView) {
    const wrap = root.querySelector('.diff-wrap') as HTMLElement | null
    if (wrap) wrap.classList.add('reloading')
  } else {
    diffText = ''
    truncated = false
    render()
  }
  try {
    const res = await orca.plugin.request('review.diffFor', {
      repoRel: current.repoRel,
      workspaceRoot: current.workspaceRoot,
      file: current.file,
      group: current.group,
      untracked: current.untracked,
      commit: current.commit,
      scope,
      ignoreWs: prefs.ignoreWs,
      context: prefs.context
    }, { timeoutMs: 60000 })
    if (seq !== requestSeq) return
    const data = res as unknown as { diff?: string; truncated?: boolean }
    diffText = typeof data?.diff === 'string' ? data.diff : ''
    truncated = !!data?.truncated
    diffLoaded = true
  } catch (e) {
    if (seq !== requestSeq) return
    loadError = (e as { message?: string }).message || String(e)
    diffLoaded = false
  }
  loading = false
  render()
}

function applyDocument(value: string): void {
  meta = parseDocument(value)
  scope = meta ? meta.scope : 'all'
  actionError = ''
  hunkIndex = 0
  searchIndex = -1
  diffLoaded = false
  truncated = false
  nav = { index: -1, total: 0, prev: null, next: null }
  if (!meta) {
    requestSeq++
    navSeq++
    loading = false
    loadError = ''
    diffText = ''
    render()
    return
  }
  void loadDiff(false)
  void loadNeighbors()
}

try {
  const saved = await orca.storage.get('viewPrefs')
  if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
    const s = saved as Record<string, unknown>
    if (s.mode === 'unified' || s.mode === 'split') prefs.mode = s.mode
    if (typeof s.ignoreWs === 'boolean') prefs.ignoreWs = s.ignoreWs
    if (typeof s.context === 'number' && CONTEXTS.includes(s.context)) prefs.context = s.context
  }
} catch { /* use defaults */ }

const doc = await orca.document!.session<string>({ merge: (_base, outside) => outside })
applyDocument(doc.value)
doc.onReplace((value) => applyDocument(value))

// A diff tab can outlive a workspace switch and ask for its diff while another
// workspace is focused. Retry when Orca reports the workspace changed or the
// editor regains focus, so a transient failure (or a legacy preview header
// without #workspaceRoot) recovers without reopening the tab.
function retryOnFocus(): void {
  if (loadError && meta) void loadDiff(true)
}
window.addEventListener('focus', retryOnFocus)
document.addEventListener('visibilitychange', () => { if (!document.hidden) retryOnFocus() })
if (typeof orca.on === 'function') {
  orca.on('workspace.changed', retryOnFocus)
}
