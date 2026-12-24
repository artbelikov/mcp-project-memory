import { screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { renderWithMantine } from '../test/render'
import { SafeMarkdown } from './SafeMarkdown'

describe('SafeMarkdown', () => {
  it('renders markdown headings, emphasis, lists, links, code and GFM tables', () => {
    const content = [
      '# Heading',
      '',
      'Some **bold** text and a [link](https://example.com).',
      '',
      '- one',
      '- two',
      '',
      '| col a | col b |',
      '| --- | --- |',
      '| 1 | 2 |',
      '',
      '```ts',
      'const x = 1',
      '```',
    ].join('\n')

    renderWithMantine(<SafeMarkdown content={content} />)

    expect(screen.getByRole('heading', { name: 'Heading' })).toBeInTheDocument()
    expect(screen.getByText('bold').tagName).toBe('STRONG')
    expect(screen.getByRole('link', { name: 'link' })).toHaveAttribute(
      'href',
      'https://example.com',
    )
    expect(screen.getAllByRole('listitem')).toHaveLength(2)
    expect(screen.getByRole('table')).toBeInTheDocument()
    expect(screen.getByText('const x = 1')).toBeInTheDocument()
  })

  it('neutralizes raw HTML, scripts and event-handler payloads', () => {
    const payload = [
      '# Safe heading',
      '',
      '<script>window.__viewerXss = true</script>',
      '',
      '<img src="x" onerror="window.__viewerXss = true">',
      '',
      '<div onclick="window.__viewerXss = true">click me</div>',
      '',
      '<iframe src="javascript:alert(1)"></iframe>',
      '',
      '[bad link](javascript:window.__viewerXss=true)',
      '',
      '![bad image](javascript:alert(1))',
      '',
      '<span data-raw="true">raw span</span>',
      '',
      'Text with <b>raw html</b> and **markdown**.',
    ].join('\n')
    ;(window as unknown as { __viewerXss?: boolean }).__viewerXss = undefined

    const { container } = renderWithMantine(<SafeMarkdown content={payload} />)

    expect(screen.getByRole('heading', { name: 'Safe heading' })).toBeInTheDocument()
    expect((window as unknown as { __viewerXss?: boolean }).__viewerXss).toBeUndefined()
    expect(container.querySelector('script')).toBeNull()
    expect(container.querySelector('iframe')).toBeNull()
    expect(container.querySelector('[onerror]')).toBeNull()
    expect(container.querySelector('[onclick]')).toBeNull()
    expect(container.querySelector('img[src="x"]')).toBeNull()
    expect(container.querySelector('b')).toBeNull()
    expect(container.querySelector('[data-raw]')).toBeNull()
    expect(container.innerHTML).not.toMatch(/<script|onerror=|onclick=|javascript:/i)
    expect(container.textContent ?? '').not.toMatch(/__viewerXss|onerror|javascript:/i)

    for (const anchor of container.querySelectorAll('a')) {
      expect(anchor.getAttribute('href') ?? '').not.toMatch(/^javascript:/i)
    }
    for (const image of container.querySelectorAll('img')) {
      expect(image.getAttribute('src') ?? '').not.toMatch(/^javascript:/i)
    }
    expect(screen.getByText('markdown').tagName).toBe('STRONG')
  })
})
