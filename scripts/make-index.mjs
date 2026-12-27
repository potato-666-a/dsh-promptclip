/**
 * Regenerate the plugin-index entry (market/index.json) from the manifest, so
 * the name and version in the index can never drift from the package.
 *
 * The index points at Git: by default the current HEAD of this repository
 * (`source: { type: "git", url, commit }`), which needs no npm account. Set
 * `INDEX_SOURCE=npm` for the npm entry once the package is published there;
 * set `INDEX_COMMIT=<40-char sha>` to pin another revision (e.g. the release
 * tag), which is useful because the index rewrite itself becomes a new commit.
 * Zero dependencies; run with `node scripts/make-index.mjs`.
 */
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const locales = JSON.parse(readFileSync(join(root, 'locale', 'zh.json'), 'utf8'))
const english = JSON.parse(readFileSync(join(root, 'locale', 'en.json'), 'utf8'))

/** Version source for the index: Git by default, npm when explicitly asked. */
const sourceKind = process.env.INDEX_SOURCE === 'npm' ? 'npm' : 'git'
let source
let commitTime = 0
if (sourceKind === 'npm') {
  source = { type: 'npm' }
} else {
  const commit = (process.env.INDEX_COMMIT || execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' })).trim()
  if (!/^[0-9a-f]{40}$/.test(commit)) {
    console.error(`INDEX_COMMIT / git HEAD is not a 40-char sha: ${commit || '(empty)'} — run inside the Git checkout or pin a commit`)
    process.exit(1)
  }
  // DSH appends `.git#<commit>` itself when installing, so the index URL has no `.git` suffix.
  const repoUrl = String(manifest.repository?.url ?? '').replace(/^git\+/, '').replace(/\.git$/, '')
  if (!/^https:\/\//.test(repoUrl)) {
    console.error(`package.json repository.url must be an https URL for a git source, got: ${repoUrl || '(empty)'}`)
    process.exit(1)
  }
  commitTime = Number.parseInt(execFileSync('git', ['show', '-s', '--format=%ct', commit], { cwd: root, encoding: 'utf8' }).trim(), 10) || 0
  source = { type: 'git', url: repoUrl, commit }
}

/** Unix seconds for the version being published; a fixed value keeps reruns stable. */
const publishTimestamp = Number.parseInt(process.env.PUBLISH_TIMESTAMP ?? '', 10)
const timestamp = Number.isFinite(publishTimestamp)
  ? publishTimestamp
  : sourceKind === 'git' && commitTime > 0
    ? commitTime
    : Math.floor(Date.now() / 1000)

const index = {
  format: 1,
  title: { en: 'Prompt clipboard for DSH', zh: 'DSH 指令剪贴板' },
  description: {
    en: 'Plugins that stash prompts next to the composer and send them later.',
    zh: '在输入框旁边暂存指令、稍后按顺序发出的插件。',
  },
  metadata: {
    categories: {
      composer: { title: { en: 'Composer', zh: '输入框' } },
    },
    labels: {
      offline: { title: { en: 'Works offline', zh: '离线可用' } },
      'no-network': { title: { en: 'No network', zh: '不联网' } },
      'zero-dependency': { title: { en: 'No runtime dependencies', zh: '零运行时依赖' } },
    },
  },
  plugins: [
    {
      name: manifest.name,
      title: { en: english['meta.title'] ?? manifest.name, zh: locales['meta.title'] ?? manifest.name },
      description: {
        en: english['meta.description'] ?? manifest.description ?? '',
        zh: locales['meta.description'] ?? manifest.description ?? '',
      },
      icon: `icons/${manifest.name}.svg`,
      author: typeof manifest.author === 'string' ? manifest.author : manifest.author?.name ?? '',
      homepage: manifest.homepage ?? '',
      repository: { url: manifest.repository?.url?.replace(/^git\+/, '').replace(/\.git$/, '') ?? '' },
      metadata: {
        category: 'composer',
        labels: ['offline', 'no-network', 'zero-dependency'],
      },
      versions: [
        {
          version: manifest.version,
          publishTimestamp: timestamp,
          source,
          engines: { dsh: manifest.engines?.dsh ?? manifest.peerDependencies?.['@deepseek-ai/dsh'] ?? '' },
        },
      ],
    },
  ],
}

const outDir = join(root, 'market')

/**
 * Refuse to write an index DSH would reject, so a bad entry never reaches the
 * host. Mirrors the documented rules: format 1, localized text with `en`,
 * exact SemVer, Unix-second timestamps, a known source type.
 * @param {object} candidate - the index about to be written.
 * @returns {void}
 */
function assertIndex(candidate) {
  const problems = []
  const localized = (label, value) => {
    if (typeof value === 'string') return
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      problems.push(`${label}: not LocalizedText`)
      return
    }
    if (typeof value.en !== 'string' || value.en === '') problems.push(`${label}: missing "en"`)
  }

  if (candidate.format !== 1) problems.push('format must be 1')
  localized('title', candidate.title)
  if (candidate.description !== undefined) localized('description', candidate.description)

  for (const [kind, map] of [['categories', candidate.metadata?.categories], ['labels', candidate.metadata?.labels]]) {
    for (const [id, entry] of Object.entries(map ?? {})) localized(`metadata.${kind}.${id}.title`, entry?.title)
  }

  const seen = new Set()
  candidate.plugins.forEach((plugin, index) => {
    const at = `plugins[${index}]`
    if (typeof plugin.name !== 'string' || plugin.name === '') problems.push(`${at}.name: missing`)
    if (seen.has(plugin.name)) problems.push(`${at}.name: duplicate ${plugin.name}`)
    seen.add(plugin.name)
    localized(`${at}.title`, plugin.title)
    if (plugin.icon !== undefined && typeof plugin.icon !== 'string') problems.push(`${at}.icon: not a string`)
    if (plugin.repository !== undefined && typeof plugin.repository.url !== 'string') problems.push(`${at}.repository.url: missing`)
    if (!Array.isArray(plugin.versions) || plugin.versions.length === 0) problems.push(`${at}.versions: empty`)
    for (const [versionIndex, version] of (plugin.versions ?? []).entries()) {
      const versionAt = `${at}.versions[${versionIndex}]`
      if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(String(version.version))) problems.push(`${versionAt}.version: not exact SemVer`)
      if (!Number.isInteger(version.publishTimestamp)) problems.push(`${versionAt}.publishTimestamp: not Unix seconds`)
      const source = version.source?.type
      if (source !== 'npm' && source !== 'git') problems.push(`${versionAt}.source.type: ${source}`)
      if (source === 'git' && !/^[0-9a-f]{40}$/.test(String(version.source.commit))) problems.push(`${versionAt}.source.commit: not a 40-char sha`)
    }
    if (plugin.metadata?.category !== undefined && !(plugin.metadata.category in (candidate.metadata?.categories ?? {}))) {
      problems.push(`${at}.metadata.category: undeclared "${plugin.metadata.category}"`)
    }
    for (const label of plugin.metadata?.labels ?? []) {
      if (!(label in (candidate.metadata?.labels ?? {}))) problems.push(`${at}.metadata.labels: undeclared "${label}"`)
    }
  })

  if (problems.length > 0) {
    console.error('refusing to write market/index.json:')
    for (const problem of problems) console.error(`  - ${problem}`)
    process.exit(1)
  }
}

assertIndex(index)
mkdirSync(join(outDir, 'icons'), { recursive: true })
writeFileSync(join(outDir, 'index.json'), `${JSON.stringify(index, null, 2)}\n`, 'utf8')
copyFileSync(join(root, 'icon.svg'), join(outDir, 'icons', `${manifest.name}.svg`))
console.log(`wrote market/index.json for ${manifest.name}@${manifest.version} (${timestamp}) — source: ${source.type}${source.commit ? ` @ ${source.commit.slice(0, 12)}` : ''}`)
