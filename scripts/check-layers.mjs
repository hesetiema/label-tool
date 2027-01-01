#!/usr/bin/env node
/**
 * Monorepo 分层架构依赖守卫
 *
 * 强制约束：
 *  1. packages/platform-kernel (同构五层内核)：零 DOM、零 Three、零 Node I/O、零 UI/App 反向依赖
 *  2. packages/pointcloud-io   (纯点云与几何包)：零 Vue、零 Three、零 App 反向依赖
 *  3. apps/server              (服务端)：禁止依赖 Vue / Three / scene-editor DOM 元素 / workbench
 */
import { readdir, readFile } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'

const ROOT = process.cwd()

const LAYER_RULES = [
  {
    name: 'packages/platform-kernel',
    dir: resolve(ROOT, 'packages/platform-kernel/src'),
    forbidden: [
      { test: /^vue(\/|$)/, why: 'kernel 不能依赖 Vue' },
      { test: /^three(\/|$)/, why: 'kernel 不能依赖 Three.js' },
      { test: /^@scenio\/scene-editor\/(three|element)/, why: 'kernel 不能依赖 DOM/Three 运行时' },
      { test: /^node:(fs|http|https|net|sqlite)/, why: 'kernel 必须保持浏览器与服务端同构' },
      { test: /(apps\/|@workbench)/, why: 'kernel 不能反向依赖应用层' },
    ],
  },
  {
    name: 'packages/pointcloud-io',
    dir: resolve(ROOT, 'packages/pointcloud-io/src'),
    forbidden: [
      { test: /^vue(\/|$)/, why: 'pointcloud-io 不能依赖 Vue' },
      { test: /^three(\/|$)/, why: 'pointcloud-io 不能依赖 Three.js' },
      { test: /^@scenio\/scene-editor/, why: 'pointcloud-io 仅做纯点云与几何计算' },
      { test: /(apps\/|@workbench)/, why: 'pointcloud-io 不能反向依赖应用层' },
    ],
  },
  {
    name: 'apps/server',
    dir: resolve(ROOT, 'apps/server/src'),
    forbidden: [
      { test: /^vue(\/|$)/, why: 'server 不能依赖 Vue' },
      { test: /^three(\/|$)/, why: 'server 不能依赖 Three.js' },
      { test: /^@scenio\/scene-editor\/(three|element)/, why: 'server 不能依赖浏览器渲染层' },
      { test: /(apps\/workbench|@workbench)/, why: 'server 不能依赖前端工作台' },
    ],
  },
]

async function listTsFiles(dir) {
  const out = []
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...(await listTsFiles(full)))
    else if (entry.name.endsWith('.ts')) out.push(full)
  }
  return out
}

const IMPORT_RE = /(?:^|\n)\s*(?:import|export)[\s\S]*?from\s+['"]([^'"]+)['"]/g

async function main() {
  const violations = []
  for (const layer of LAYER_RULES) {
    for (const file of await listTsFiles(layer.dir)) {
      const text = await readFile(file, 'utf8')
      for (const match of text.matchAll(IMPORT_RE)) {
        const spec = match[1]
        for (const rule of layer.forbidden) {
          if (rule.test.test(spec)) {
            const line = text.slice(0, match.index).split('\n').length
            violations.push(`${relative(ROOT, file)}:${line}  import '${spec}' —— ${rule.why}`)
          }
        }
      }
    }
  }

  if (violations.length > 0) {
    console.error('Monorepo 分层依赖守卫失败：')
    for (const v of violations) console.error(`  ✗ ${v}`)
    process.exit(1)
  }
  console.log('Monorepo 分层依赖守卫通过：kernel / pointcloud-io / server 边界洁净')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
