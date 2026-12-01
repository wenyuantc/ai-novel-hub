import { describe, expect, it } from 'vitest'
import { chapterSelectionError, orderedChapterIds } from './chapters'

describe('动态来源章节容量', () => {
  const chapters = Array.from({ length: 25 }, (_, index) => ({ id: index + 1, chapter_no: index + 1 }))
  const selected = chapters.map(({ id }) => id)
  it('默认仍限制20章，调大后接受连续25章，调小时明确提示当前限额', () => {
    expect(chapterSelectionError(chapters, selected)).toContain('20')
    expect(chapterSelectionError(chapters, selected, 30)).toBeNull()
    expect(chapterSelectionError(chapters, [1, 2, 3], 2)).toContain('2 章')
  })
  it('动态限额仍校验章节连续与归属，不修改现有选择', () => {
    expect(chapterSelectionError(chapters, [1, 3], 30)).toContain('连续')
    expect(chapterSelectionError(chapters, [1, 99], 30)).toContain('已变化')
    expect(orderedChapterIds(chapters, [3, 1, 2])).toEqual([1, 2, 3])
    expect(selected).toHaveLength(25)
  })
})
