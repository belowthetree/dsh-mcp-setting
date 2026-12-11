/**
 * Failure text of the API wire helper: coded failures follow the active locale
 * when a translate function is given, keep the Host's own text otherwise, and
 * never drop a detail the Host added.
 */
import { describe, expect, it } from 'vitest'
import { failureText } from '../src/client/api.ts'

/** A translate function that marks which key was asked for. */
const t = (key: string): string => `t:${key}`

describe('failureText', () => {
  it('keeps the Host text without a translate function', () => {
    expect(failureText('INVALID_SERVER_NAME', 'serverName 不合法')).toBe('serverName 不合法')
    expect(failureText('SOMETHING_NEW', '新错误')).toBe('新错误')
  })

  it('localizes a code whose Host text is a fixed sentence', () => {
    expect(failureText('FORBIDDEN', 'MCP 配置接口仅允许本机访问', t)).toBe('t:api.error.forbidden')
    expect(failureText('NOT_FOUND', '未知接口', t)).toBe('t:api.error.notFound')
  })

  it('keeps the Host detail after the localized lead-in', () => {
    expect(failureText('INVALID_WORKSPACE_RULES', '请修复或删除 D:/rules.json', t))
      .toBe('t:api.error.invalidRules（请修复或删除 D:/rules.json）')
    expect(failureText('INVALID_FIELD', '', t)).toBe('t:api.error.invalidField')
  })

  it('does not repeat a lead-in the Host already wrote in the active locale', () => {
    const zh = (key: string): string => (key === 'api.error.forbidden' ? 'MCP 配置接口仅允许本机访问' : key)
    expect(failureText('FORBIDDEN', 'MCP 配置接口仅允许本机访问', zh)).toBe('MCP 配置接口仅允许本机访问')
  })

  it('falls back to the Host text for a code it does not know', () => {
    expect(failureText('SOMETHING_NEW', '新错误', t)).toBe('新错误')
  })
})
