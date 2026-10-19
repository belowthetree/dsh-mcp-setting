import { describe, expect, it } from 'vitest'
import {
  MAX_PATTERNS,
  emptyRules,
  matchServerIds,
  modeOf,
  normalizePatterns,
  normalizePath,
  parseRulesDocument,
  patternsOf,
  ruleMatches,
  serializeRulesDocument,
  withRule,
} from '../src/workspaces.ts'

describe('normalizePath', () => {
  it('folds separators and drops trailing separators', () => {
    expect(normalizePath('E:\\Project\\ue\\')).toBe('E:/Project/ue')
    expect(normalizePath('  /home/me/proj//  ')).toBe('/home/me/proj')
  })
})

describe('normalizePatterns', () => {
  it('normalizes, de-duplicates, and keeps order', () => {
    expect(normalizePatterns([' E:\\Project\\ue\\ ', 'E:/Project/ue', 'D:/Other']))
      .toEqual(['E:/Project/ue', 'D:/Other'])
  })

  it('rejects non-strings, empty patterns, and oversized input', () => {
    expect(() => normalizePatterns([42])).toThrow('必须是字符串')
    expect(() => normalizePatterns(['   '])).toThrow('不能为空')
    expect(() => normalizePatterns(['a'.repeat(513)])).toThrow('不能超过')
    expect(() => normalizePatterns(Array.from({ length: MAX_PATTERNS + 1 }, (_, index) => `p${index}`)))
      .toThrow(`最多 ${MAX_PATTERNS} 条`)
  })
})

describe('matchesWorkspace', () => {
  it('matches a directory and its subtree', () => {
    expect(ruleMatches({ patterns: ['E:/Project/ue'] }, 'E:/Project/ue', false)).toBe(true)
    expect(ruleMatches({ patterns: ['E:/Project/ue'] }, 'E:/Project/ue/Source/Game', false)).toBe(true)
    expect(ruleMatches({ patterns: ['E:/Project/ue'] }, 'E:/Project/ue2', false)).toBe(false)
    expect(ruleMatches({ patterns: ['E:/Project/ue'] }, 'E:/Project', false)).toBe(false)
  })

  it('treats a trailing /** like the directory it names', () => {
    expect(ruleMatches({ patterns: ['E:/Project/**'] }, 'E:/Project', false)).toBe(true)
    expect(ruleMatches({ patterns: ['E:/Project/**'] }, 'E:/Project/a/b', false)).toBe(true)
    expect(ruleMatches({ patterns: ['E:/Project/**'] }, 'E:/Other', false)).toBe(false)
  })

  it('honors * within a segment, ? for one character, and ** across segments', () => {
    expect(ruleMatches({ patterns: ['E:/Pro*/ue'] }, 'E:/Project/ue', false)).toBe(true)
    expect(ruleMatches({ patterns: ['E:/Pro*/ue'] }, 'E:/Pro/ue', false)).toBe(true)
    expect(ruleMatches({ patterns: ['E:/Pro*/ue'] }, 'E:/Project/sub/ue', false)).toBe(false)
    expect(ruleMatches({ patterns: ['E:/ue?'] }, 'E:/ue1', false)).toBe(true)
    expect(ruleMatches({ patterns: ['E:/ue?'] }, 'E:/ue12', false)).toBe(false)
    expect(ruleMatches({ patterns: ['E:/**/ue'] }, 'E:/ue', false)).toBe(true)
    expect(ruleMatches({ patterns: ['E:/**/ue'] }, 'E:/a/b/ue', false)).toBe(true)
  })

  it('compares case-insensitively only when asked', () => {
    expect(ruleMatches({ patterns: ['e:/project/ue'] }, 'E:/Project/UE', true)).toBe(true)
    expect(ruleMatches({ patterns: ['e:/project/ue'] }, 'E:/Project/UE', false)).toBe(false)
  })

  it('never matches an empty working directory', () => {
    expect(ruleMatches({ patterns: ['E:/**'] }, '   ', false)).toBe(false)
  })
})

describe('matchServerIds', () => {
  it('returns every matching id in document order', () => {
    const rules = withRule(withRule(emptyRules(), 'a', ['E:/Project/ue']), 'b', ['D:/Other'])
    expect(matchServerIds(rules, 'E:/Project/ue/Content', true)).toEqual(['a'])
    expect(matchServerIds(rules, 'D:/Other/x', true)).toEqual(['b'])
    expect(matchServerIds(rules, 'C:/elsewhere', true)).toEqual([])
  })

  it('keeps a rule with several patterns while any pattern matches', () => {
    const rules = withRule(emptyRules(), 'a', ['E:/One', 'D:/Two'])
    expect(matchServerIds(rules, 'D:/Two/nested', true)).toEqual(['a'])
    expect(patternsOf(rules, 'a')).toEqual(['E:/One', 'D:/Two'])
  })
})

describe('modeOf', () => {
  it('derives the participation mode from the row flag and the rule', () => {
    expect(modeOf(false, [])).toBe('global')
    expect(modeOf(true, [])).toBe('disabled')
    expect(modeOf(true, ['E:/Project/**'])).toBe('workspace')
    // A rule always wins: the plugin owns the row flag in workspace mode.
    expect(modeOf(false, ['E:/Project/**'])).toBe('workspace')
  })
})

describe('rules document', () => {
  it('round-trips through serialize and parse', () => {
    const rules = withRule(emptyRules(), 'ue', ['E:/Project/ue'])
    expect(parseRulesDocument(serializeRulesDocument(rules))).toEqual(rules)
  })

  it('treats a missing or blank file as no rules', () => {
    expect(parseRulesDocument(undefined)).toEqual(emptyRules())
    expect(parseRulesDocument('\n')).toEqual(emptyRules())
  })

  it('drops entries without patterns', () => {
    expect(parseRulesDocument('{"version":1,"servers":{"ue":{"patterns":[]}}}')).toEqual(emptyRules())
  })

  it('rejects malformed documents with an actionable message', () => {
    expect(() => parseRulesDocument('{')).toThrow('不是合法 JSON')
    expect(() => parseRulesDocument('[]')).toThrow('必须是 JSON 对象')
    expect(() => parseRulesDocument('{"version":9}')).toThrow('版本不受支持')
    expect(() => parseRulesDocument('{"servers":[]}')).toThrow('servers 必须是对象')
    expect(() => parseRulesDocument('{"servers":{"ue":{"patterns":"x"}}}')).toThrow('缺少 patterns 数组')
    expect(() => parseRulesDocument('{"servers":{"ue":[]}}')).toThrow('必须是对象')
  })

  it('withRule leaves the input untouched', () => {
    const before = withRule(emptyRules(), 'ue', ['E:/Project/ue'])
    const after = withRule(before, 'ue', [])
    expect(patternsOf(before, 'ue')).toEqual(['E:/Project/ue'])
    expect(patternsOf(after, 'ue')).toEqual([])
    expect(after.servers).not.toHaveProperty('ue')
  })
})
