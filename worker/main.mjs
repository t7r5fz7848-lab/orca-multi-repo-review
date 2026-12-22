// Multi-Repo Review worker. Read-only over git: scans every git repository
// inside the focused workspace folder and answers panel requests.
import { execFile, spawn } from 'node:child_process'
import { access, appendFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, unlink, writeFile } from 'node:fs/promises'
import { devNull, tmpdir } from 'node:os'
import path from 'node:path'

const SKIP_DIRS = new Set([
  'node_modules', 'vendor', 'dist', 'build', 'out', 'target', 'Pods', 'venv',
  '__pycache__', 'bower_components', 'DerivedData', '.gradle', '.idea', '.git'
])
const MAX_REPOS = 80
const MAX_DEPTH = 5
const MAX_DIFF = 400_000
const GIT_ENV = {
  ...process.env,
  GIT_TERMINAL_PROMPT: '0',
  GIT_OPTIONAL_LOCKS: '0',
  GIT_EDITOR: 'true',
  LC_ALL: 'C'
}
const DEFAULT_GROUP = { id: 'default', name: 'Default Changelist' }

function fail(code, message) {
  const err = new Error(message)
  err.code = code
  return err
}

function gitArgs(args) {
  return ['-c', 'core.fsmonitor=false', '-c', 'color.ui=never', ...args]
}

function runGit(cwd, args, timeout = 20_000, extraEnv = null) {
  return new Promise((resolve) => {
    execFile(
      'git',
      gitArgs(args),
      {
        cwd,
        timeout,
        killSignal: 'SIGKILL',
        maxBuffer: 16 * 1024 * 1024,
        env: extraEnv ? { ...GIT_ENV, ...extraEnv } : GIT_ENV,
        windowsHide: true
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ code: 0, stdout: stdout || '', stderr: stderr || '' })
          return
        }
        const code = typeof error.code === 'number' ? error.code : 1
        const timedOut = !!(error.killed || error.signal === 'SIGKILL')
        const errOut = (stderr || '') + (timedOut && !stderr ? 'git command timed out' : '')
        resolve({ code, stdout: stdout || '', stderr: errOut })
      }
    )
  })
}

function runGitWithInput(cwd, args, input, timeout = 30_000, extraEnv = null) {
  return new Promise((resolve) => {
    const child = spawn('git', gitArgs(args), {
      cwd,
      env: extraEnv ? { ...GIT_ENV, ...extraEnv } : GIT_ENV,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const cap = 16 * 1024 * 1024
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL') }, timeout)
    child.stdout.on('data', (d) => { if (stdout.length < cap) stdout += String(d) })
    child.stderr.on('data', (d) => { if (stderr.length < cap) stderr += String(d) })
    child.on('error', (err) => {
      clearTimeout(timer)
      resolve({ code: 1, stdout, stderr: String((err && err.message) || err) })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      const errOut = stderr + (timedOut && !stderr ? 'git command timed out' : '')
      resolve({ code: typeof code === 'number' ? code : 1, stdout, stderr: errOut })
    })
    if (input) child.stdin.write(input)
    child.stdin.end()
  })
}

async function exists(p) {
  try { await access(p); return true } catch { return false }
}

function safeRelPath(repo, file) {
  if (typeof file !== 'string' || !file || file.length > 4096 || file.includes('\0') || path.isAbsolute(file)) return false
  const abs = path.resolve(repo, file)
  return abs === repo || abs.startsWith(repo + path.sep)
}

function parseStatus(out) {
  const r = { branch: null, detached: false, upstream: null, ahead: 0, behind: 0 }
  const map = new Map()
  const recs = out.split('\0')
  for (let i = 0; i < recs.length; i++) {
    const rec = recs[i]
    if (!rec) continue
    if (rec.startsWith('# ')) {
      const [key, ...rest] = rec.slice(2).split(' ')
      const val = rest.join(' ')
      if (key === 'branch.head') { r.detached = val === '(detached)'; r.branch = r.detached ? null : val }
      else if (key === 'branch.upstream') r.upstream = val
      else if (key === 'branch.ab') { const m = val.match(/^\+(\d+) -(\d+)$/); if (m) { r.ahead = Number(m[1]); r.behind = Number(m[2]) } }
      continue
    }
    const type = rec[0]
    if (type === '?') {
      const p = rec.slice(2)
      if (p) map.set(p, { path: p, code: 'U', group: 'untracked', untracked: true, staged: false, unstaged: true })
      continue
    }
    if (type === '1' || type === '2') {
      const parts = rec.split(' ')
      const xy = parts[1] || '..'
      const p = parts.slice(type === '1' ? 8 : 9).join(' ')
      let origPath = null
      if (type === '2') {
        origPath = recs[i + 1] || null
        i++ // skip original path record
      }
      const x = xy[0] || '.'
      const y = xy[1] || '.'
      const code = x === 'A' || y === 'A' ? 'A' : x === 'D' || y === 'D' ? 'D' : 'M'
      if (p) map.set(p, { path: p, code, group: 'tracked', origPath, staged: x !== '.', unstaged: y !== '.' })
      continue
    }
    if (type === 'u') {
      const parts = rec.split(' ')
      const p = parts.slice(10).join(' ')
      if (p) map.set(p, { path: p, code: '!', group: 'conflict', staged: false, unstaged: true })
    }
  }
  return { ...r, changes: [...map.values()] }
}

function num(v) { return v === '-' ? null : Number(v) }

function parseNameStatusZ(out) {
  const tok = out.split('\0')
  const rows = []
  for (let i = 0; i < tok.length; i++) {
    const status = tok[i]
    if (!status) continue
    let p
    if (status[0] === 'R' || status[0] === 'C') { p = tok[i + 2]; i += 2 } else { p = tok[i + 1]; i += 1 }
    if (!p) continue
    const s = status[0]
    rows.push({ path: p, code: s === 'A' ? 'A' : s === 'D' ? 'D' : s === 'U' ? '!' : 'M' })
  }
  return rows
}

function parseNameOnlyZ(out) {
  return out.split('\0').filter(Boolean)
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function parseNumstatZ(out) {
  const map = new Map()
  const tok = out.split('\0')
  for (let i = 0; i < tok.length; i++) {
    const s = tok[i].replace(/^\n/, '')
    if (!s) continue
    const [a, d, p] = s.split('\t')
    if (a === undefined || d === undefined || p === undefined) continue
    if (p === '') {
      const nw = tok[i + 2]
      i += 2
      if (nw) map.set(nw, [num(a), num(d)])
    } else {
      map.set(p, [num(a), num(d)])
    }
  }
  return map
}

async function findRepos(root, maxDepth = MAX_DEPTH) {
  const found = []
  const within = (p) => p === root || p.startsWith(root + path.sep)
  const top = await runGit(root, ['rev-parse', '--show-toplevel']).catch(() => null)
  if (top && top.code === 0) {
    const rp = await realpath(top.stdout.trim()).catch(() => top.stdout.trim())
    if (within(rp) && !found.includes(rp)) found.push(rp)
  }
  async function walk(dir, depth) {
    if (found.length >= MAX_REPOS) return
    let entries
    try { entries = await readdir(dir, { withFileTypes: true }) } catch { return }
    if (entries.some((e) => e.name === '.git') && !found.includes(dir)) found.push(dir)
    if (depth >= maxDepth) return
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue
      await walk(path.join(dir, e.name), depth + 1)
    }
  }
  await walk(root, 0)
  return found
}

async function getWorkspace(orca) {
  const ctx = await orca.host.call('workspace.readContext', {})
  if (!ctx) return null
  const { workspaces } = await orca.host.call('workspace.list', {})
  const row = workspaces.find((w) => ctx.workspaceId && w.id === ctx.workspaceId)
    ?? workspaces.find((w) => w.name === ctx.displayName && w.branch === ctx.branch)
  if (!row) return { id: null, name: ctx.displayName, path: null, branch: ctx.branch, remote: false }
  const remote = row.hostId != null && row.hostId !== 'local'
  return { id: row.id, name: row.name, path: row.path, branch: row.branch, kinds: row.kind, remote }
}

async function getLocalWorkspaceByRoot(orca, root) {
  if (typeof root !== 'string' || !root || root.includes('\0')) return null
  const real = await realpath(root).catch(() => '')
  if (!real) return null
  const res = await orca.host.call('workspace.list', {}).catch(() => null)
  const list = Array.isArray(res?.workspaces) ? res.workspaces : []
  for (const row of list) {
    if (!row || (row.hostId != null && row.hostId !== 'local') || typeof row.path !== 'string') continue
    const rp = await realpath(row.path).catch(() => row.path)
    if (rp === real) {
      return { id: row.id ?? null, name: row.name ?? path.basename(real), path: real, branch: row.branch ?? null, kinds: row.kind, remote: false }
    }
  }
  return null
}

// Resolve a workspace by its recorded root when a diff tab survives a workspace
// switch. The editor may ask for diffFor while another project is focused, so
// falling back to the focused workspace would reject the repo as "outside".
async function resolveWorkspace(orca, workspaceRoot) {
  if (typeof workspaceRoot === 'string' && workspaceRoot.trim()) {
    const want = workspaceRoot.trim()
    const byRoot = await getLocalWorkspaceByRoot(orca, want)
    if (byRoot) return byRoot
    const focused = await getWorkspace(orca)
    if (focused?.path && !focused.remote) {
      const rp = await realpath(focused.path).catch(() => focused.path)
      const wp = await realpath(want).catch(() => want)
      if (rp === wp) return focused
    }
    return null
  }
  return getWorkspace(orca)
}

async function repoStatus(root, repoPath) {
  const rel = path.relative(root, repoPath)
  const name = rel === '' ? path.basename(root) : rel.split(path.sep).join('/')
  const st = await runGit(repoPath, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all'])
  if (st.code !== 0) {
    return { name, path: repoPath, branch: null, error: (st.stderr || '').trim().split('\n').pop() || 'git status failed', changes: [] }
  }
  const parsed = parseStatus(st.stdout)
  let numstat = new Map()
  if (parsed.changes.some((c) => c.group === 'tracked')) {
    const ns = await runGit(repoPath, ['diff', '--no-ext-diff', '--numstat', '-z', 'HEAD'])
    if (ns.code === 0) numstat = parseNumstatZ(ns.stdout)
  }
  const changes = parsed.changes.map((c) => {
    const stat = numstat.get(c.path)
    return { path: c.path, code: c.code, group: c.group, origPath: c.origPath || null, untracked: !!c.untracked, staged: !!c.staged, unstaged: !!c.unstaged, added: stat ? stat[0] : null, deleted: stat ? stat[1] : null }
  })
  return { name, path: repoPath, branch: parsed.branch, detached: parsed.detached, upstream: parsed.upstream, ahead: parsed.ahead, behind: parsed.behind, changes }
}

function chKey(root) { return 'changelists:v1:' + root }
function normalizeChangelists(value) {
  const groupsIn = value && Array.isArray(value.groups) ? value.groups : []
  const groups = []
  const seen = new Set()
  for (const g of groupsIn) {
    if (!g || typeof g.id !== 'string' || typeof g.name !== 'string' || !g.id || !g.name) continue
    if (seen.has(g.id)) continue
    seen.add(g.id)
    groups.push({ id: g.id.slice(0, 80), name: g.name.slice(0, 120) })
  }
  if (!seen.has(DEFAULT_GROUP.id)) groups.unshift({ ...DEFAULT_GROUP })
  const activeId = value && typeof value.activeId === 'string' && groups.some((g) => g.id === value.activeId) ? value.activeId : DEFAULT_GROUP.id
  const assignments = {}
  if (value && value.assignments && typeof value.assignments === 'object' && !Array.isArray(value.assignments)) {
    let n = 0
    for (const [k, v] of Object.entries(value.assignments)) {
      if (typeof k !== 'string' || typeof v !== 'string') continue
      if (!seen.has(v)) continue
      assignments[k] = v
      if (++n > 5000) break
    }
  }
  return { groups, assignments, activeId }
}

async function loadChangelists(orca, root) {
  const value = await orca.storage.get(chKey(root)).catch(() => null)
  return normalizeChangelists(value)
}

async function ensureReviewDir(root) {
  const dir = path.join(root, '.review-tmp')
  await mkdir(dir, { recursive: true })
  // Use git's own path lookup instead of assuming `<root>/.git` is a directory:
  // linked worktrees have a `.git` file and share info/exclude from the main repo.
  const realRoot = await realpath(root).catch(() => root)
  const tl = await runGit(root, ['rev-parse', '--show-toplevel'])
  if (tl.code === 0 && tl.stdout.trim()) {
    const top = await realpath(tl.stdout.trim()).catch(() => tl.stdout.trim())
    if (top === realRoot) {
      const ep = await runGit(root, ['rev-parse', '--git-path', 'info/exclude'])
      if (ep.code === 0 && ep.stdout.trim()) {
        let excl = ep.stdout.trim()
        if (!path.isAbsolute(excl)) excl = path.resolve(root, excl)
        const cur = await readFile(excl, 'utf8').catch(() => '')
        const pattern = '/.review-tmp/'
        if (!cur.split(/\r?\n/).includes(pattern)) {
          await mkdir(path.dirname(excl), { recursive: true })
          await appendFile(excl, `${cur && !cur.endsWith('\n') ? '\n' : ''}${pattern}\n`)
        }
      }
    }
  }
  return dir
}

function normalizeDiffOpts(opts) {
  const o = opts && typeof opts === 'object' ? opts : {}
  return {
    ignoreWs: !!o.ignoreWs,
    context: Number.isInteger(o.context) && o.context >= 0 && o.context <= 200 ? o.context : 3
  }
}

async function computeDiff(orca, workspace, root, repoPath, file, group, untracked, scope, opts) {
  if (!workspace?.path) throw fail('unavailable', 'No workspace is focused.')
  if (workspace.remote) throw fail('unavailable', 'Remote workspaces are not supported.')
  const realRoot = await realpath(root).catch(() => root)
  const realRepo = await realpath(repoPath).catch(() => repoPath)
  if (!(realRepo === realRoot || realRepo.startsWith(realRoot + path.sep))) throw fail('invalid_params', 'Repository is outside the workspace.')
  if (!safeRelPath(realRepo, file)) throw fail('invalid_params', 'Invalid file path.')
  const sc = scope === 'staged' || scope === 'unstaged' ? scope : 'all'
  const { ignoreWs, context } = normalizeDiffOpts(opts)
  const common = ['--no-color', '--no-ext-diff', '--no-textconv', ...(ignoreWs ? ['-w'] : []), `-U${context}`]
  let args
  if (untracked || group === 'untracked') {
    args = ['diff', '--no-color', '--no-ext-diff', '--no-index', ...(ignoreWs ? ['-w'] : []), `-U${context}`, '--', devNull, file]
  } else if (group === 'conflict') {
    // --cc emits combined-diff hunks (@@@ ... @@@) with two prefix columns, which
    // the diff editor cannot parse; a plain HEAD diff is readable and always works.
    args = ['diff', ...common, 'HEAD', '--', file]
  } else if (sc === 'staged') {
    args = ['diff', ...common, '--cached', '--', file]
  } else if (sc === 'unstaged') {
    args = ['diff', ...common, '--', file]
  } else {
    args = ['diff', ...common, 'HEAD', '--', file]
  }
  let r = await runGit(realRepo, args, 25_000)
  if (sc === 'all' && !untracked && group !== 'untracked' && group !== 'conflict' && (r.code !== 0 || !r.stdout)) {
    const r2 = await runGit(realRepo, ['diff', ...common, '--cached', '--', file], 25_000)
    if (r2.code === 0 && r2.stdout) r = r2
  }
  if (r.code !== 0 && !untracked && group !== 'untracked' && r.code !== 1) {
    throw fail('action_failed', (r.stderr || r.stdout || 'git diff failed').trim().split('\n').slice(-2).join('\n'))
  }
  let text = r.stdout
  let truncated = false
  if (text.length > MAX_DIFF) { text = text.slice(0, MAX_DIFF) + '\n… (diff truncated)'; truncated = true }
  return { text, truncated }
}

function errText(r) {
  return (r.stderr || r.stdout || 'git failed').trim().split('\n').slice(-12).join('\n')
}

function repoDisplayName(root, realRepo) {
  return path.relative(root, realRepo) === '' ? path.basename(root) : path.relative(root, realRepo).split(path.sep).join('/')
}

async function requireWorkspaceRepo(orca, repoPath, workspaceRoot = '') {
  const ws = await resolveWorkspace(orca, workspaceRoot)
  if (!ws?.path) throw fail('unavailable', workspaceRoot ? 'Workspace is not available.' : 'No workspace is focused.')
  if (ws.remote) throw fail('unavailable', 'Remote workspaces are not supported.')
  const root = await realpath(ws.path).catch(() => ws.path)
  const realRepo = await realpath(repoPath || '').catch(() => '')
  if (!realRepo) throw fail('invalid_params', 'Unknown repository.')
  if (!(realRepo === root || realRepo.startsWith(root + path.sep))) throw fail('invalid_params', 'Repository is outside the workspace.')
  return { ws, root, realRepo }
}

async function resolveCommit(repoPath, hash) {
  if (typeof hash !== 'string' || !/^[0-9a-fA-F]{4,64}$/.test(hash)) throw fail('invalid_params', 'Invalid commit hash.')
  const r = await runGit(repoPath, ['rev-parse', '--verify', '--quiet', `${hash}^{commit}`])
  if (r.code !== 0) throw fail('invalid_params', 'Unknown commit.')
  const full = r.stdout.trim()
  const p = await runGit(repoPath, ['rev-parse', '--verify', '--quiet', `${full}^1`])
  const parent = p.code === 0 ? p.stdout.trim() : null
  return { full, parent }
}

function parseLog(out) {
  const commits = []
  for (const raw of out.split('\x1e')) {
    const rec = raw.replace(/^\r?\n/, '')
    if (!rec) continue
    const f = rec.split('\0')
    if (f.length < 8) continue
    commits.push({
      hash: f[0],
      short: f[1],
      author: f[2],
      date: f[3],
      subject: f[4],
      refs: f[5],
      parents: f[6] ? f[6].split(' ').filter(Boolean) : [],
      message: f[7].replace(/\s+$/, '')
    })
  }
  return commits
}

const MAX_SOURCE = 600_000

function truncateSource(text) {
  let t = text || ''
  let cut = false
  if (t.length > MAX_SOURCE) { t = t.slice(0, MAX_SOURCE); cut = true }
  return cut ? t + '\n… (源码已截断)' : t
}

async function computeSource(repoPath, file, { group, untracked, commit } = {}) {
  if (commit) {
    const { full, parent } = await resolveCommit(repoPath, commit)
    let r = await runGit(repoPath, ['show', `${full}:${file}`], 25_000)
    if (r.code !== 0 && parent) r = await runGit(repoPath, ['show', `${parent}:${file}`], 25_000)
    return r.code === 0 ? truncateSource(r.stdout) : ''
  }
  const abs = path.resolve(repoPath, file)
  const buf = await readFile(abs).catch(() => null)
  if (buf) {
    if (buf.subarray(0, 8000).includes(0)) return '[二进制文件，无文本源码]'
    if (buf.length > 2_000_000) return '[文件过大，未加载源码]'
    return truncateSource(buf.toString('utf8'))
  }
  if (untracked || group === 'untracked') return ''
  const r = await runGit(repoPath, ['show', `HEAD:${file}`], 25_000)
  return r.code === 0 ? truncateSource(r.stdout) : ''
}

async function writeReviewFile(root, meta, source) {
  const dir = await ensureReviewDir(root)
  const previewPath = path.join(dir, 'review-preview.reviewdiff')
  const clean = (v) => String(v ?? '').replace(/[\r\n]/g, ' ')
  const header = [
    '#reviewdiff-v2',
    `#repo: ${clean(meta.repo)}`,
    `#repoRel: ${clean(meta.repoRel)}`,
    `#workspaceRoot: ${clean(root)}`,
    `#file: ${clean(meta.file)}`,
    `#group: ${clean(meta.group || 'tracked')}`,
    `#code: ${clean(meta.code || 'M')}`,
    `#commit: ${clean(meta.commit || '')}`,
    `#untracked: ${meta.untracked ? '1' : '0'}`,
    `#staged: ${meta.staged ? '1' : '0'}`,
    `#unstaged: ${meta.unstaged ? '1' : '0'}`,
    `#scope: ${clean(meta.scope || 'all')}`,
    '#---source---'
  ].join('\n')
  await writeFile(previewPath, header + '\n' + (source || ''), 'utf8')
  return path.relative(root, previewPath).split(path.sep).join('/')
}

async function repoOperationState(repoPath) {
  const gd = await runGit(repoPath, ['rev-parse', '--absolute-git-dir'])
  if (gd.code !== 0) return null
  const dir = gd.stdout.trim()
  if (await exists(path.join(dir, 'rebase-merge')) || await exists(path.join(dir, 'rebase-apply'))) return 'rebase'
  if (await exists(path.join(dir, 'MERGE_HEAD'))) return 'merge'
  if (await exists(path.join(dir, 'CHERRY_PICK_HEAD'))) return 'cherry-pick'
  if (await exists(path.join(dir, 'REVERT_HEAD'))) return 'revert'
  return null
}

async function listBranches(repoPath) {
  const cur = await runGit(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD'])
  const current = cur.code === 0 ? cur.stdout.trim() : ''
  const r = await runGit(repoPath, ['for-each-ref', '--sort=-committerdate', '--format=%(refname:short)%09%(upstream:short)', 'refs/heads'])
  if (r.code !== 0) return []
  return r.stdout.split('\n').filter(Boolean).map((line) => {
    const [name, upstream] = line.split('\t')
    return { name, upstream: upstream || null, current: name === current }
  })
}

async function listStashes(repoPath) {
  const r = await runGit(repoPath, ['stash', 'list', '--format=%gd%x09%gs%x09%cr'])
  if (r.code !== 0) return []
  return r.stdout.split('\n').filter(Boolean).map((line) => {
    const [ref, message, date] = line.split('\t')
    return { ref, message: message || '', date: date || '' }
  })
}

async function unmergedPaths(repoPath) {
  const r = await runGit(repoPath, ['diff', '--name-only', '--diff-filter=U', '-z'])
  return r.code === 0 ? parseNameOnlyZ(r.stdout) : []
}

async function readIndexEntries(repoPath, paths) {
  const map = new Map()
  for (let i = 0; i < paths.length; i += 200) {
    const part = paths.slice(i, i + 200)
    const r = await runGit(repoPath, ['ls-files', '-s', '-z', '--', ...part], 30_000)
    if (r.code !== 0) throw fail('action_failed', errText(r))
    for (const rec of r.stdout.split('\0')) {
      if (!rec) continue
      const tab = rec.indexOf('\t')
      if (tab < 0) continue
      const meta = rec.slice(0, tab).split(' ')
      if (meta.length < 3 || meta[2] !== '0') continue
      map.set(rec.slice(tab + 1), rec)
    }
  }
  return map
}

// Commit exactly the selected paths using a temporary index seeded from HEAD.
// This keeps partially staged files at their indexed (staged) content instead of
// silently staging and committing the whole working-tree version.
async function commitViaTempIndex(repoPath, paths, message, amend) {
  const hasHead = (await runGit(repoPath, ['rev-parse', '--verify', '--quiet', 'HEAD'])).code === 0
  const entries = await readIndexEntries(repoPath, paths)
  const tmpDir = await mkdtemp(path.join(tmpdir(), 'orca-review-index-'))
  const tmpIndex = path.join(tmpDir, 'index')
  const env = { GIT_INDEX_FILE: tmpIndex }
  try {
    const init = await runGit(repoPath, ['read-tree', ...(hasHead ? ['HEAD'] : ['--empty'])], 30_000, env)
    if (init.code !== 0) return { ok: false, error: errText(init) }
    const found = []
    const missing = []
    for (const p of paths) {
      const rec = entries.get(p)
      if (rec) found.push(rec)
      else missing.push(p)
    }
    if (found.length) {
      const upd = await runGitWithInput(repoPath, ['update-index', '-z', '--index-info'], found.join('\0') + '\0', 30_000, env)
      if (upd.code !== 0) return { ok: false, error: errText(upd) }
    }
    for (let i = 0; i < missing.length; i += 200) {
      const rem = await runGit(repoPath, ['update-index', '--force-remove', '--ignore-missing', '--', ...missing.slice(i, i + 200)], 30_000, env)
      if (rem.code !== 0) return { ok: false, error: errText(rem) }
    }
    const c = await runGit(repoPath, ['commit', ...(amend ? ['--amend'] : []), `--message=${message}`], 120_000, env)
    if (c.code !== 0) return { ok: false, error: errText(c) }
    return { ok: true }
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }
}

export default function activate(orca) {
  let statusCache = { root: null, at: 0, value: null }
  let mutationChain = Promise.resolve()
  const handleMutation = (name, fn) => {
    orca.panels.handle(name, (input) => {
      const run = mutationChain.then(() => fn(input))
      mutationChain = run.then(() => {}, () => {})
      return run
    })
  }
  async function computeStatusValue(ws, root) {
    const repoPaths = await findRepos(root)
    const all = await Promise.all(repoPaths.map((p) => repoStatus(root, p)))
    const repos = all.filter((r) => r.changes.length > 0)
    const repoCount = all.length
    const changelists = await loadChangelists(orca, root)
    const allRepos = all.map((r) => ({
      name: r.name, path: r.path, branch: r.branch, upstream: r.upstream || null,
      ahead: r.ahead || 0, behind: r.behind || 0, error: r.error || null
    }))
    const value = { workspace: { ...ws, root }, repos, repoCount, changelists, allRepos }
    statusCache = { root, at: Date.now(), value }
    return value
  }
  orca.panels.handle('review.status', async ({ force } = {}) => {
    const ws = await getWorkspace(orca)
    if (!ws) return { workspace: null, repos: [], repoCount: 0, changelists: normalizeChangelists(null) }
    if (!ws.path || ws.remote) return { workspace: ws, repos: [], repoCount: 0, changelists: normalizeChangelists(null) }
    const root = await realpath(ws.path).catch(() => ws.path)
    if (!force && statusCache.root === root && statusCache.at && Date.now() - statusCache.at < 1500) return statusCache.value
    return computeStatusValue(ws, root)
  })

  orca.panels.handle('review.neighbors', async ({ repoRel, file, commit, workspaceRoot } = {}) => {
    const ws = await resolveWorkspace(orca, workspaceRoot)
    if (!ws?.path) throw fail('unavailable', workspaceRoot ? 'Workspace is not available.' : 'No workspace is focused.')
    if (ws.remote) throw fail('unavailable', 'Remote workspaces are not supported.')
    const root = await realpath(ws.path).catch(() => ws.path)
    if (typeof commit === 'string' && commit) {
      const realRepo = await realpath(repoRel ? path.resolve(root, repoRel) : root).catch(() => '')
      if (!realRepo || !(realRepo === root || realRepo.startsWith(root + path.sep))) throw fail('invalid_params', 'Repository is outside the workspace.')
      const { full, parent } = await resolveCommit(realRepo, commit)
      const args = parent
        ? ['diff', '--name-status', '-z', '--no-renames', '--no-ext-diff', parent, full]
        : ['diff-tree', '--root', '--no-commit-id', '--name-status', '-r', '-z', '--no-renames', full]
      const r = await runGit(realRepo, args, 25_000)
      if (r.code !== 0) throw fail('action_failed', errText(r))
      const files = parseNameStatusZ(r.stdout)
      files.sort((a, b) => a.path.localeCompare(b.path))
      const rel = path.relative(root, realRepo).split(path.sep).join('/')
      const list = files.map((f) => ({ repoPath: realRepo, repoRel: rel, file: f.path, code: f.code, commit: full, short: full.slice(0, 7) }))
      const idx = list.findIndex((x) => x.file === file)
      return { index: idx, total: list.length, prev: idx > 0 ? list[idx - 1] : null, next: idx >= 0 && idx < list.length - 1 ? list[idx + 1] : null }
    }
    let value
    if (statusCache.root === root && statusCache.value && statusCache.at && Date.now() - statusCache.at < 1500) value = statusCache.value
    else value = await computeStatusValue(ws, root)
    const rows = []
    for (const repo of value.repos) {
      const rel = path.relative(root, repo.path).split(path.sep).join('/')
      for (const c of repo.changes) {
        rows.push({
          repoPath: repo.path, repoRel: rel, file: c.path, group: c.group, untracked: !!c.untracked,
          code: c.code, staged: !!c.staged, unstaged: !!c.unstaged
        })
      }
    }
    rows.sort((a, b) => (a.repoRel === b.repoRel ? a.file.localeCompare(b.file) : a.repoRel.localeCompare(b.repoRel)))
    const idx = rows.findIndex((x) => x.repoRel === (repoRel || '') && x.file === file)
    return { index: idx, total: rows.length, prev: idx > 0 ? rows[idx - 1] : null, next: idx >= 0 && idx < rows.length - 1 ? rows[idx + 1] : null }
  })

  orca.panels.handle('review.openDiff', async ({ repoPath, file, group, untracked, code, staged, unstaged, scope, workspaceRoot } = {}) => {
    const { ws, root, realRepo } = await requireWorkspaceRepo(orca, repoPath, workspaceRoot)
    if (!safeRelPath(realRepo, file)) throw fail('invalid_params', 'Invalid file path.')
    const repoRel = path.relative(root, realRepo).split(path.sep).join('/')
    const meta = {
      repo: repoDisplayName(root, realRepo),
      repoRel,
      file,
      group: group || 'tracked',
      code: code || 'M',
      commit: '',
      untracked: !!untracked,
      staged: !!staged,
      unstaged: !!unstaged,
      scope: scope || 'all'
    }
    const source = await computeSource(realRepo, file, { group: meta.group, untracked: meta.untracked })
    const rel = await writeReviewFile(root, meta, source)
    if (!ws.id) throw fail('unavailable', 'Orca cannot tell which workspace this is.')
    await orca.host.call('editor.open', { workspaceId: ws.id, path: rel })
    return { ok: true, path: rel }
  })

  orca.panels.handle('review.diffFor', async ({ repoRel, file, group, untracked, commit, scope, ignoreWs, context, workspaceRoot } = {}) => {
    const ws = await resolveWorkspace(orca, workspaceRoot)
    if (!ws?.path) throw fail('unavailable', workspaceRoot ? 'Workspace is not available.' : 'No workspace is focused.')
    if (ws.remote) throw fail('unavailable', 'Remote workspaces are not supported.')
    const root = await realpath(ws.path).catch(() => ws.path)
    const realRepo = await realpath(repoRel ? path.resolve(root, repoRel) : root).catch(() => '')
    if (!realRepo || !(realRepo === root || realRepo.startsWith(root + path.sep))) throw fail('invalid_params', 'Repository is outside the workspace.')
    if (!safeRelPath(realRepo, file)) throw fail('invalid_params', 'Invalid file path.')
    if (commit) {
      const { full, parent } = await resolveCommit(realRepo, commit)
      const dopt = normalizeDiffOpts({ ignoreWs, context })
      const common = ['--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', ...(dopt.ignoreWs ? ['-w'] : []), `-U${dopt.context}`]
      const args = parent
        ? ['diff', ...common, parent, full, '--', file]
        : ['show', '--format=', ...common, full, '--', file]
      const r = await runGit(realRepo, args, 25_000)
      if (r.code !== 0 && r.code !== 1) throw fail('action_failed', errText(r))
      let text = r.stdout
      let truncated = false
      if (text.length > MAX_DIFF) { text = text.slice(0, MAX_DIFF) + '\n… (diff truncated)'; truncated = true }
      return { diff: text, truncated }
    }
    const { text, truncated } = await computeDiff(orca, ws, root, realRepo, file, group, untracked, scope, { ignoreWs, context })
    return { diff: text, truncated }
  })

  orca.panels.handle('review.log', async ({ repoPath, skip, limit, author, query, path: filterPath } = {}) => {
    const ws = await getWorkspace(orca)
    if (!ws) return { workspace: null, repos: [], commits: [], hasMore: false }
    if (!ws.path || ws.remote) return { workspace: ws, repos: [], commits: [], hasMore: false }
    const root = await realpath(ws.path).catch(() => ws.path)
    if (typeof repoPath === 'string' && repoPath) {
      const realRepo = await realpath(repoPath).catch(() => '')
      if (!realRepo || !(realRepo === root || realRepo.startsWith(root + path.sep))) throw fail('invalid_params', 'Repository is outside the workspace.')
      const br = await runGit(realRepo, ['rev-parse', '--abbrev-ref', 'HEAD'])
      const lim = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 200) : 50
      const sk = Number.isInteger(skip) && skip > 0 ? skip : 0
      const args = ['log', '--date=iso-strict', '-n', String(lim + 1)]
      if (sk > 0) args.push('--skip', String(sk))
      if (typeof author === 'string' && author.trim()) {
        args.push(`--author=${escapeRegex(author.trim().slice(0, 200))}`, '--regexp-ignore-case')
      }
      if (typeof query === 'string' && query.trim()) {
        // Escape both patterns ourselves: --fixed-strings would also turn --author into a literal.
        args.push(`--grep=${escapeRegex(query.trim().slice(0, 200))}`, '--regexp-ignore-case')
      }
      args.push('--format=%x1e%H%x00%h%x00%an%x00%aI%x00%s%x00%D%x00%P%x00%B')
      if (typeof filterPath === 'string' && filterPath.trim()) args.push('--', filterPath.trim())
      const r = await runGit(realRepo, args, 30_000)
      const branch = br.code === 0 ? br.stdout.trim() : null
      if (r.code !== 0) {
        if (/does not have any commits yet/i.test(r.stderr || '')) return { name: repoDisplayName(root, realRepo), path: realRepo, branch, commits: [], hasMore: false }
        throw fail('action_failed', errText(r))
      }
      const commits = parseLog(r.stdout)
      return { name: repoDisplayName(root, realRepo), path: realRepo, branch, commits: commits.slice(0, lim), hasMore: commits.length > lim }
    }
    const repoPaths = await findRepos(root)
    const all = await Promise.all(repoPaths.map(async (repoPath) => {
      const r = await runGit(repoPath, ['log', '-1', '--format=%cI'], 15_000)
      const date = r.code === 0 ? r.stdout.trim() : ''
      if (!date) return null
      const br = await runGit(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD'])
      return { name: repoDisplayName(root, repoPath), path: repoPath, branch: br.code === 0 ? br.stdout.trim() : null, date }
    }))
    const repos = all.filter(Boolean)
    repos.sort((a, b) => b.date.localeCompare(a.date))
    return { workspace: { ...ws, root }, repos: repos.map((r) => ({ name: r.name, path: r.path, branch: r.branch })) }
  })

  orca.panels.handle('review.commitDetail', async ({ repoPath, hash } = {}) => {
    const { realRepo } = await requireWorkspaceRepo(orca, repoPath)
    const { full, parent } = await resolveCommit(realRepo, hash)
    const args = parent
      ? ['diff', '--name-status', '-z', '--no-renames', '--no-ext-diff', parent, full]
      : ['diff-tree', '--root', '--no-commit-id', '--name-status', '-r', '-z', '--no-renames', full]
    const r = await runGit(realRepo, args, 25_000)
    if (r.code !== 0) throw fail('action_failed', errText(r))
    const files = parseNameStatusZ(r.stdout)
    return { hash: full, short: full.slice(0, 7), parent, files }
  })

  orca.panels.handle('review.openCommitDiff', async ({ repoPath, hash, file, code, workspaceRoot } = {}) => {
    const { ws, root, realRepo } = await requireWorkspaceRepo(orca, repoPath, workspaceRoot)
    const { full } = await resolveCommit(realRepo, hash)
    if (!safeRelPath(realRepo, file)) throw fail('invalid_params', 'Invalid file path.')
    const repoRel = path.relative(root, realRepo).split(path.sep).join('/')
    const meta = {
      repo: repoDisplayName(root, realRepo),
      repoRel,
      file,
      group: 'commit',
      code: code || 'M',
      commit: full.slice(0, 7),
      untracked: false,
      staged: false,
      unstaged: false,
      scope: 'all'
    }
    const source = await computeSource(realRepo, file, { commit: full })
    const rel = await writeReviewFile(root, meta, source)
    if (!ws.id) throw fail('unavailable', 'Orca cannot tell which workspace this is.')
    await orca.host.call('editor.open', { workspaceId: ws.id, path: rel })
    return { ok: true, path: rel }
  })

  handleMutation('review.commit', async ({ message, files, amend } = {}) => {
    if (typeof message !== 'string' || !message.trim()) throw fail('invalid_params', '提交说明不能为空。')
    if (message.includes('\0')) throw fail('invalid_params', '提交说明包含非法字符。')
    if (!Array.isArray(files) || !files.length) throw fail('invalid_params', '没有选中任何文件。')
    const ws = await getWorkspace(orca)
    if (!ws?.path) throw fail('unavailable', 'No workspace is focused.')
    if (ws.remote) throw fail('unavailable', 'Remote workspaces are not supported.')
    const root = await realpath(ws.path).catch(() => ws.path)
    const byRepo = new Map()
    for (const f of files) {
      if (!f || typeof f.repoPath !== 'string' || typeof f.path !== 'string') continue
      const realRepo = await realpath(f.repoPath).catch(() => '')
      if (!realRepo || !(realRepo === root || realRepo.startsWith(root + path.sep))) throw fail('invalid_params', 'Repository is outside the workspace.')
      if (!safeRelPath(realRepo, f.path)) throw fail('invalid_params', 'Invalid file path.')
      const origPath = typeof f.origPath === 'string' && f.origPath ? f.origPath : null
      if (origPath && !safeRelPath(realRepo, origPath)) throw fail('invalid_params', 'Invalid file path.')
      if (!byRepo.has(realRepo)) byRepo.set(realRepo, new Map())
      byRepo.get(realRepo).set(f.path, origPath)
    }
    if (!byRepo.size) throw fail('invalid_params', '没有选中任何文件。')
    const results = []
    for (const [realRepo, selected] of byRepo) {
      const repoName = repoDisplayName(root, realRepo)
      try {
        const st = await repoStatus(root, realRepo)
        if (st.error) { results.push({ repo: repoName, repoPath: realRepo, ok: false, error: st.error }); continue }
        const byPath = new Map(st.changes.map((c) => [c.path, c]))
        const unmerged = new Set(await unmergedPaths(realRepo))
        const expanded = []
        const seen = new Set()
        let conflictHit = null
        for (const [p, sentOrig] of selected) {
          const ch = byPath.get(p)
          const orig = sentOrig || (ch && ch.origPath) || null
          if ((ch && ch.group === 'conflict') || unmerged.has(p) || (orig && unmerged.has(orig))) { conflictHit = p; break }
          for (const x of [p, orig]) {
            if (x && !seen.has(x)) { seen.add(x); expanded.push(x) }
          }
        }
        if (conflictHit) {
          results.push({ repo: repoName, repoPath: realRepo, ok: false, error: `${conflictHit} 存在未解决的冲突，请先解决并标记解决后再提交。` })
          continue
        }
        const toAdd = []
        for (const p of selected.keys()) {
          const ch = byPath.get(p)
          if (ch && ch.staged) continue // already staged (including partially staged files)
          toAdd.push(p)
        }
        let addError = null
        for (let i = 0; i < toAdd.length; i += 200) {
          const r = await runGit(realRepo, ['add', '--', ...toAdd.slice(i, i + 200)], 30_000)
          if (r.code !== 0) { addError = errText(r); break }
        }
        if (addError) { results.push({ repo: repoName, repoPath: realRepo, ok: false, error: addError }); continue }
        const c = await commitViaTempIndex(realRepo, expanded, message, !!amend)
        if (!c.ok) { results.push({ repo: repoName, repoPath: realRepo, ok: false, error: c.error || 'git commit failed' }); continue }
        const h = await runGit(realRepo, ['rev-parse', '--short', 'HEAD'])
        results.push({ repo: repoName, repoPath: realRepo, ok: true, hash: h.code === 0 ? h.stdout.trim() : '' })
      } catch (e) {
        results.push({ repo: repoName, repoPath: realRepo, ok: false, error: (e && e.message) || String(e) })
      }
    }
    statusCache.root = null
    return { results }
  })

  handleMutation('review.stage', async ({ action, files } = {}) => {
    if (action !== 'stage' && action !== 'unstage') throw fail('invalid_params', 'Unknown action.')
    if (!Array.isArray(files) || !files.length) throw fail('invalid_params', '没有选中任何文件。')
    const ws = await getWorkspace(orca)
    if (!ws?.path) throw fail('unavailable', 'No workspace is focused.')
    if (ws.remote) throw fail('unavailable', 'Remote workspaces are not supported.')
    const root = await realpath(ws.path).catch(() => ws.path)
    const byRepo = new Map()
    for (const f of files) {
      if (!f || typeof f.repoPath !== 'string' || typeof f.path !== 'string') continue
      const realRepo = await realpath(f.repoPath).catch(() => '')
      if (!realRepo || !(realRepo === root || realRepo.startsWith(root + path.sep))) throw fail('invalid_params', 'Repository is outside the workspace.')
      if (!safeRelPath(realRepo, f.path)) throw fail('invalid_params', 'Invalid file path.')
      const origPath = typeof f.origPath === 'string' && f.origPath ? f.origPath : null
      if (origPath && !safeRelPath(realRepo, origPath)) throw fail('invalid_params', 'Invalid file path.')
      if (!byRepo.has(realRepo)) byRepo.set(realRepo, [])
      byRepo.get(realRepo).push({ path: f.path, origPath })
    }
    if (!byRepo.size) throw fail('invalid_params', '没有选中任何文件。')
    const results = []
    for (const [realRepo, list] of byRepo) {
      const repoName = repoDisplayName(root, realRepo)
      const pathSet = new Set()
      for (const f of list) {
        pathSet.add(f.path)
        if (action === 'unstage' && f.origPath) pathSet.add(f.origPath)
      }
      const paths = [...pathSet]
      let error = null
      const head = action === 'unstage' ? await runGit(realRepo, ['rev-parse', '--verify', '--quiet', 'HEAD']) : null
      for (let i = 0; i < paths.length; i += 200) {
        const part = paths.slice(i, i + 200)
        const r = action === 'stage'
          ? await runGit(realRepo, ['add', '--', ...part], 30_000)
          : head.code === 0
            ? await runGit(realRepo, ['restore', '--staged', '--', ...part], 30_000)
            : await runGit(realRepo, ['rm', '--cached', '-r', '-q', '--ignore-unmatch', '--', ...part], 30_000)
        if (r.code !== 0) { error = errText(r); break }
      }
      results.push(error ? { repo: repoName, repoPath: realRepo, ok: false, error } : { repo: repoName, repoPath: realRepo, ok: true })
    }
    statusCache.root = null
    return { results }
  })

  handleMutation('review.discard', async ({ files } = {}) => {
    if (!Array.isArray(files) || !files.length) throw fail('invalid_params', '没有选中任何文件。')
    const ws = await getWorkspace(orca)
    if (!ws?.path) throw fail('unavailable', 'No workspace is focused.')
    if (ws.remote) throw fail('unavailable', 'Remote workspaces are not supported.')
    const root = await realpath(ws.path).catch(() => ws.path)
    const byRepo = new Map()
    for (const f of files) {
      if (!f || typeof f.repoPath !== 'string' || typeof f.path !== 'string') continue
      const realRepo = await realpath(f.repoPath).catch(() => '')
      if (!realRepo || !(realRepo === root || realRepo.startsWith(root + path.sep))) throw fail('invalid_params', 'Repository is outside the workspace.')
      if (!safeRelPath(realRepo, f.path)) throw fail('invalid_params', 'Invalid file path.')
      const origPath = typeof f.origPath === 'string' && f.origPath ? f.origPath : null
      if (origPath && !safeRelPath(realRepo, origPath)) throw fail('invalid_params', 'Invalid file path.')
      if (!byRepo.has(realRepo)) byRepo.set(realRepo, [])
      byRepo.get(realRepo).push({ ...f, origPath })
    }
    if (!byRepo.size) throw fail('invalid_params', '没有选中任何文件。')
    const results = []
    for (const [realRepo, list] of byRepo) {
      const repoName = repoDisplayName(root, realRepo)
      let error = null
      for (const f of list) {
        try {
          const abs = path.resolve(realRepo, f.path)
          if (f.conflict) { error = `${f.path}: 冲突文件请手动解决`; break }
          if (f.untracked) {
            await unlink(abs).catch((e) => { if (e && e.code !== 'ENOENT') throw e })
            continue
          }
          if (f.origPath) {
            // Renames are listed only under the new path; restore both sides so the
            // old path comes back and the new path is removed from worktree and index.
            const r = await runGit(realRepo, ['restore', '--source=HEAD', '--staged', '--worktree', '--', f.origPath, f.path], 30_000)
            if (r.code !== 0) { error = `${f.path}: ${errText(r)}`; break }
            continue
          }
          const inHead = await runGit(realRepo, ['cat-file', '-e', `HEAD:${f.path}`])
          if (inHead.code === 0) {
            const r = await runGit(realRepo, ['restore', '--source=HEAD', '--staged', '--worktree', '--', f.path], 30_000)
            if (r.code !== 0) { error = `${f.path}: ${errText(r)}`; break }
          } else {
            const inIndex = await runGit(realRepo, ['cat-file', '-e', `:${f.path}`])
            if (inIndex.code === 0) {
              const r = await runGit(realRepo, ['rm', '-f', '--', f.path], 30_000)
              if (r.code !== 0) { error = `${f.path}: ${errText(r)}`; break }
            } else {
              await unlink(abs).catch((e) => { if (e && e.code !== 'ENOENT') throw e })
            }
          }
        } catch (e) {
          error = `${f.path}: ${(e && e.message) || e}`
          break
        }
      }
      results.push(error ? { repo: repoName, repoPath: realRepo, ok: false, error } : { repo: repoName, repoPath: realRepo, ok: true })
    }
    statusCache.root = null
    return { results }
  })

  handleMutation('review.sync', async ({ action, repos } = {}) => {
    if (action !== 'fetch' && action !== 'pull' && action !== 'push') throw fail('invalid_params', 'Unknown sync action.')
    if (!Array.isArray(repos) || !repos.length) throw fail('invalid_params', '没有可同步的仓库。')
    const ws = await getWorkspace(orca)
    if (!ws?.path) throw fail('unavailable', 'No workspace is focused.')
    if (ws.remote) throw fail('unavailable', 'Remote workspaces are not supported.')
    const root = await realpath(ws.path).catch(() => ws.path)
    const results = []
    const seen = new Set()
    for (const repoPath of repos) {
      if (typeof repoPath !== 'string') continue
      const realRepo = await realpath(repoPath).catch(() => '')
      if (!realRepo || seen.has(realRepo)) continue
      if (!(realRepo === root || realRepo.startsWith(root + path.sep))) throw fail('invalid_params', 'Repository is outside the workspace.')
      seen.add(realRepo)
      const args = action === 'fetch' ? ['fetch'] : action === 'pull' ? ['pull', '--ff-only'] : ['push']
      const r = await runGit(realRepo, args, 120_000)
      const repoName = repoDisplayName(root, realRepo)
      if (r.code === 0) {
        results.push({ repo: repoName, repoPath: realRepo, ok: true, output: (r.stdout || r.stderr || '').trim().split('\n').slice(-3).join('\n') })
      } else {
        results.push({ repo: repoName, repoPath: realRepo, ok: false, error: errText(r) })
      }
    }
    statusCache.root = null
    return { results }
  })

  handleMutation('review.resetSoft', async ({ repoPath, hash } = {}) => {
    const { root, realRepo } = await requireWorkspaceRepo(orca, repoPath)
    const { full, parent } = await resolveCommit(realRepo, hash)
    const head = await runGit(realRepo, ['rev-parse', 'HEAD'])
    if (head.code !== 0 || head.stdout.trim() !== full) throw fail('invalid_params', '只能撤销 HEAD 提交。')
    if (!parent) throw fail('action_failed', '这是仓库的初始提交，不支持撤销。')
    const r = await runGit(realRepo, ['reset', '--soft', 'HEAD~1'], 30_000)
    if (r.code !== 0) throw fail('action_failed', errText(r))
    statusCache.root = null
    return { ok: true, repo: repoDisplayName(root, realRepo) }
  })

  orca.panels.handle('review.repoDetail', async ({ repoPath } = {}) => {
    const { root, realRepo } = await requireWorkspaceRepo(orca, repoPath)
    const st = await repoStatus(root, realRepo)
    const branches = await listBranches(realRepo)
    const stashes = await listStashes(realRepo)
    const operation = await repoOperationState(realRepo)
    const cr = await runGit(realRepo, ['diff', '--name-only', '--diff-filter=U', '-z'])
    const conflicts = cr.code === 0 ? parseNameOnlyZ(cr.stdout) : []
    return {
      name: repoDisplayName(root, realRepo),
      path: realRepo,
      repoRel: path.relative(root, realRepo).split(path.sep).join('/'),
      branch: st.branch,
      detached: !!st.detached,
      upstream: st.upstream || null,
      ahead: st.ahead || 0,
      behind: st.behind || 0,
      error: st.error || null,
      branches,
      stashes,
      operation,
      conflicts
    }
  })

  handleMutation('review.branchSwitch', async ({ repoPath, branch } = {}) => {
    const { root, realRepo } = await requireWorkspaceRepo(orca, repoPath)
    if (typeof branch !== 'string' || !branch || branch.startsWith('-') || /[\s~^:?*\[\\]/.test(branch)) throw fail('invalid_params', 'Invalid branch name.')
    const chk = await runGit(realRepo, ['check-ref-format', '--branch', branch])
    if (chk.code !== 0) throw fail('invalid_params', 'Invalid branch name.')
    const r = await runGit(realRepo, ['checkout', branch], 60_000)
    if (r.code !== 0) throw fail('action_failed', errText(r))
    statusCache.root = null
    return { ok: true, repo: repoDisplayName(root, realRepo), branch }
  })

  handleMutation('review.branchCreate', async ({ repoPath, name } = {}) => {
    const { root, realRepo } = await requireWorkspaceRepo(orca, repoPath)
    if (typeof name !== 'string' || !name.trim() || name.trim().startsWith('-')) throw fail('invalid_params', 'Invalid branch name.')
    const n = name.trim()
    const chk = await runGit(realRepo, ['check-ref-format', '--branch', n])
    if (chk.code !== 0) throw fail('invalid_params', 'Invalid branch name.')
    const ex = await runGit(realRepo, ['rev-parse', '--verify', '--quiet', `refs/heads/${n}`])
    if (ex.code === 0) throw fail('invalid_params', '分支已存在。')
    const r = await runGit(realRepo, ['checkout', '-b', n], 60_000)
    if (r.code !== 0) throw fail('action_failed', errText(r))
    statusCache.root = null
    return { ok: true, repo: repoDisplayName(root, realRepo), branch: n }
  })

  handleMutation('review.stash', async ({ repoPath, action, message, ref } = {}) => {
    const { root, realRepo } = await requireWorkspaceRepo(orca, repoPath)
    if (action === 'push') {
      const args = ['stash', 'push']
      if (typeof message === 'string' && message.trim()) args.push('-m', message.trim().slice(0, 200))
      const r = await runGit(realRepo, args, 60_000)
      if (r.code !== 0) throw fail('action_failed', errText(r))
      const out = ((r.stdout || '') + (r.stderr || '')).trim()
      if (!out || /No local changes to save/i.test(out)) throw fail('action_failed', '没有可暂存的本地改动。')
      statusCache.root = null
      return { ok: true, repo: repoDisplayName(root, realRepo), output: out }
    }
    if (action === 'pop') {
      const refName = typeof ref === 'string' && /^stash@\{\d+\}$/.test(ref) ? ref : 'stash@{0}'
      const r = await runGit(realRepo, ['stash', 'pop', refName], 60_000)
      statusCache.root = null
      if (r.code !== 0) throw fail('action_failed', errText(r))
      return { ok: true, repo: repoDisplayName(root, realRepo), output: (r.stdout || '').trim() }
    }
    throw fail('invalid_params', 'Unknown stash action.')
  })

  handleMutation('review.abortOperation', async ({ repoPath } = {}) => {
    const { root, realRepo } = await requireWorkspaceRepo(orca, repoPath)
    const op = await repoOperationState(realRepo)
    const map = { merge: ['merge', '--abort'], rebase: ['rebase', '--abort'], 'cherry-pick': ['cherry-pick', '--abort'], revert: ['revert', '--abort'] }
    if (!op || !map[op]) throw fail('action_failed', '当前没有进行中的 merge/rebase/cherry-pick/revert。')
    const r = await runGit(realRepo, map[op], 60_000)
    if (r.code !== 0) throw fail('action_failed', errText(r))
    statusCache.root = null
    return { ok: true, repo: repoDisplayName(root, realRepo), operation: op }
  })

  orca.panels.handle('review.openSource', async ({ repoRel, file, workspaceRoot } = {}) => {
    const ws = await resolveWorkspace(orca, workspaceRoot)
    if (!ws?.path) throw fail('unavailable', workspaceRoot ? 'Workspace is not available.' : 'No workspace is focused.')
    if (ws.remote) throw fail('unavailable', 'Remote workspaces are not supported.')
    const root = await realpath(ws.path).catch(() => ws.path)
    const realRepo = await realpath(repoRel ? path.resolve(root, repoRel) : root).catch(() => '')
    if (!realRepo || !(realRepo === root || realRepo.startsWith(root + path.sep))) throw fail('invalid_params', 'Repository is outside the workspace.')
    if (!safeRelPath(realRepo, file)) throw fail('invalid_params', 'Invalid file path.')
    const abs = path.resolve(realRepo, file)
    if (!(await exists(abs))) throw fail('action_failed', '文件不存在（可能已被删除）。')
    const rel = path.relative(root, abs).split(path.sep).join('/')
    if (!ws.id) throw fail('unavailable', 'Orca cannot tell which workspace this is.')
    await orca.host.call('editor.open', { workspaceId: ws.id, path: rel })
    return { ok: true }
  })

  handleMutation('review.revert', async ({ repoPath, hash } = {}) => {
    const { root, realRepo } = await requireWorkspaceRepo(orca, repoPath)
    const { full } = await resolveCommit(realRepo, hash)
    const r = await runGit(realRepo, ['revert', '--no-edit', full], 120_000)
    statusCache.root = null
    if (r.code !== 0) throw fail('action_failed', errText(r))
    return { ok: true, repo: repoDisplayName(root, realRepo), hash: full.slice(0, 7) }
  })

  handleMutation('review.cherryPick', async ({ repoPath, hash } = {}) => {
    const { root, realRepo } = await requireWorkspaceRepo(orca, repoPath)
    const { full } = await resolveCommit(realRepo, hash)
    const r = await runGit(realRepo, ['cherry-pick', full], 120_000)
    statusCache.root = null
    if (r.code !== 0) throw fail('action_failed', errText(r))
    return { ok: true, repo: repoDisplayName(root, realRepo), hash: full.slice(0, 7) }
  })

  handleMutation('review.resetTo', async ({ repoPath, hash, mode } = {}) => {
    if (mode !== 'soft' && mode !== 'mixed' && mode !== 'hard') throw fail('invalid_params', 'Unknown reset mode.')
    const { root, realRepo } = await requireWorkspaceRepo(orca, repoPath)
    const { full } = await resolveCommit(realRepo, hash)
    const r = await runGit(realRepo, ['reset', `--${mode}`, full], 30_000)
    statusCache.root = null
    if (r.code !== 0) throw fail('action_failed', errText(r))
    return { ok: true, repo: repoDisplayName(root, realRepo), hash: full.slice(0, 7), mode }
  })

  orca.panels.handle('review.saveChangelists', async ({ groups, assignments, activeId } = {}) => {
    const ws = await getWorkspace(orca)
    if (!ws?.path) return { ok: false }
    const root = await realpath(ws.path).catch(() => ws.path)
    const normalized = normalizeChangelists({ groups, assignments, activeId })
    await orca.storage.set(chKey(root), normalized)
    statusCache.root = null
    return { ok: true, changelists: normalized }
  })
}
