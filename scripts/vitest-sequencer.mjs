import { stat } from 'node:fs/promises'
import { relative, sep } from 'node:path'
import { BaseSequencer } from 'vitest/node'

export class GlobalTestSequencer extends BaseSequencer {
  async sort(files) {
    const ranked = await Promise.all(
      files.map(async (spec) => {
        const path = relative(this.ctx.config.root, spec.moduleId).split(sep).join('/')
        const result = this.ctx.cache.getTestSpecificationResult(spec)
        const size = result ? undefined : (await stat(spec.moduleId).catch(() => undefined))?.size
        return {
          spec,
          key: `${spec.project.name}:${path}`,
          category: result ? (result.failed ? 0 : 2) : 1,
          result,
          size,
        }
      }),
    )
    // Separate cache categories avoid non-transitive duration/size comparisons.
    ranked.sort((a, b) => {
      const group =
        a.spec.project.config.sequence.groupOrder - b.spec.project.config.sequence.groupOrder
      if (group !== 0) return group
      const isolation =
        Number(Boolean(b.spec.project.config.isolate)) -
        Number(Boolean(a.spec.project.config.isolate))
      if (isolation !== 0) return isolation
      const category = a.category - b.category
      if (category !== 0) return category
      let priority
      if (a.category !== 1) {
        priority = b.result.duration - a.result.duration
      } else if (a.size === undefined || b.size === undefined) {
        priority = Number(a.size !== undefined) - Number(b.size !== undefined)
      } else {
        priority = b.size - a.size
      }
      return priority || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
    })
    return ranked.map(({ spec }) => spec)
  }
}
